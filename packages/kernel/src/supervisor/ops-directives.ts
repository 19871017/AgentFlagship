import {
  assessTaskComplexity,
  selectBestSupervisorCandidate,
  selectWorkerRouteCandidate,
  type Attachment,
  type ChatMessage,
  type SendMessageRequest,
  type ThinkingMode,
} from '@agent-office/shared';
import { verifyTaskDelivery } from './delivery-verifier.js';
import { buildDeterministicTaskStatusReport, isTaskStatusInquiry } from './session-memory.js';
import { isExactPlanApproval, readPlanIntent } from './planning-intent.js';
import { ACTIVE_THREAD_STATUSES, CLI_AGENT_ALIASES, shouldSplitVerificationTask, buildWorkerPrerequisiteHint, matchedSkillSection, extractPartialPlanMarkdown } from './orchestration-support.js';

import type { OrchestrationPorts } from './orchestrator.js';

type Port = Pick<OrchestrationPorts,
  'approvePlan' |
  'broadcastAgentsUpdated' |
  'buildSessionMemoryBlock' |
  'closeCancelledPlanner' |
  'compactSessionHistory' |
  'deps' |
  'dispatchProposedTasks' |
  'emit' |
  'emitSupervisorTerminal' |
  'extractFilePathsFromText' |
  'findAgentByIdOrName' |
  'generateExecutionPlanDraft' |
  'getActiveExhaustedKeys' |
  'getAgents' |
  'listPrerequisiteSkills' |
  'matchAndLoadSkill' |
  'maybeRefreshSessionRollingSummary' |
  'orchestrateUserDirective' |
  'parseUserDirective' |
  'proposeExecutionPlan' |
  'recomputeSessionCompletion' |
  'sessionAttachmentsCache' |
  'sessionLastGoal' |
  'sessionLastThinking' |
  'sessionPrerequisitesDisabled' |
  'tryDirectSupervisorReply'
>;

// ============================================================================
// 用户消息入口 & 两阶段审批操作
// ============================================================================

export async function handleUserMessage(this: Port,
  sessionId: string,
  req: SendMessageRequest
): Promise<ChatMessage> {
  const session = this.deps.repo.getSessionById(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const attachments = this.deps.repo.getAttachmentsByIds(req.attachmentIds ?? [])
    .filter((attachment) => attachment.sessionId === sessionId);
  if (attachments.length > 0) {
    this.sessionAttachmentsCache.set(sessionId, attachments);
  }

  const parsed = this.parseUserDirective(req, session.supervisorAgentId);

  const userMsg = this.deps.repo.addMessage({
    sessionId,
    senderId: 'user',
    senderName: '指挥官',
    type: 'USER_TEXT',
    content: req.content,
    attachments,
    skillUsed: parsed.explicitSkillName,
  });
  this.emit({ type: 'MESSAGE_ADDED', message: userMsg });

  // 计划/确认回合不再额外启动可能加载 MCP 的旧会话摘要 CLI。
  if (!parsed.planOnly && !parsed.confirmPlan) {
    void this.maybeRefreshSessionRollingSummary(sessionId).catch(() => {
      // 忽略后台滚动摘要失败
    });
  }

  // 异步进入调度流程
  void this.orchestrateUserDirective(sessionId, parsed, attachments, userMsg.id).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    this.emit({ type: 'ERROR', message: msg, sessionId });
  });

  return userMsg;
}

