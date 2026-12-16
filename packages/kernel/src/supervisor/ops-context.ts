import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  type AgentInfo,
  type DispatchTranscriptItem,
  type ModelRouteDecision,
  type SkillItem,
  type ThinkingLevel,
  type ThreadNode,
  type WsServerEvent,
} from '@agent-office/shared';
import type { KernelRepository, TokenEfficiencySummary, TokenTelemetryPhase } from '../db/repository.js';
import { type RepoIndexResult } from '../indexer/repo-indexer.js';
import type { MatchSkillToolInput, ReadHistoryMessageToolInput, SearchHistoryToolInput } from '../mcp/mcp-server.js';
import { buildSessionMemoryContext, extractDateRangeFromHint } from './session-memory.js';

import type { OrchestrationPorts } from './orchestrator.js';

type Port = Pick<OrchestrationPorts,
  'deps' |
  'directMentionThreadIds' |
  'emit' |
  'exhaustedRouteKeys' |
  'findAgentByIdOrName' |
  'getAgents' |
  'listPrerequisiteSkills' |
  'repoIndexer' |
  'resolveWorkspacePath' |
  'sessionPrerequisitesDisabled' |
  'threadRouteMap' |
  'threadRunIdMap' |
  'threadThinkingMap' |
  'threadUsageMap'
>;

export function listRecentDispatchTranscripts(this: Port, limit: number, sessionId?: string): DispatchTranscriptItem[] {
  return this.deps.repo.listDispatchTranscripts(limit, sessionId);
}

export function recordWorkerDispatchTranscript(this: Port, params: {
  thread: ThreadNode;
  workerAgent: AgentInfo;
  modelId: string;
  routeStage?: ModelRouteDecision['stage'];
  dispatchedPrompt: string;
  systemPrompt?: string;
  thinkingLevel: ThinkingLevel;
}): void {
  const session = this.deps.repo.getSessionById(params.thread.sessionId);
  const supervisorId = session?.supervisorAgentId ?? 'claude';
  const supervisor = this.findAgentByIdOrName(supervisorId, supervisorId);
  const disabled = this.sessionPrerequisitesDisabled.get(params.thread.sessionId) ?? false;
  const prereqNames =
    params.thinkingLevel !== 'low' && !disabled
      ? this.listPrerequisiteSkills('worker', session?.workspacePath).map((s) => s.name)
      : [];

  const item: DispatchTranscriptItem = {
    id: `disp_${randomUUID().slice(0, 8)}`,
    sessionId: params.thread.sessionId,
    threadId: params.thread.id,
    timestamp: Date.now(),
    supervisorId,
    supervisorName: supervisor?.displayName ?? supervisorId,
    workerAgentId: params.workerAgent.id,
    workerAgentName: params.workerAgent.displayName,
    modelId: params.modelId,
    routeStage: params.routeStage,
    taskTitle: params.thread.title,
    dispatchedPrompt: params.dispatchedPrompt,
    ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
    prerequisiteSkills: prereqNames,
    isDirectMention: this.directMentionThreadIds.has(params.thread.id),
  };

  try {
    this.deps.repo.addDispatchTranscript(item);
  } catch {
    // 避免日志入库异常阻断主控派单流程
  }
}

export function markRouteExhausted(this: Port, route: ModelRouteDecision, reason: string): void {
  const until = Date.now() + 10 * 60_000;
  const primaryKey = `${route.targetKind}:${route.agentId}:${route.modelId}`;
  this.exhaustedRouteKeys.set(primaryKey, { reason, until });
  if (route.providerId) {
    this.exhaustedRouteKeys.set(`api:provider_${route.providerId}:${route.modelId}`, {
      reason,
      until,
    });
  }
}

export function getActiveExhaustedKeys(this: Port): Set<string> {
  const now = Date.now();
  const active = new Set<string>();
  for (const [key, item] of this.exhaustedRouteKeys.entries()) {
    if (item.until <= now) {
      this.exhaustedRouteKeys.delete(key);
    } else {
      active.add(key);
    }
  }
  return active;
}

