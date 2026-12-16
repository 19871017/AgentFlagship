import { type ProjectMemory, type ProjectMemoryCategory, type ThreadNode } from '@agent-office/shared';
import { estimateTokenCount } from '../scanner/model-quota-tracker.js';
import { extractUnifiedAgentResponse, stripModelThinkingTags } from './cli-output-cleaner.js';
import {
  STRUCTURED_CHECKPOINT_SYSTEM_PROMPT,
  buildDeterministicRollingSummary,
  computeMemoryBudget,
  getRelevantConversationMessages,
  shouldTriggerStructuredCompaction,
} from './session-memory.js';

import type { OrchestrationPorts } from './orchestrator.js';

type Port = Pick<OrchestrationPorts,
  'broadcastAgentsUpdated' |
  'compactSessionHistory' |
  'deps' |
  'emit' |
  'findAgentByIdOrName' |
  'runFastSupervisorInference' |
  'sessionLastGoal' |
  'summarizingSessions' |
  'tryRunCliPlanner'
>;

/** 使用当前皇冠主控执行快速无状态摘要/提炼推理（API 或本地 CLI） */
export async function runFastSupervisorInference(this: Port, params: {
  sessionId: string;
  workspacePath: string;
  supervisorId: string;
  systemPrompt: string;
  userPrompt: string;
}): Promise<string | null> {
  const supervisor = this.findAgentByIdOrName(params.supervisorId, params.supervisorId);
  if (supervisor?.kind === 'api') {
    const customAgent = this.deps.repo.getCustomAgentById(supervisor.id);
    const providerId = customAgent?.providerId ?? supervisor.providerId;
    const provider = providerId ? this.deps.repo.getProviderRawById(providerId) : null;
    if (provider && provider.apiKey) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        const modelId =
          customAgent?.modelId ?? supervisor.modelId ?? provider.selectedModel ?? 'gpt-4o';
        const estPrompt =
          this.deps.quotaTracker?.recordPromptTokens(
            supervisor.id,
            `${params.systemPrompt}\n${params.userPrompt}`,
            modelId
          ) ?? estimateTokenCount(`${params.systemPrompt}\n${params.userPrompt}`);
        const reply = await this.deps.providerRouter.generateResponse({
          provider,
          modelId,
          thinkingLevel: 'low',
          systemPrompt: params.systemPrompt,
          userPrompt: params.userPrompt,
          attachments: [],
          abortSignal: controller.signal,
          onTelemetry: (telemetry) => {
            this.deps.quotaTracker?.reconcileApiTelemetry(
              supervisor.id,
              modelId,
              telemetry,
              estPrompt,
              0
            );
            this.broadcastAgentsUpdated(params.sessionId);
          },
        });
        clearTimeout(timer);
        const cleaned = stripModelThinkingTags(reply);
        return cleaned || null;
      } catch {
        return null;
      }
    }
  }

  if (supervisor?.kind === 'cli' && supervisor.installed && supervisor.executablePath) {
    const combined = `${params.systemPrompt}\n\n${params.userPrompt}`;
    const cliOut = await this.tryRunCliPlanner(
      supervisor,
      combined,
      params.workspacePath,
      'low',
      undefined,
      params.sessionId
    );
    if (cliOut) {
      return (
        extractUnifiedAgentResponse({
          agentId: supervisor.id,
          rawLogs: cliOut,
          maxChars: 1200,
        }) || null
      );
    }
  }

  return null;
}

/**
 * 结构化上下文检查点压缩：按模型真实上下文窗口 Token 阈值（或手动 /compact 强制）提炼 5 段式 Checkpoint
 */
