import { createHash } from 'node:crypto';
import { DEFAULT_WORKER_DISPATCH_PREFACE, type ThinkingLevel, type ThreadNode } from '@agent-office/shared';
import { formatBlueprintPromptBlock } from '../indexer/project-blueprint.js';
import { estimateTokenCount } from '../scanner/model-quota-tracker.js';
import { buildDeliveryRequirementHint, inferExpectedDeliverables } from './delivery-verifier.js';
import { compactBuildOrTestDiagnostics } from './diagnostic-compactor.js';
import { type RunBatchState, ACTIVE_THREAD_STATUSES, buildWorkerPrerequisiteHint } from './orchestration-support.js';

import type { OrchestrationPorts } from './orchestrator.js';

type Port = Pick<OrchestrationPorts,
  'activeThreads' |
  'blueprintService' |
  'buildRepoMapContextBlock' |
  'buildSessionMemoryBlock' |
  'buildWorkerPromptParts' |
  'contextPackBuilder' |
  'currentThreadGoal' |
  'currentThreadPrerequisitesDisabled' |
  'deps' |
  'emit' |
  'lastThreadLogPersistAt' |
  'listPrerequisiteSkills' |
  'runBatches' |
  'threadRunIdMap'
>;

export async function buildWorkerPromptWithRepoMap(this: Port,
  thread: ThreadNode,
  thinkingLevel: ThinkingLevel
): Promise<{
  prompt: string;
  staticPrefix: string;
  dynamicSuffix: string;
  staticPrefixTokens: number;
  prefixHash: string;
  contextPackTokens: number;
}> {
  const session = this.deps.repo.getSessionById(thread.sessionId);
  const shouldInjectCodeContext =
    Boolean(session?.workspacePath) &&
    (thinkingLevel !== 'low' || thread.targetFiles.length > 0) &&
    !thread.executionSpec.includes('[任务精准上下文包') &&
    !thread.executionSpec.includes('[代码库结构骨架图');

  let workerBlueprintBlock = '';
  let taskContextBlock = '';
  let contextPackTokens = 0;

  if (shouldInjectCodeContext && session?.workspacePath) {
    // 1. 稳定静态前缀部分：精简版项目架构蓝图（技术栈 + 标准校验命令 + 红线约束）
    try {
      const bp = await this.blueprintService.getOrBuildBlueprint(session.workspacePath);
      workerBlueprintBlock = formatBlueprintPromptBlock(bp, true);
    } catch {
      workerBlueprintBlock = '';
    }

    // 2. 动态后缀部分：同会话内其他活跃兄弟线程防冲突边界 + 精准任务上下文包
    const siblingTargetFiles = this.deps.repo
      .listThreadsBySession(thread.sessionId)
      .filter((t) => t.id !== thread.id && ACTIVE_THREAD_STATUSES.has(t.status))
      .flatMap((t) => t.targetFiles);

    try {
      const packRes = await this.contextPackBuilder.buildAndPersistContextPack({
        sessionId: thread.sessionId,
        threadId: thread.id,
        workspacePath: session.workspacePath,
        taskTitle: thread.title,
        executionSpec: thread.executionSpec,
        targetFiles: thread.targetFiles,
        siblingTargetFiles,
        maxChars: 3400,
      });
      if (packRes.text) {
        taskContextBlock = packRes.text;
        contextPackTokens = packRes.record.estimatedTokens;
      } else {
        taskContextBlock = await this.buildRepoMapContextBlock(session.workspacePath, {
          query: `${thread.title}\n${thread.targetFiles.join(' ')}`,
          targetFiles: thread.targetFiles,
          maxChars: 2400,
          maxFiles: 18,
          includeMcpHint: false,
        });
      }
    } catch {
      taskContextBlock = await this.buildRepoMapContextBlock(session.workspacePath, {
        query: `${thread.title}\n${thread.targetFiles.join(' ')}`,
        targetFiles: thread.targetFiles,
        maxChars: 2400,
        maxFiles: 18,
        includeMcpHint: false,
      });
    }
  }

  const parts = this.buildWorkerPromptParts(
    thread,
    thinkingLevel,
    workerBlueprintBlock,
    taskContextBlock
  );
  return {
    ...parts,
    contextPackTokens,
  };
}