export function resolveAgentForRoute(this: Port,
  route: ModelRouteDecision,
  supervisorId: string
): AgentInfo {
  const existing = this.findAgentByIdOrName(route.agentId, supervisorId);
  if (existing) {
    return {
      ...existing,
      kind: route.targetKind,
      providerId: route.providerId ?? existing.providerId,
      modelId: route.modelId,
      installed: route.targetKind === 'api' ? true : existing.installed,
    };
  }

  if (route.targetKind === 'api' && route.providerId) {
    return {
      id: route.agentId,
      name: route.agentId,
      displayName: route.agentName,
      kind: 'api',
      installed: true,
      providerId: route.providerId,
      modelId: route.modelId,
      status: 'IDLE',
      isSupervisor: false,
      progress: 0,
      roleTag: 'API 成本路由成员',
    };
  }

  return {
    id: route.agentId,
    name: route.agentId,
    displayName: route.agentName,
    kind: route.targetKind,
    installed: false,
    providerId: route.providerId,
    modelId: route.modelId,
    status: 'OFFLINE',
    isSupervisor: false,
    progress: 0,
  };
}

export function emit(this: Port, event: WsServerEvent): void {
  if (event.type === 'THREAD_UPDATED') {
    const runId = event.thread.runId ?? this.threadRunIdMap.get(event.thread.id);
    const thinking = this.threadThinkingMap.get(event.thread.id);
    const route = this.threadRouteMap.get(event.thread.id);
    const usage = this.threadUsageMap.get(event.thread.id);
    const quota = this.deps.quotaTracker?.getAgentQuota(event.thread.agentId);
    const modelId =
      route?.modelId ??
      event.thread.modelId ??
      quota?.modelId ??
      this.deps.quotaTracker?.getAgentModelId(event.thread.agentId);
    if (runId || quota || modelId || thinking || route || usage) {
      this.deps.broadcast({
        type: 'THREAD_UPDATED',
        thread: {
          ...event.thread,
          ...(runId ? { runId } : {}),
          ...(modelId ? { modelId } : {}),
          ...(quota ? { quota } : {}),
          ...(usage
            ? {
                tokenSource: usage.tokenSource,
                usedTokens: usage.usedTokens,
                promptTokens: usage.promptTokens,
                completionTokens: usage.completionTokens,
              }
            : {}),
          ...(thinking
            ? {
                thinkingLevel: thinking.level,
                complexityScore: thinking.score,
                thinkingReason: `${thinking.label} (${thinking.score}/100) · ${thinking.reasons.join('；')}`,
              }
            : {}),
          ...(route
            ? {
                routeStage: route.stage,
                routeTier: route.tier,
                routeReason: route.reason,
                fallbackTrail: route.fallbackTrail,
              }
            : {}),
        },
      });
      return;
    }
  }
  this.deps.broadcast(event);
}

/**
 * 获取当前聚合后的完整智能体列表
 */
export function getAgents(this: Port, supervisorAgentId: string): AgentInfo[] {
  const baseAgents = this.deps.scanner.buildAgentsList({
    cliStore: this.deps.scanner.getCachedCliStore(),
    customAgents: this.deps.repo.listCustomAgents(),
    providers: this.deps.repo.listProviders(true),
    supervisorAgentId,
  });
  const cliOverrides = this.deps.repo.getCliModelOverrides();
  if (Object.keys(cliOverrides).length === 0) {
    return baseAgents;
  }
  return baseAgents.map((agent) => {
    if (agent.kind !== 'cli') return agent;
    const overrideModel = cliOverrides[agent.id]?.trim();
    if (!overrideModel) return agent;
    return {
      ...agent,
      modelId: overrideModel,
      ...(agent.quota
        ? {
            quota: {
              ...agent.quota,
              modelId: overrideModel,
            },
          }
        : {}),
    };
  });
}

export function broadcastAgentsUpdated(this: Port, sessionId?: string): void {
  const session = sessionId
    ? this.deps.repo.getSessionById(sessionId)
    : this.deps.repo.listSessions()[0] ?? null;
  const supervisorId = session?.supervisorAgentId ?? 'claude';
  const agents = this.getAgents(supervisorId);
  this.emit({
    type: 'AGENTS_UPDATED',
    agents,
    cliStore: this.deps.scanner.getCachedCliStore(),
  });
}

// ============================================================================
// MCP 统一工具实现 (4 个核心指挥棒工具)
// ============================================================================