export function parseUserDirective(this: Port,
  req: SendMessageRequest,
  supervisorAgentId: string
): {
  cleanContent: string;
  targetAgentId?: string;
  explicitSkillName?: string;
  thinkingMode: ThinkingMode;
  disablePrerequisites: boolean;
  planOnly: boolean;
  confirmPlan: boolean;
} {
  let text = req.content.trim();
  let explicitSkillName = req.skillName?.trim();
  let targetAgentId = req.targetAgentId?.trim();
  const thinkingMode: ThinkingMode = req.thinkingMode ?? 'auto';
  const disablePrerequisites = Boolean(req.disablePrerequisites);

  // 提取 /skill:技能名
  const skillMatch = text.match(/\/skill:([a-zA-Z0-9._\-\u4e00-\u9fa5]+)/i);
  if (skillMatch) {
    if (!explicitSkillName) {
      explicitSkillName = skillMatch[1];
    }
    text = text.replace(skillMatch[0], '').trim();
  }

  // UI 可能已给出 targetAgentId，但仍需清理文本中对应的 @Agent 指令。
  if (text.includes('@')) {
    const atMatches = Array.from(text.matchAll(/@([a-zA-Z0-9._\-\u4e00-\u9fa5]+)/g));
    const allAgents = this.getAgents(supervisorAgentId);
    for (const match of atMatches) {
      const token = match[1].toLowerCase();
      const canonicalAlias = CLI_AGENT_ALIASES[token];
      const found = allAgents.find(
        (a) => (!targetAgentId || a.id === targetAgentId) && (
          a.id.toLowerCase() === token ||
          (canonicalAlias !== undefined && a.id.toLowerCase() === canonicalAlias) ||
          a.name.toLowerCase() === token ||
          a.displayName.toLowerCase().replace(/\s+/g, '') === token
        )
      );
      if (found) {
        targetAgentId = found.id;
        text = text.replace(match[0], '').trim();
        break;
      }
    }
  }

  const intent = readPlanIntent(text || req.content.trim());
  return {
    cleanContent: intent.goal,
    targetAgentId: intent.planOnly ? undefined : targetAgentId,
    explicitSkillName,
    thinkingMode,
    disablePrerequisites,
    planOnly: intent.planOnly,
    confirmPlan: isExactPlanApproval(req.content) && !req.targetAgentId && !req.skillName && !req.attachmentIds?.length,
  };
}