export async function compactSessionHistory(this: Port,
  sessionId: string,
  options?: { force?: boolean }
): Promise<{
  compacted: boolean;
  totalRelevant: number;
  summarizedCount: number;
  keepRecent: number;
  summaryLength: number;
  rollingSummary: string;
}> {
  const force = Boolean(options?.force);
  const session = this.deps.repo.getSessionById(sessionId);
  if (!session) {
    return {
      compacted: false,
      totalRelevant: 0,
      summarizedCount: 0,
      keepRecent: 0,
      summaryLength: 0,
      rollingSummary: '',
    };
  }

  const allMessages = this.deps.repo.listMessagesBySession(sessionId);
  const relevant = getRelevantConversationMessages(allMessages);
  const supervisorWindowTokens =
    this.deps.quotaTracker?.getAgentQuota(session.supervisorAgentId)?.limitTokens;
  const budget = computeMemoryBudget({
    role: 'supervisor',
    contextWindowTokens: supervisorWindowTokens,
  });
  const gate = shouldTriggerStructuredCompaction({
    relevantMessages: relevant,
    summarizedCount: session.summarizedCount ?? 0,
    contextWindowTokens: supervisorWindowTokens,
    force,
  });

  if (!gate.shouldCompact || gate.uncompactedMessages.length === 0) {
    return {
      compacted: false,
      totalRelevant: relevant.length,
      summarizedCount: session.summarizedCount ?? 0,
      keepRecent: gate.keepRecent,
      summaryLength: (session.rollingSummary || '').length,
      rollingSummary: session.rollingSummary || '',
    };
  }

  if (this.summarizingSessions.has(sessionId) && !force) {
    return {
      compacted: false,
      totalRelevant: relevant.length,
      summarizedCount: session.summarizedCount ?? 0,
      keepRecent: gate.keepRecent,
      summaryLength: (session.rollingSummary || '').length,
      rollingSummary: session.rollingSummary || '',
    };
  }

  this.summarizingSessions.add(sessionId);
  try {
    const deterministicSummary = buildDeterministicRollingSummary({
      previousSummary: session.rollingSummary,
      olderMessages: gate.uncompactedMessages,
      maxChars: budget.checkpointMaxChars,
    });

    let finalSummary = deterministicSummary || session.rollingSummary || '';
    if (deterministicSummary) {
      const baselineUpdated = this.deps.repo.updateSession(sessionId, {
        rollingSummary: deterministicSummary,
        summarizedCount: gate.overflowCount,
      });
      if (baselineUpdated) {
        this.emit({ type: 'SESSION_UPDATED', session: baselineUpdated });
      }
    }

    // 尝试调用主控快速推理把检查点提炼为高信息密度 5 段结构化 Checkpoint
    const overflowDigest = buildDeterministicRollingSummary({
      previousSummary: undefined,
      olderMessages: gate.uncompactedMessages,
      maxChars: Math.min(4000, budget.checkpointMaxChars),
    });
    if (overflowDigest) {
      const aiSummary = await this.runFastSupervisorInference({
        sessionId,
        workspacePath: session.workspacePath,
        supervisorId: session.supervisorAgentId,
        systemPrompt: STRUCTURED_CHECKPOINT_SYSTEM_PROMPT,
        userPrompt: [
          session.rollingSummary ? `[已有检查点]\n${session.rollingSummary}` : '',
          `[新增早期对话（共 ${gate.uncompactedMessages.length} 条）]\n${overflowDigest}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      });

      if (aiSummary && aiSummary.length >= 24 && aiSummary.includes('## ')) {
        finalSummary = aiSummary.slice(0, budget.checkpointMaxChars).trim();
        const refinedUpdated = this.deps.repo.updateSession(sessionId, {
          rollingSummary: finalSummary,
          summarizedCount: gate.overflowCount,
        });
        if (refinedUpdated) {
          this.emit({ type: 'SESSION_UPDATED', session: refinedUpdated });
        }
      }
    }

    return {
      compacted: true,
      totalRelevant: relevant.length,
      summarizedCount: gate.overflowCount,
      keepRecent: gate.keepRecent,
      summaryLength: finalSummary.length,
      rollingSummary: finalSummary,
    };
  } finally {
    this.summarizingSessions.delete(sessionId);
  }
}

/**
 * 后台长对话结构化 Checkpoint 压缩（非强制，按 Token 阈值与溢出条数触发）
 */
export async function maybeRefreshSessionRollingSummary(this: Port, sessionId: string): Promise<void> {
  await this.compactSessionHistory(sessionId, { force: false });
}

/**
 * 提炼高质量跨会话长期记忆（优先由主控提取架构决策/偏好/避坑经验，不可用时使用高信息密度结构化降级）
 */
export async function distillProjectMemory(this: Port,
  sessionId: string,
  workspacePath: string,
  supervisorId: string,
  threads: ThreadNode[]
): Promise<void> {
  const passed = threads.filter((t) => t.status === 'DONE');
  if (passed.length === 0) return;

  const changedFiles = Array.from(
    new Set(
      passed.flatMap((t) => [
        ...(t.receipt?.files.map((f) => f.path) ?? []),
        ...t.targetFiles,
      ])
    )
  ).slice(0, 6);

  const excerpts = passed
    .map((t) => {
      const ex = (t.receipt?.outputExcerpt || '').trim();
      return ex ? `「${t.title}」结论：${ex.slice(0, 260)}` : `「${t.title}」：${t.receipt?.summary || '已完成'}`;
    })
    .join('\n');

  const userGoal = this.sessionLastGoal.get(sessionId) || passed[0]?.title || '';
  const hasSubstantiveOutcome =
    changedFiles.length > 0 || passed.some((t) => (t.receipt?.outputExcerpt || '').trim().length >= 30);
  if (!hasSubstantiveOutcome) return;

  let category: ProjectMemoryCategory = changedFiles.length > 0 ? 'architecture' : 'experience';
  let distilledSummary = '';

  const aiRaw = await this.runFastSupervisorInference({
    sessionId,
    workspacePath,
    supervisorId,
    systemPrompt:
      '你是项目长期记忆提炼器。请从本轮已完成任务中提炼 1 条值得跨会话复用的关键工程决策、用户偏好或避坑经验。严格输出 JSON：{"category":"architecture|pitfall|preference|experience","summary":"不超过120字的中文总结"}，不要输出多余内容。',
    userPrompt: [
      userGoal ? `用户目标：${userGoal}` : '',
      changedFiles.length > 0 ? `涉及文件：${changedFiles.join(', ')}` : '',
      `任务结果摘录：\n${excerpts}`,
    ]
      .filter(Boolean)
      .join('\n\n'),
  });

  if (aiRaw) {
    const jsonMatch = aiRaw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as { category?: unknown; summary?: unknown };
        if (typeof parsed.summary === 'string' && parsed.summary.trim().length >= 6) {
          distilledSummary = parsed.summary.trim().slice(0, 180);
        }
        if (
          parsed.category === 'preference' ||
          parsed.category === 'architecture' ||
          parsed.category === 'pitfall' ||
          parsed.category === 'experience'
        ) {
          category = parsed.category;
        }
      } catch {
        // 回退到结构化降级提炼
      }
    }
  }

  if (!distilledSummary) {
    const taskTitles = passed.map((t) => t.title).slice(0, 3).join('、');
    const keyConclusion = (passed[0]?.receipt?.outputExcerpt || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 8 && !l.startsWith('#') && !l.startsWith('```'));
    const fileNote = changedFiles.length > 0 ? `（涉及：${changedFiles.join(', ')}）` : '';
    const conclusionNote = keyConclusion ? `：${keyConclusion.slice(0, 90)}` : '';
    distilledSummary = `完成「${taskTitles}」${fileNote}${conclusionNote}`.slice(0, 180);
  }

  const memory: ProjectMemory = this.deps.repo.addMemory(workspacePath, distilledSummary, {
    category,
  });
  this.emit({ type: 'MEMORY_ADDED', memory });
}