export async function matchAndLoadSkill(this: Port, input: MatchSkillToolInput): Promise<SkillItem | null> {
  return this.deps.skillManager.matchAndLoadSkill(
    input.taskDescription,
    input.explicitSkillName,
    input.workspacePath
  );
}

export function listPrerequisiteSkills(this: Port, role?: 'supervisor' | 'worker', workspacePath?: string): SkillItem[] {
  return this.deps.skillManager.listPrerequisiteSkills(role, workspacePath);
}

export function buildSessionMemoryBlock(this: Port,
  sessionId: string,
  role: 'supervisor' | 'worker',
  options?: {
    excludeMessageId?: string;
    excludeThreadId?: string;
    currentQuery?: string;
    targetAgentId?: string;
  }
): string {
  const session = this.deps.repo.getSessionById(sessionId);
  const allThreads = this.deps.repo.listThreadsBySession(sessionId);
  const threads = options?.excludeThreadId
    ? allThreads.filter((t) => t.id !== options.excludeThreadId)
    : allThreads;
  const messages = this.deps.repo.listMessagesBySession(sessionId);
  const memories = session ? this.deps.repo.listMemoriesByWorkspace(session.workspacePath) : [];

  const budgetAgentId =
    options?.targetAgentId ??
    session?.supervisorAgentId ??
    'claude';
  const contextWindowTokens =
    this.deps.quotaTracker?.getAgentQuota(budgetAgentId)?.limitTokens;

  let crossSessionMatches: ReturnType<KernelRepository['searchHistoryMessages']> = [];
  if (session?.workspacePath && options?.currentQuery?.trim()) {
    try {
      crossSessionMatches = this.deps.repo
        .searchHistoryMessages({
          sessionId,
          workspacePath: session.workspacePath,
          query: options.currentQuery,
          includeCrossSession: true,
          limit: 6,
        })
        .filter((m) => m.sessionId !== sessionId);
    } catch {
      crossSessionMatches = [];
    }
  }

  return buildSessionMemoryContext({
    threads,
    messages,
    excludeMessageId: options?.excludeMessageId,
    role,
    rollingSummary: session?.rollingSummary,
    memories,
    currentQuery: options?.currentQuery,
    contextWindowTokens,
    crossSessionMatches,
    mcpToolsAvailable: role === 'supervisor' && Boolean(this.deps.getSupervisorMcpConfigPath?.()),
  });
}

export async function searchConversationHistory(this: Port, input: SearchHistoryToolInput): Promise<{
  total: number;
  results: Array<{
    messageId: string;
    sessionId: string;
    sessionTitle?: string;
    type: string;
    senderName?: string;
    timestamp: number;
    timeText: string;
    excerpt: string;
    fullLength: number;
  }>;
}> {
  const targetSession = input.sessionId
    ? this.deps.repo.getSessionById(input.sessionId)
    : this.deps.repo.listSessions()[0];
  const dateRange = extractDateRangeFromHint(input.dateHint);
  const hits = this.deps.repo.searchHistoryMessages({
    sessionId: targetSession?.id ?? input.sessionId,
    workspacePath: targetSession?.workspacePath,
    query: input.query,
    startTs: dateRange.startTs,
    endTs: dateRange.endTs,
    includeCrossSession: input.includeCrossSession !== false,
    limit: input.limit ?? 8,
  });
  const formatTs = (ts: number) => {
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${min}`;
  };
  return {
    total: hits.length,
    results: hits.map((m) => ({
      messageId: m.id,
      sessionId: m.sessionId,
      sessionTitle: m.sessionTitle,
      type: m.type,
      senderName: m.senderName,
      timestamp: m.timestamp,
      timeText: formatTs(m.timestamp),
      excerpt: m.content.length > 480 ? `${m.content.slice(0, 480).trimEnd()}…` : m.content,
      fullLength: m.content.length,
    })),
  };
}

export async function readHistoryMessage(this: Port, input: ReadHistoryMessageToolInput): Promise<{
  found: boolean;
  sessionTitle?: string;
  targetMessageId?: string;
  messages: Array<{
    messageId: string;
    type: string;
    senderName?: string;
    timestamp: number;
    timeText: string;
    content: string;
    isTarget: boolean;
  }>;
}> {
  const res = this.deps.repo.getMessageWithContext(
    input.messageId,
    input.neighborRadius ?? 1
  );
  if (!res) {
    return { found: false, messages: [] };
  }
  const formatTs = (ts: number) => {
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${min}`;
  };
  return {
    found: true,
    sessionTitle: res.sessionTitle,
    targetMessageId: res.target.id,
    messages: res.context.map((m) => ({
      messageId: m.id,
      type: m.type,
      senderName: m.senderName,
      timestamp: m.timestamp,
      timeText: formatTs(m.timestamp),
      content: m.content,
      isTarget: m.id === res.target.id,
    })),
  };
}