export async function orchestrateUserDirective(this: Port,
  sessionId: string,
  parsed: {
    cleanContent: string;
    targetAgentId?: string;
    explicitSkillName?: string;
    thinkingMode: ThinkingMode;
    disablePrerequisites: boolean;
    planOnly: boolean;
    confirmPlan: boolean;
  },
  attachments: Attachment[],
  currentMessageId?: string
): Promise<void> {
  const session = this.deps.repo.getSessionById(sessionId);
  if (!session) return;

  if (parsed.confirmPlan) {
    const cards = this.deps.repo.listMessagesBySession(sessionId).filter((message) =>
      message.type === 'PLAN_APPROVAL_CARD' && message.planPayload?.status === 'PENDING'
    );
    const pending = cards.filter(card => card.planPayload?.proposedTasks.length);
    if (!pending.length && cards.length) throw new Error('方案受阻，请在卡片上点击“重新规划”。');
    if (pending.length > 1) throw new Error('当前会话有多个待确认方案，请在对应的方案卡片上确认。');
    const message = pending[0];
    if (!message?.planPayload) throw new Error('当前会话没有待确认的方案。');
    await this.approvePlan(sessionId, { planId: message.planPayload.planId, messageId: message.id, revisionCount: message.planPayload.revisionCount });
    return;
  }

  this.sessionPrerequisitesDisabled.set(sessionId, parsed.disablePrerequisites);

  // 0. /compact 或 /压缩记忆 命令：立即执行结构化 Checkpoint 压缩并反馈状态
  const compactCmdMatch = parsed.cleanContent.match(/^(?:\/compact|\/压缩记忆)(?:\s+([\s\S]+))?$/i);
  if (compactCmdMatch && !parsed.planOnly) {
    const compactRes = await this.compactSessionHistory(sessionId, { force: true });
    const supervisor = this.findAgentByIdOrName(
      session.supervisorAgentId,
      session.supervisorAgentId
    );
    const reportLines = compactRes.compacted
      ? [
          `✅ **已完成结构化上下文检查点压缩（5 段式 Checkpoint）**`,
          `- **本次归档消息**：共压缩 \`${compactRes.summarizedCount}\` 条早期对话（保留最近 \`${compactRes.keepRecent}\` 条完整原文，检查点 \`${compactRes.summaryLength}\` 字符）`,
          `- **全量原文可溯源**：所有历史完整原文仍永久保留在 \`~/.agenthub/history.db\`（支持 FTS5 自动召回与 MCP 查档）`,
          '',
          compactRes.rollingSummary,
        ]
      : [
          `ℹ️ 当前会话共有 \`${compactRes.totalRelevant}\` 条有效对话，尚无需额外压缩（已全部保留在最近完整原文窗口内）。`,
        ];
    const msg = this.deps.repo.addMessage({
      sessionId,
      senderId: session.supervisorAgentId,
      senderName: supervisor?.displayName ?? session.supervisorAgentId,
      type: 'EXECUTION_FEEDBACK',
      content: reportLines.join('\n'),
      attachments: [],
    });
    this.emit({ type: 'MESSAGE_ADDED', message: msg });
    const completed = this.deps.repo.updateSession(sessionId, {
      planStatus: 'COMPLETED',
      progress: 100,
    });
    if (completed) {
      this.emit({ type: 'SESSION_UPDATED', session: completed });
    }
    return;
  }

  this.sessionLastGoal.set(sessionId, parsed.cleanContent);
  const attachmentTotalBytes = attachments.reduce((sum, a) => sum + a.size, 0);
  const targetFilesFromText = this.extractFilePathsFromText(parsed.cleanContent);
  const initialAssessment = assessTaskComplexity({
    text: parsed.cleanContent,
    attachmentCount: attachments.length,
    attachmentTotalBytes,
    targetFilesCount: targetFilesFromText.length,
    skillName: parsed.explicitSkillName,
    mode: parsed.thinkingMode,
  });
  this.sessionLastThinking.set(sessionId, initialAssessment);

  // 1. @ 点名直通车：跳过主控规划，直接拉起目标 Agent
  if (parsed.targetAgentId) {
    this.deps.quotaTracker?.setAgentThinkingLevel(
      parsed.targetAgentId,
      initialAssessment.level
    );
    this.broadcastAgentsUpdated(sessionId);

    const updated = this.deps.repo.updateSession(sessionId, {
      planStatus: 'EXECUTING',
      progress: 10,
    });
    if (updated) {
      this.emit({ type: 'SESSION_UPDATED', session: updated });
    }

    const explicitSkill = parsed.explicitSkillName
      ? await this.matchAndLoadSkill({ sessionId,
          taskDescription: parsed.cleanContent,
          explicitSkillName: parsed.explicitSkillName,
          workspacePath: session.workspacePath,
        })
      : null;
    if (parsed.explicitSkillName && !explicitSkill) throw new Error('技能不可用，已停止本次点名。');
    const directPrerequisites =
      !parsed.disablePrerequisites && (initialAssessment.level !== 'low' || Boolean(explicitSkill))
        ? this.listPrerequisiteSkills('worker', session.workspacePath, sessionId).filter(
            (s) => s.id !== explicitSkill?.id
          )
        : [];
    const directMemoryBlock = this.buildSessionMemoryBlock(sessionId, 'worker', {
      excludeMessageId: currentMessageId,
      currentQuery: parsed.cleanContent,
      targetAgentId: parsed.targetAgentId,
    });
    const cliAttHint = this.deps.uploadManager.formatAttachmentsForCli(attachments);
    const specParts = [
      directPrerequisites.length > 0 ? buildWorkerPrerequisiteHint(directPrerequisites) : '',
      explicitSkill ? matchedSkillSection(explicitSkill) : '',
      directMemoryBlock,
      parsed.cleanContent,
      cliAttHint,
    ];
    const spec = specParts.filter(Boolean).join('\n\n');

    await this.dispatchProposedTasks(sessionId, [{
      id: 'direct', agentId: parsed.targetAgentId, title: parsed.cleanContent.slice(0, 60) || '直通执行任务',
      executionSpec: spec, targetFiles: targetFilesFromText,
    }], parsed.cleanContent, initialAssessment, {
      attachments, lockedAgentIds: { direct: parsed.targetAgentId }, allowAutoPublish: false,
    });
    return;
  }

  // 2. 皇冠主控规划流程（启用分层成本路由时，主控强制优先最强的思考旗舰模型）
  const supervisorId = session.supervisorAgentId;
  const matchedSkill = await this.matchAndLoadSkill({ sessionId,
    taskDescription: parsed.cleanContent,
    explicitSkillName: parsed.explicitSkillName,
    workspacePath: session.workspacePath,
  });

  if (parsed.explicitSkillName && !matchedSkill) throw new Error('技能不可用，已停止本次点名。');
  const policy = this.deps.repo.getModelRoutingPolicy();
  const providers = this.deps.repo.listProviders(true);
  const availableAgents = this.getAgents(supervisorId);
  const exhaustedKeys = this.getActiveExhaustedKeys();

  const finalAssessment = assessTaskComplexity({
    text: parsed.cleanContent,
    attachmentCount: attachments.length,
    attachmentTotalBytes,
    targetFilesCount: targetFilesFromText.length,
    skillName: matchedSkill?.name ?? parsed.explicitSkillName,
    mode: parsed.thinkingMode,
  });
  this.sessionLastThinking.set(sessionId, finalAssessment);

  const sessionMemory = this.buildSessionMemoryBlock(sessionId, 'supervisor', {
    excludeMessageId: currentMessageId,
    currentQuery: parsed.cleanContent,
  });
  const isStatusInquiry = isTaskStatusInquiry(parsed.cleanContent);

  // 轻量问答或任务进度追问快速通道：由皇冠主控携带会话记忆与实时任务台账直接自然语言回复
  const isPureLightweightChat =
    finalAssessment.level === 'low' &&
    attachments.length === 0 &&
    !parsed.explicitSkillName &&
    !matchedSkill &&
    targetFilesFromText.length === 0 &&
    !shouldSplitVerificationTask(parsed.cleanContent, attachments, targetFilesFromText);

  let fallbackPlanMessageId: string | undefined;

  if (!parsed.planOnly && (isPureLightweightChat || (isStatusInquiry && attachments.length === 0))) {
    const updatedPlanning = this.deps.repo.updateSession(sessionId, {
      planStatus: 'PLANNING',
      progress: 25,
    });
    if (updatedPlanning) {
      this.emit({ type: 'SESSION_UPDATED', session: updatedPlanning });
    }
    this.deps.scanner.setAgentRuntimeOverlay(supervisorId, {
      status: 'PLANNING',
      progress: 40,
      currentTaskTitle: isStatusInquiry ? '正在核对会话任务进度' : '皇冠主控正在直接响应',
    });
    this.broadcastAgentsUpdated(sessionId);

    const supervisor = this.findAgentByIdOrName(supervisorId, supervisorId);
    const streamPlaceholder = this.deps.repo.addMessage({
      sessionId,
      senderId: supervisorId,
      senderName: supervisor?.displayName ?? supervisorId,
      type: 'EXECUTION_FEEDBACK',
      content: '',
      attachments: [],
    });
    this.emit({
      type: 'MESSAGE_ADDED',
      message: { ...streamPlaceholder, streaming: true },
    });
    this.emitSupervisorTerminal(
      sessionId,
      `\x1b[36m[AgentOffice 主控]\x1b[0m ${supervisor?.displayName ?? supervisorId} 正在直接响应...\r\n\r\n`,
      true
    );

    let directAccum = '';
    let lastDirectPersistAt = 0;

    let directReply = await this.tryDirectSupervisorReply({
      sessionId,
      workspacePath: session.workspacePath,
      supervisorId,
      userGoal: parsed.cleanContent,
      sessionMemory,
      isStatusInquiry,
      policy,
      onTerminalChunk: (termChunk) => {
        this.emitSupervisorTerminal(sessionId, termChunk);
      },
      onAssistantDelta: (delta) => {
        if (!delta) return;
        directAccum += delta;
        this.emit({
          type: 'MESSAGE_STREAM_DELTA',
          sessionId,
          messageId: streamPlaceholder.id,
          delta,
          content: directAccum,
          timestamp: Date.now(),
        });
        const now = Date.now();
        if (now - lastDirectPersistAt >= 500) {
          lastDirectPersistAt = now;
          this.deps.repo.updateMessage(streamPlaceholder.id, { content: directAccum });
        }
      },
    });

    if (!directReply && isStatusInquiry) {
      directReply = buildDeterministicTaskStatusReport({
        threads: this.deps.repo.listThreadsBySession(sessionId),
        messages: this.deps.repo.listMessagesBySession(sessionId),
      });
      if (directReply) {
        this.emitSupervisorTerminal(
          sessionId,
          `${directReply.replace(/\n/g, '\r\n')}\r\n`
        );
      }
    }

    this.deps.scanner.setAgentRuntimeOverlay(supervisorId, null);
    this.emitSupervisorTerminal(sessionId, '\r\n\x1b[32m[主控流式输出完成]\x1b[0m\r\n');

    if (directReply && !isStatusInquiry) {
      const directCheck = verifyTaskDelivery({
        userGoal: parsed.cleanContent,
        outputExcerpt: directReply,
        files: [],
        workspacePath: session.workspacePath,
      });
      const needsConcreteArtifact = directCheck.expectedKinds.some(
        (k) => k === 'file' || k === 'image' || k === 'html_svg'
      );
      if (!directCheck.passed && needsConcreteArtifact) {
        this.emitSupervisorTerminal(
          sessionId,
          `\r\n\x1b[33m[交付落地核验未通过]\x1b[0m ${directCheck.summary}，正在转入工位任务拆解并实际落地...\r\n`
        );
        directReply = '';
      } else if (!directCheck.passed) {
        directReply = `${directReply.trimEnd()}\n\n> ⚠️ **交付落地核验提醒**：${directCheck.summary}`;
      }
    }

    if (directReply) {
      const finalizedMsg = this.deps.repo.updateMessage(streamPlaceholder.id, {
        content: directReply,
      });
      if (finalizedMsg) {
        this.emit({
          type: 'MESSAGE_UPDATED',
          message: { ...finalizedMsg, streaming: false },
        });
      }

      const latestThreads = this.deps.repo.listThreadsBySession(sessionId);
      const hasActiveThreads = latestThreads.some((t) => ACTIVE_THREAD_STATUSES.has(t.status));
      const hasPendingPlan = this.deps.repo
        .listMessagesBySession(sessionId)
        .some((m) => m.type === 'PLAN_APPROVAL_CARD' && m.planPayload?.status === 'PENDING');

      if (hasActiveThreads) {
        this.recomputeSessionCompletion(sessionId);
      } else if (hasPendingPlan) {
        const awaiting = this.deps.repo.updateSession(sessionId, {
          planStatus: 'AWAITING_PLAN_APPROVAL',
        });
        if (awaiting) this.emit({ type: 'SESSION_UPDATED', session: awaiting });
      } else {
        const completedSession = this.deps.repo.updateSession(sessionId, {
          planStatus: 'COMPLETED',
          progress: 100,
        });
        if (completedSession) {
          this.emit({ type: 'SESSION_UPDATED', session: completedSession });
        }
      }
      this.broadcastAgentsUpdated(sessionId);
      return;
    }

    // 主控直复未产生有效回答，复用同一占位消息转入方案规划
    const reusedPlanMsg = this.deps.repo.updateMessage(streamPlaceholder.id, {
      type: 'SUPERVISOR_PLAN',
      content: '正在深度思考并编排技术执行方案...',
    });
    if (reusedPlanMsg) {
      this.emit({
        type: 'MESSAGE_UPDATED',
        message: { ...reusedPlanMsg, streaming: true },
      });
    }
    fallbackPlanMessageId = streamPlaceholder.id;
  }

  const effectivePrerequisites =
    !parsed.disablePrerequisites &&
    (finalAssessment.level !== 'low' || Boolean(matchedSkill) || Boolean(parsed.explicitSkillName))
      ? this.listPrerequisiteSkills('supervisor', session.workspacePath, sessionId).filter(
          (s) => s.id !== matchedSkill?.id
        )
      : [];

  // 仅常规/复杂需求需要拆解时锁定主控旗舰模型；轻量问答保留低思考快速响应
  const supervisorRoute =
    policy.enabled && policy.supervisorUseBestThinking && finalAssessment.level !== 'low'
      ? selectBestSupervisorCandidate({
          supervisorAgentId: supervisorId,
          agents: availableAgents,
          providers,
          policy,
          exhaustedKeys,
        }) ?? undefined
      : undefined;

  const workerRoutePreview = policy.enabled
    ? selectWorkerRouteCandidate({
        supervisorAgentId: supervisorId,
        agents: availableAgents,
        providers,
        policy,
        exhaustedKeys,
      })
    : undefined;

  this.deps.quotaTracker?.setAgentThinkingLevel(
    supervisorRoute?.agentId ?? supervisorId,
    finalAssessment.level,
    supervisorRoute?.modelId
  );

  const updatedPlanning = this.deps.repo.updateSession(sessionId, {
    planStatus: 'PLANNING',
    progress: 10,
  });
  if (updatedPlanning) {
    this.emit({ type: 'SESSION_UPDATED', session: updatedPlanning });
  }
  this.deps.scanner.setAgentRuntimeOverlay(supervisorId, {
    status: 'PLANNING',
    progress: 15,
    currentTaskTitle: supervisorRoute
      ? `旗舰模型 ${supervisorRoute.modelId} 深度拆解中`
      : `正在规划方案 (${finalAssessment.label})`,
  });
  this.broadcastAgentsUpdated(sessionId);

  const memories = this.deps.repo.listMemoriesByWorkspace(session.workspacePath);
  const willRunLivePlanner = !(
    finalAssessment.level === 'low' &&
    attachments.length === 0 &&
    !matchedSkill
  );

  let activePlanMsgId = fallbackPlanMessageId;
  if (!activePlanMsgId && willRunLivePlanner) {
    const supervisor = this.findAgentByIdOrName(supervisorId, supervisorId);
    const planStreamMsg = this.deps.repo.addMessage({
      sessionId,
      senderId: supervisorId,
      senderName: supervisor?.displayName ?? supervisorId,
      type: 'SUPERVISOR_PLAN',
      content: '正在深度思考并编排技术执行方案...',
      attachments: [],
    });
    this.emit({
      type: 'MESSAGE_ADDED',
      message: { ...planStreamMsg, streaming: true },
    });
    activePlanMsgId = planStreamMsg.id;
    this.emitSupervisorTerminal(
      sessionId,
      `\x1b[36m[AgentOffice 主控]\x1b[0m ${supervisor?.displayName ?? supervisorId} 正在规划技术执行方案...\r\n\r\n`,
      true
    );
  }

  let rawPlanAccum = '';
  let lastPlanPreview = '';
  const draft = await this.generateExecutionPlanDraft({
    session,
    supervisorId,
    userGoal: parsed.cleanContent,
    attachments,
    matchedSkill,
    prerequisiteSkills: effectivePrerequisites,
    sessionMemory,
    memories,
    availableAgents,
    feedbackHistory: [],
    assessment: finalAssessment,
    supervisorRoute,
    workerRoutePreview,
    onTerminalChunk: (termChunk) => {
      this.emitSupervisorTerminal(sessionId, termChunk);
    },
    onPlanChunk: (chunk) => {
      if (!activePlanMsgId || !chunk) return;
      rawPlanAccum += chunk;
      const preview = extractPartialPlanMarkdown(rawPlanAccum);
      if (preview && preview !== lastPlanPreview) {
        const delta = preview.startsWith(lastPlanPreview)
          ? preview.slice(lastPlanPreview.length)
          : preview;
        lastPlanPreview = preview;
        this.emit({
          type: 'MESSAGE_STREAM_DELTA',
          sessionId,
          messageId: activePlanMsgId,
          delta,
          content: preview,
          timestamp: Date.now(),
        });
      }
    },
  });
  if (!draft) return this.closeCancelledPlanner(activePlanMsgId);
  if (willRunLivePlanner) {
    this.emitSupervisorTerminal(sessionId, '\r\n\x1b[32m[主控流式输出完成]\x1b[0m\r\n');
  }

  const plan = await this.proposeExecutionPlan({
    sessionId,
    planMarkdown: draft.planMarkdown,
    proposedTasks: draft.proposedTasks,
    graphVersion: draft.graphVersion,
    planningDiagnostics: draft.planningDiagnostics,
    planningInfo: draft.planningInfo,
    remainingStages: draft.remainingStages,
    originMessageId: currentMessageId,
    originalGoal: parsed.cleanContent,
    attachmentIds: attachments.map((attachment) => attachment.id),
    disablePrerequisites: parsed.disablePrerequisites,
    requireApproval: parsed.planOnly,
    skillName: matchedSkill?.name,
    prerequisiteSkills: effectivePrerequisites.map((s) => s.name),
    thinkingLevel: finalAssessment.level,
    thinkingMode: finalAssessment.mode,
    complexityScore: finalAssessment.score,
    thinkingReason: `${finalAssessment.label} (${finalAssessment.score}/100) · ${finalAssessment.reasons.join('；')}`,
    routingDecision: supervisorRoute,
    workerRoutePreview,
    existingMessageId: activePlanMsgId,
  });

  // 仅实际可执行且不需确认的方案可自动派发。
  if (plan.status === 'APPROVED') {
    await this.dispatchProposedTasks(
      sessionId,
      plan.proposedTasks,
      plan.originalGoal,
      finalAssessment,
      { attachments, runId: plan.runId, disablePrerequisites: plan.disablePrerequisites }
    );
  }
}