export function buildWorkerPromptParts(this: Port,
  thread: ThreadNode,
  thinkingLevel: ThinkingLevel,
  workerBlueprintBlock: string,
  taskContextBlock: string
): {
  prompt: string;
  staticPrefix: string;
  dynamicSuffix: string;
  staticPrefixTokens: number;
  prefixHash: string;
} {
  const cliAttachments = this.deps.uploadManager.formatAttachmentsForCli(thread.attachments);
  const thinkingHint =
    thinkingLevel === 'high'
      ? '[推理模式: 深度思考] 请充分推演架构边界、异常路径与潜在副作用，确保实现严谨完备。'
      : thinkingLevel === 'low'
        ? '[推理模式: 快速响应] 请直接切入主题并给出精炼准确的结果或最小必要修改。'
        : '';
  const policy = this.deps.repo.getModelRoutingPolicy();
  const dispatchPreface = !thread.executionSpec.includes('[主控管理者派单指示]')
    ? policy.workerDispatchPreface?.trim() || DEFAULT_WORKER_DISPATCH_PREFACE
    : '';
  const session = this.deps.repo.getSessionById(thread.sessionId);
  const prerequisitesDisabled = this.currentThreadPrerequisitesDisabled(thread);
  const prerequisiteSkills =
    thinkingLevel !== 'low' &&
    !prerequisitesDisabled &&
    !thread.executionSpec.includes('[前置工程纪律:')
      ? this.listPrerequisiteSkills('worker', session?.workspacePath, thread.sessionId)
      : [];
  const prerequisiteHint =
    prerequisiteSkills.length > 0 ? buildWorkerPrerequisiteHint(prerequisiteSkills) : '';
  const hasMemoryAlready =
    thread.executionSpec.includes('[当前会话任务台账]') ||
    thread.executionSpec.includes('[最近对话记忆') ||
    thread.executionSpec.includes('[关联历史记录原文召回');
  const sessionGoal = this.currentThreadGoal(thread);
  const sessionMemory = !hasMemoryAlready
    ? this.buildSessionMemoryBlock(thread.sessionId, 'worker', {
        excludeThreadId: thread.id,
        targetAgentId: thread.agentId,
        currentQuery: [sessionGoal, thread.title, thread.executionSpec.slice(0, 300)]
          .filter(Boolean)
          .join('\n'),
      })
    : '';
  const noExtraDocRule =
    '重要：不要把本次回答、思考过程或总结记录单独写成工作区文档文件（如 SUMMARY.md、REPORT.md）；但若用户明确要求制作网页、HTML、SVG、脚本或具体交付文件，请在当前工作区创建保存该成品文件，并在回复正文中完整输出可渲染代码块与文件落地路径。';
  const expectedDeliverables = inferExpectedDeliverables({
    title: thread.title,
    executionSpec: thread.executionSpec,
    userGoal: sessionGoal,
    targetFiles: thread.targetFiles,
  });
  const deliveryHint = buildDeliveryRequirementHint(expectedDeliverables);

  // 严格静态前缀（跨任务稳定不变，最大化命中厂商 Prompt Prefix Cache）
  const staticPrefix = [
    thinkingLevel !== 'low' ? dispatchPreface : '',
    noExtraDocRule,
    prerequisiteHint,
    workerBlueprintBlock,
  ]
    .filter(Boolean)
    .join('\n\n');

  // A local validation retry is not a new project milestone. Only an integrated
  // predecessor can make this a revision of an earlier candidate.
  const managed = this.runBatches.get(this.threadRunIdMap.get(thread.id) ?? '')?.managed;
  const task = managed?.tasks.find(t => managed.threads.get(t.id) === thread.id);
  const writing = task?.writeScope?.length && (task.role === 'implement' || task.role === 'docs');
  const revision = writing && managed?.evidence.attempts.some(a => a.taskId === task.id && a.after && a.receipt === 'PASSED');
  const resubmitting = writing && !revision && !!thread.reworkReason;
  const mode = revision ? '候选修订：依据变更要求处理已交付的版本。'
    : resubmitting ? '本阶段补交：上次交付未成立，继续完成原阶段，不切换版本。'
    : '当前阶段首次交付：按执行规范完成本阶段内容，后续里程碑不是本次任务。';

  // 动态后缀（按单次任务/返工轮次变化）
  const dynamicSuffix = [
    thinkingHint,
    deliveryHint,
    sessionMemory,
    taskContextBlock,
    `任务标题: ${thread.title}`,
    thread.targetFiles.length > 0 ? `目标文件: ${thread.targetFiles.join(', ')}` : '',
    thread.reworkReason ? (resubmitting ? '本阶段缺项：' : '上次返工纠偏要求: ') + thread.reworkReason : '',
    thread.reworkReason && thread.receipt ? `[上轮回执，仅作证据] ${JSON.stringify({
      summary: thread.receipt.summary.slice(0, 500), checks: thread.receipt.testOutput?.slice(-1000),
    })}` : '',
    `执行规范:\n${thread.executionSpec}`,
    cliAttachments,
    writing ? '[本次执行] '+mode+' 现在就使用文件编辑工具在当前工作树内完成修改，先写入并回读目标文件再回复。若执行规范明确分阶段，先交当前阶段的可检查产物，不要因最终验收标准不同而等候或跳步。无法执行则具体说明阻塞。' : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const prompt = [staticPrefix, '---', dynamicSuffix].filter(Boolean).join('\n\n');
  const prefixHash = staticPrefix
    ? createHash('sha256').update(staticPrefix).digest('hex').slice(0, 16)
    : '';

  return {
    prompt,
    staticPrefix,
    dynamicSuffix,
    staticPrefixTokens: staticPrefix ? estimateTokenCount(staticPrefix) : 0,
    prefixHash,
  };
}

export function buildWorkerPrompt(this: Port,
  thread: ThreadNode,
  thinkingLevel: ThinkingLevel,
  taskContextBlock: string,
  workerBlueprintBlock: string
): string {
  return this.buildWorkerPromptParts(
    thread,
    thinkingLevel,
    workerBlueprintBlock,
    taskContextBlock
  ).prompt;
}

export function appendThreadLog(this: Port, threadId: string, chunk: string): void {
  const runtime = this.activeThreads.get(threadId);
  if (runtime) {
    runtime.logBuffer = (runtime.logBuffer + chunk).slice(-40_000);
  }

  let sessionId = runtime?.sessionId;
  if (!sessionId) {
    try {
      sessionId = this.deps.repo.getThreadById(threadId)?.sessionId;
    } catch {
      sessionId = undefined;
    }
  }

  if (sessionId) {
    this.emit({
      type: 'PTY_DATA',
      threadId,
      sessionId,
      data: chunk,
      timestamp: Date.now(),
    });
  }

  const now = Date.now();
  const lastPersist = this.lastThreadLogPersistAt.get(threadId) ?? 0;
  if (now - lastPersist < 250) {
    return;
  }
  this.lastThreadLogPersistAt.set(threadId, now);

  const stripped = chunk
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const latestLine = stripped[stripped.length - 1];

  try {
    const thread = this.deps.repo.getThreadById(threadId);
    if (thread) {
      this.deps.repo.updateThread(threadId, {
        latestLine: latestLine ? latestLine.slice(0, 140) : thread.latestLine,
        logSnapshot: runtime?.logBuffer ?? (thread.logSnapshot + chunk).slice(-40_000),
      });
    }
  } catch {
    // 忽略服务关闭后残留子进程输出的日志写库异常
  }
}

export function flushThreadLog(this: Port, threadId: string): void {
  const runtime = this.activeThreads.get(threadId);
  if (!runtime) return;
  this.lastThreadLogPersistAt.set(threadId, Date.now());
  const stripped = runtime.logBuffer
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const latestLine = stripped[stripped.length - 1];
  try {
    const thread = this.deps.repo.getThreadById(threadId);
    if (thread) {
      this.deps.repo.updateThread(threadId, {
        latestLine: latestLine ? latestLine.slice(0, 140) : thread.latestLine,
        logSnapshot: runtime.logBuffer,
      });
    }
  } catch {
    // 忽略写库异常
  }
}

export function buildReworkReason(this: Port,
  exitCode: number,
  logs: string,
  workspacePath?: string
): { summary: string; detail: string; savedChars: number } {
  const lower = logs.toLowerCase();
  if (lower.includes('api key') || lower.includes('unauthorized') || lower.includes('login')) {
    const msg = '目标 CLI 缺少有效的模型 API 认证凭据';
    return { summary: msg, detail: msg, savedChars: 0 };
  }
  const compacted = compactBuildOrTestDiagnostics({
    rawLogs: logs,
    workspacePath,
    exitCode,
    maxChars: 1800,
  });
  const savedChars = Math.max(0, compacted.rawChars - compacted.compactChars);
  if (compacted.errorCount > 0) {
    return {
      summary: compacted.summary,
      detail: compacted.compactText,
      savedChars,
    };
  }
  if (lower.includes('enoent') || lower.includes('not found')) {
    return {
      summary: '目标文件或命令行依赖不存在',
      detail: compacted.compactText,
      savedChars,
    };
  }
  return {
    summary: compacted.summary || `子任务进程非正常退出 (exitCode=${exitCode})，需核验输出并重试`,
    detail: compacted.compactText,
    savedChars,
  };
}

export function recomputeSessionCompletion(this: Port, sessionId: string, completed?: RunBatchState, success?: boolean): void {
  const session = this.deps.repo.getSessionById(sessionId);
  if (!session) return;
  const batches = [...this.runBatches.values()].filter(b => b.sessionId === sessionId && b.managed);
  const active = batches.filter(b => !b.feedbackEmitted).at(-1);
  const current = active ?? completed;
  if (!current || (!active && batches.at(-1) !== completed) || (!active && session.planStatus === 'AWAITING_PLAN_APPROVAL')) return;
  const threads = current.threadIds.map(id => this.deps.repo.getThreadById(id)).filter((t): t is ThreadNode => !!t);
  const avg = Math.round(threads.reduce((sum, t) => sum + t.progress, 0) / Math.max(threads.length, 1));
  const updated = this.deps.repo.updateSession(sessionId, {
    progress: active ? Math.min(99, avg) : success ? 100 : Math.min(99, avg),
    planStatus: active ? 'EXECUTING' : success ? 'COMPLETED' : 'IDLE',
  });
  if (updated) this.emit({ type: 'SESSION_UPDATED', session: updated });
}