export function resolveWorkspacePath(this: Port, requestedPath?: string): string {
  const trimmed = requestedPath?.trim();
  if (trimmed) return path.resolve(trimmed);
  const activeSession = this.deps.repo.listSessions()[0];
  if (activeSession?.workspacePath) return path.resolve(activeSession.workspacePath);
  return process.cwd();
}

export async function indexWorkspaceRepo(this: Port, workspacePath: string | undefined, force: boolean): Promise<RepoIndexResult> {
  const target = this.resolveWorkspacePath(workspacePath);
  return this.repoIndexer.indexWorkspace(target, { force });
}

export function getTokenEfficiencySummary(this: Port, sessionId?: string): TokenEfficiencySummary {
  return this.deps.repo.getTokenEfficiencySummary(sessionId);
}

export function recordTelemetryMetric(this: Port, params: {
  sessionId: string;
  threadId?: string | null;
  agentId: string;
  agentName: string;
  modelId: string;
  phase: TokenTelemetryPhase;
  attempt?: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
  staticPrefixTokens?: number;
  contextPackTokens?: number;
  prefixHash?: string;
  savedDiagChars?: number;
}): void {
  try {
    const promptTokens = Math.max(0, Math.round(params.promptTokens));
    const completionTokens = Math.max(0, Math.round(params.completionTokens));
    const reworkWasteTokens =
      params.phase === 'rework' ? promptTokens + completionTokens : 0;
    this.deps.repo.recordTaskTokenTelemetry({
      id: `tel_${randomUUID().slice(0, 12)}`,
      sessionId: params.sessionId,
      threadId: params.threadId ?? null,
      agentId: params.agentId,
      agentName: params.agentName,
      modelId: params.modelId || 'default-model',
      phase: params.phase,
      attempt: params.attempt ?? 1,
      promptTokens,
      completionTokens,
      cachedPromptTokens: Math.max(0, Math.round(params.cachedPromptTokens ?? 0)),
      staticPrefixTokens: Math.max(0, Math.round(params.staticPrefixTokens ?? 0)),
      contextPackTokens: Math.max(0, Math.round(params.contextPackTokens ?? 0)),
      reworkWasteTokens,
      savedDiagChars: Math.max(0, Math.round(params.savedDiagChars ?? 0)),
      prefixHash: params.prefixHash ?? '',
      createdAt: Date.now(),
    });
  } catch {
    // 忽略遥测落库异常，避免影响主调度流程
  }
}

export async function buildRepoMapContextBlock(this: Port,
  workspacePath: string,
  opts?: {
    query?: string;
    targetFiles?: string[];
    maxChars?: number;
    maxFiles?: number;
    includeMcpHint?: boolean;
  }
): Promise<string> {
  if (!workspacePath) return '';
  try {
    const mapRes = await this.repoIndexer.buildRepoMap(workspacePath, {
      query: opts?.query,
      targetFiles: opts?.targetFiles,
      maxChars: opts?.maxChars ?? 5200,
      maxFiles: opts?.maxFiles ?? 36,
    });
    if (!mapRes.text || mapRes.stats.fileCount === 0) return '';

    const sections = [
      `[代码库结构骨架图 (Repo Map · ${mapRes.shownFiles}/${mapRes.stats.fileCount} 文件)]\n${mapRes.text}`,
    ];
    if (opts?.includeMcpHint) {
      sections.push(
        '[精准代码查档能力]\n你已挂载 `get_repo_map`、`find_symbol`、`read_symbol_body` 与 `find_references` MCP 工具。定位函数或调用关系时请优先按符号与行号精准切片读取，避免整文件暴力检索以节省上下文 Token。'
      );
    }
    return sections.join('\n\n');
  } catch {
    return '';
  }
}
