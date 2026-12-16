import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { getDatabaseSchemaVersion } from './database.js';
import { projectDelivery } from '../supervisor/delivery.js';
import type { RunEvidence } from '../supervisor/run-evidence.js';
import {
  DEFAULT_MODEL_ROUTING_POLICY,
  normalizePlanningTimeouts,
  DEFAULT_OFFICE3D_DIY_CONFIG,
  type Attachment,
  type AttachmentKind,
  type ChatMessage,
  type CreateCustomAgentRequest,
  type CreateSessionRequest,
  type CustomAgentConfig,
  type DispatchTranscriptItem,
  type ExecutionReceipt,
  type MessageType,
  type ModelRoutingPolicy,
  type Office3DDiyAnimation,
  type Office3DDiyConfig,
  type Office3DDiyItem,
  type Office3DDiyMaterial,
  type Office3DDiyShape,
  type Office3DLightingMode,
  type PlanPayload,
  type PlanStatus,
  type ProjectMemory,
  type ProjectMemoryCategory,
  type ProviderConfig,
  type ProviderType,
  type RecoveryRequest,
  type RouteStage,
  type SessionDetail,
  type TimelineSnapshot,
  TIMELINE_SIZE,
  isTimelineNoise,
  type SessionSummary,
  type ThreadNode,
  type ThreadStatus,
  type UpdateModelRoutingPolicyRequest,
  type UpdateSessionRequest,
  type UpsertMemoryRequest,
  type UpsertProviderRequest,
} from '@agent-office/shared';

export interface RepoFileRecord {
  id: string;
  workspacePath: string;
  relPath: string;
  language: string;
  sizeBytes: number;
  lineCount: number;
  mtimeMs: number;
  contentHash: string;
  importsCount: number;
  exportsCount: number;
  summary: string;
  indexedAt: number;
}

export interface RepoSymbolRecord {
  id: string;
  workspacePath: string;
  relPath: string;
  name: string;
  qualifiedName: string;
  kind: string;
  signature: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  docSummary: string;
}

export interface RepoEdgeRecord {
  id: string;
  workspacePath: string;
  sourceRelPath: string;
  targetSpecifier: string;
  resolvedRelPath: string | null;
  importedNames: string[];
  kind: string;
}

export interface RepoIndexStats {
  workspacePath: string;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  lastIndexedAt: number | null;
}

export interface ProjectBlueprintModuleInfo {
  name: string;
  fileCount: number;
  entries: string[];
}

export interface ProjectBlueprintRecord {
  workspacePath: string;
  techStack: string[];
  packageManager: string;
  scripts: Record<string, string>;
  moduleMap: ProjectBlueprintModuleInfo[];
  conventions: string[];
  blueprintMarkdown: string;
  sourceFingerprint: string;
  updatedAt: number;
}

export interface ContextPackRecord {
  id: string;
  sessionId: string;
  threadId: string | null;
  workspacePath: string;
  taskTitle: string;
  targetFiles: string[];
  forbiddenFiles: string[];
  dependencyFiles: string[];
  packText: string;
  estimatedTokens: number;
  createdAt: number;
}

export type TokenTelemetryPhase = 'planning' | 'worker' | 'rework';

export interface TaskTokenTelemetryRecord {
  id: string;
  sessionId: string;
  threadId: string | null;
  agentId: string;
  agentName: string;
  modelId: string;
  phase: TokenTelemetryPhase;
  attempt: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  staticPrefixTokens: number;
  contextPackTokens: number;
  reworkWasteTokens: number;
  savedDiagChars: number;
  prefixHash: string;
  createdAt: number;
}

export interface TokenEfficiencyPhaseBreakdown {
  phase: TokenTelemetryPhase;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface TokenEfficiencySummary {
  sessionId?: string;
  totalCalls: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  staticPrefixTokens: number;
  cacheablePrefixRatio: number;
  prefixRepeatHits: number;
  planningTokens: number;
  workerTokens: number;
  reworkWasteTokens: number;
  reworkWasteRatio: number;
  avgContextPackTokens: number;
  totalSavedDiagChars: number;
  byPhase: TokenEfficiencyPhaseBreakdown[];
  recent: TaskTokenTelemetryRecord[];
}

function normalizeMemoryCategory(raw: unknown): ProjectMemoryCategory {
  if (raw === 'preference' || raw === 'architecture' || raw === 'pitfall' || raw === 'experience') {
    return raw;
  }
  return 'experience';
}

function normalizeMemoryKey(text: string): string {
  return text.trim().toLowerCase().replace(/[\s,，。、；;：:！!？?`'"()（）]/g, '');
}

type DbRow = Record<string, SQLOutputValue>;

const MAX_PERSISTED_LOG_SNAPSHOT_CHARS = 16_000;
const MAX_OLD_THREAD_LOG_SNAPSHOT_CHARS = 4_000;
const MAX_DISPATCH_TRANSCRIPTS = 50;
const MAX_TRANSCRIPT_PROMPT_CHARS = 4_000;
const MAX_TRANSCRIPT_SYSTEM_CHARS = 1_500;

function trimLogTail(raw: string | undefined, maxChars = MAX_PERSISTED_LOG_SNAPSHOT_CHARS): string {
  if (!raw) return '';
  return raw.length > maxChars ? raw.slice(-maxChars) : raw;
}

function asString(val: SQLOutputValue | undefined, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function asOptionalString(val: SQLOutputValue | undefined): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function asNumber(val: SQLOutputValue | undefined, fallback = 0): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return fallback;
}

function safeParseJson<T>(raw: SQLOutputValue | undefined, fallback: T): T {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 将 API Key 脱敏处理（例如 sk-****1234）
 */
export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`;
  }
  const prefix = trimmed.slice(0, Math.min(4, trimmed.length - 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}****${suffix}`;
}

export interface ManagedRunSnapshot extends Partial<RunEvidence> {
  schemaVersion?: 1; revision?: number; interruptedPhase?: string; cancelled?: boolean;
  repository?: string; originalBranch?: string; workspaceKey?: string; supervisorId?: string; allowAutoPublish?: boolean;
  runId?: string; sessionId: string; workspace: string; phase: string; threadIds: string[]; goal: string;
  planId?: string; revisionCount?: number; originMessageId?: string; attachmentIds?: string[];
  tasks?: PlanPayload['proposedTasks']; policy?: ModelRoutingPolicy; disablePrerequisites?: boolean;
  dispatchDecisions?: PlanPayload['dispatchDecisions'];
  lockedAgentIds?: Record<string, string>;
  candidateBranch?: string; candidatePath?: string; candidateSha?: string; originalSha?: string; summary?: string;
}

/** 仅在审批时取证。非 Git、分离 HEAD 或读取失败仍可走原派发流程。 */
function approvalWorkspace(workspaceKey: string): Pick<ManagedRunSnapshot, 'workspace' | 'repository' | 'originalBranch' | 'originalSha'> {
  let workspace = workspaceKey;
  try {
    workspace = realpathSync(workspaceKey);
    const output = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD'], {
      cwd: workspace, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [commonDir, originalSha, originalBranch] = output.trimEnd().split(/\r?\n/);
    if (isAbsolute(commonDir) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(originalSha) && originalBranch?.startsWith('refs/heads/')) {
      return { workspace, repository: realpathSync(commonDir), originalBranch, originalSha };
    }
  } catch { /* 无法核实基线时不补造审批证据 */ }
  return { workspace };
}

/** 基于 SQLite 的完整持久化仓库 */
export type TimelineCursor = { before?: string; after?: string; end?: string };

export class KernelRepository {
  constructor(private readonly db: DatabaseSync) {
    db.function('af_timeline_noise', { deterministic: true }, text => Number(isTimelineNoise(asString(text))));
  }

  private inRunTransaction = false;

  /** 先锁定写入，再检查快照版本。旧版 Node 的 DatabaseSync 尚无 isTransaction。 */
  atomicRun<T>(fn: () => T): T {
    const outer = this.inRunTransaction;
    const nested = outer || this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT managed_run' : 'BEGIN IMMEDIATE');
    this.inRunTransaction = true;
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE managed_run' : 'COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction !== false) {
        this.db.exec(nested ? 'ROLLBACK TO managed_run; RELEASE managed_run' : 'ROLLBACK');
      }
      throw error;
    } finally {
      this.inRunTransaction = outer;
    }
  }

  // ============================================================================
  // Sessions
  // ============================================================================

  private mapSessionRow(row: DbRow): SessionSummary {
    const rollingSummary = asOptionalString(row.rolling_summary);
    const summarizedCount = asNumber(row.summarized_count, 0);
    return {
      id: asString(row.id),
      title: asString(row.title),
      workspacePath: asString(row.workspace_path),
      supervisorAgentId: asString(row.supervisor_agent_id),
      requirePlanApproval: asNumber(row.require_plan_approval, 1) !== 0,
      planStatus: asString(row.plan_status, 'IDLE') as PlanStatus,
      progress: asNumber(row.progress, 0),
      ...(rollingSummary ? { rollingSummary } : {}),
      ...(summarizedCount > 0 ? { summarizedCount } : {}),
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
    };
  }

  listSessions(): SessionSummary[] {
    const stmt = this.db.prepare(
      'SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC'
    );
    const rows = stmt.all() as DbRow[];
    return rows.map((row) => this.mapSessionRow(row));
  }

  getSessionById(sessionId: string): SessionSummary | null {
    const stmt = this.db.prepare('SELECT * FROM sessions WHERE id = ?');
    const row = stmt.get(sessionId) as DbRow | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  createSession(input: CreateSessionRequest, defaultWorkspacePath: string, defaultSupervisorId: string): SessionSummary {
    const now = Date.now();
    const id = `sess_${randomUUID().slice(0, 8)}`;
    const workspacePath = input.workspacePath?.trim() || defaultWorkspacePath;
    const title = input.title?.trim() || `工作区 · ${workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? '默认会话'}`;
    const supervisorAgentId = input.supervisorAgentId?.trim() || defaultSupervisorId;
    const requirePlanApproval = input.requirePlanApproval ?? true;

    const stmt = this.db.prepare(`
      INSERT INTO sessions (
        id, title, workspace_path, supervisor_agent_id,
        require_plan_approval, plan_status, progress, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'IDLE', 0, ?, ?)
    `);
    stmt.run(
      id,
      title,
      workspacePath,
      supervisorAgentId,
      requirePlanApproval ? 1 : 0,
      now,
      now
    );

    const created = this.getSessionById(id);
    if (!created) {
      throw new Error('Failed to retrieve created session');
    }
    return created;
  }

  updateSession(
    sessionId: string,
    patch: UpdateSessionRequest & {
      planStatus?: PlanStatus;
      progress?: number;
      rollingSummary?: string;
      summarizedCount?: number;
    }
  ): SessionSummary | null {
    const existing = this.getSessionById(sessionId);
    if (!existing) return null;

    const nextRolling =
      patch.rollingSummary !== undefined ? patch.rollingSummary : existing.rollingSummary;
    const nextSummarized =
      patch.summarizedCount !== undefined
        ? Math.max(0, Math.round(patch.summarizedCount))
        : (existing.summarizedCount ?? 0);

    const next: SessionSummary = {
      ...existing,
      title: patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      workspacePath: patch.workspacePath !== undefined ? patch.workspacePath.trim() || existing.workspacePath : existing.workspacePath,
      supervisorAgentId: patch.supervisorAgentId !== undefined ? patch.supervisorAgentId : existing.supervisorAgentId,
      requirePlanApproval: patch.requirePlanApproval !== undefined ? patch.requirePlanApproval : existing.requirePlanApproval,
      planStatus: patch.planStatus !== undefined ? patch.planStatus : existing.planStatus,
      progress: patch.progress !== undefined ? Math.max(0, Math.min(100, Math.round(patch.progress))) : existing.progress,
      ...(nextRolling ? { rollingSummary: nextRolling } : {}),
      ...(nextSummarized > 0 ? { summarizedCount: nextSummarized } : {}),
      updatedAt: Date.now(),
    };

    const stmt = this.db.prepare(`
      UPDATE sessions
      SET title = ?, workspace_path = ?, supervisor_agent_id = ?,
          require_plan_approval = ?, plan_status = ?, progress = ?,
          rolling_summary = ?, summarized_count = ?, updated_at = ?
      WHERE id = ?
    `);
    stmt.run(
      next.title,
      next.workspacePath,
      next.supervisorAgentId,
      next.requirePlanApproval ? 1 : 0,
      next.planStatus,
      next.progress,
      nextRolling ?? '',
      nextSummarized,
      next.updatedAt,
      sessionId
    );
    return next;
  }

  deleteSession(sessionId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    const result = stmt.run(sessionId);
    return Number(result.changes) > 0;
  }

  ensureDefaultSession(defaultWorkspacePath: string, defaultSupervisorId: string): SessionSummary {
    const sessions = this.listSessions();
    if (sessions.length > 0) {
      return sessions[0];
    }
    return this.createSession(
      {
        title: '默认工作区',
        workspacePath: defaultWorkspacePath,
        supervisorAgentId: defaultSupervisorId,
        requirePlanApproval: true,
      },
      defaultWorkspacePath,
      defaultSupervisorId
    );
  }

  /** Indexed (timestamp, rowid) seek; public cursors are message IDs scoped to one session. */
  timeline(sessionId: string, cursor: TimelineCursor = {}): TimelineSnapshot | null {
    if (!this.getSessionById(sessionId)) return null;
    const { before, after, end } = cursor;
    const key = before ?? after ?? end;
    const anchor = key === undefined ? null : this.db.prepare(
      'SELECT timestamp, rowid AS pos FROM messages WHERE session_id=? AND id=?'
    ).get(sessionId, key);
    // A deleted anchor on reconnect means a fresh tail. Explicit page requests report stale cursors.
    if (!anchor && (before !== undefined || after !== undefined)) return null;
    const scope = "session_id=? AND type != 'THREAD_CARD' AND CASE WHEN type='SYSTEM_EVENT' THEN NOT af_timeline_noise(content) ELSE 1 END";
    const comparison = before !== undefined ? '<' : after !== undefined ? '>' : '<=';
    const seek = anchor ? ' AND (timestamp,rowid) ' + comparison + ' (?,?)' : '';
    const args = anchor ? [sessionId, anchor.timestamp, anchor.pos] : [sessionId];
    const direction = after ? ' ASC' : ' DESC';
    const rows = this.db.prepare('SELECT rowid AS pos,* FROM messages WHERE ' + scope + seek +
      ' ORDER BY timestamp' + direction + ', rowid' + direction + ' LIMIT ?').all(...args, TIMELINE_SIZE) as DbRow[];
    if (anchor && !rows.length) return end ? this.timeline(sessionId) : null;
    if (!after) rows.reverse();
    const total = Number(this.db.prepare('SELECT count(*) AS n FROM messages WHERE ' + scope).get(sessionId)!.n);
    const start = !anchor ? Math.max(0, total - rows.length) : Number(this.db.prepare(
      'SELECT count(*) AS n FROM messages WHERE ' + scope + ' AND (timestamp,rowid) < (?,?)'
    ).get(sessionId, rows[0].timestamp, rows[0].pos)!.n);
    // At the live edge always return the last full window, even after a partial newer page.
    if (after && rows.length < TIMELINE_SIZE) return this.timeline(sessionId);
    const ids = rows.map(r => asString(r.id));
    if (total > rows.length) {
      const extra = this.db.prepare("SELECT rowid AS pos,* FROM messages WHERE session_id=? AND " +
        "type IN ('SUPERVISOR_PLAN','PLAN_APPROVAL_CARD') AND " +
        "CASE WHEN json_valid(plan_payload_json) THEN json_extract(plan_payload_json,'$.status')='PENDING' " +
        "ELSE type='SUPERVISOR_PLAN' END").all(sessionId) as DbRow[];
      const present = new Set(ids);
      rows.push(...extra.filter(r => !present.has(asString(r.id))));
      rows.sort((a,b) => asNumber(a.timestamp)-asNumber(b.timestamp) || asNumber(a.pos)-asNumber(b.pos));
    }
    const messages = rows.map(row => this.mapMessageRow(row));
    const versions = Object.fromEntries(messages.map(message => [message.id,
      createHash('sha256').update(JSON.stringify(message)).digest('base64url').slice(0, 22)]));
    return { sessionId, messages, history: { ids, start, total, versions } };
  }

  originalInstruction(sessionId: string, runId: string): string | null {
    const row = this.db.prepare("SELECT * FROM messages WHERE session_id=? AND " +
      "CASE WHEN json_valid(plan_payload_json) THEN json_extract(plan_payload_json,'$.runId')=? ELSE 0 END " +
      'ORDER BY timestamp,rowid LIMIT 1').get(sessionId, runId);
    if (!row) return null;
    const plan = this.mapMessageRow(row).planPayload;
    const original = plan?.originMessageId ? this.getMessageById(plan.originMessageId) : null;
    return original?.sessionId === sessionId && original.type === 'USER_TEXT'
      ? original.content : plan?.originalGoal ?? null;
  }

  getSessionDetail(sessionId: string, cursor?: TimelineCursor): SessionDetail | null {
    const session = this.getSessionById(sessionId);
    if (!session) return null;

    const page = cursor && this.timeline(sessionId, cursor);
    if (cursor && !page) return null;
    const messages = page ? page.messages : this.listMessagesBySession(sessionId);
    // 重启后没有内存中的 threadRunIdMap。仅修正展示层，不改写旧线程及日志。
    const byThread = new Map<string,ManagedRunSnapshot>();
    for (const run of this.listManagedRuns(sessionId)) {
      for (const id of run.threadIds) if (!byThread.has(id)) byThread.set(id,run);
    }
    const threads = this.listThreadsBySession(sessionId).map(thread => {
      const run = byThread.get(thread.id);
      if (run) {
        thread.runId = run.runId;
        if (thread.status === 'FAILED' && thread.receipt?.status === 'PASSED' &&
            ['验收通过，尚未合入','已回传，本轮未通过或待验收'].includes(thread.latestLine ?? '')) {
          thread.status = 'DONE';
          thread.progress = 100;
        }
      }
      return thread;
    });
    const memories = this.listMemoriesByWorkspace(session.workspacePath);
    return {
      session,
      messages,
      ...(page ? { history: page.history } : {}),
      threads,
      memories,
    };
  }

  // ============================================================================
  // Messages
  // ============================================================================

  private mapMessageRow(row: DbRow): ChatMessage {
    const attachments = safeParseJson<Attachment[]>(row.attachments_json, []);
    const planPayload = safeParseJson<PlanPayload | undefined>(row.plan_payload_json, undefined);
    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      senderId: asString(row.sender_id),
      senderName: asOptionalString(row.sender_name),
      type: asString(row.type, 'USER_TEXT') as MessageType,
      content: asString(row.content),
      attachments,
      skillUsed: asOptionalString(row.skill_used),
      planPayload,
      linkedThreadId: asOptionalString(row.linked_thread_id),
      timestamp: asNumber(row.timestamp),
    };
  }

  listMessagesBySession(sessionId: string): ChatMessage[] {
    const stmt = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC'
    );
    const rows = stmt.all(sessionId) as DbRow[];
    return rows.map((row) => this.mapMessageRow(row));
  }

  getMessageById(messageId: string): ChatMessage | null {
    const stmt = this.db.prepare('SELECT * FROM messages WHERE id = ?');
    const row = stmt.get(messageId) as DbRow | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  addMessage(input: Omit<ChatMessage, 'id' | 'timestamp'> & { id?: string; timestamp?: number }): ChatMessage {
    const id = input.id ?? `msg_${randomUUID().slice(0, 10)}`;
    const timestamp = input.timestamp ?? Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO messages (
        id, session_id, sender_id, sender_name, type, content,
        attachments_json, skill_used, plan_payload_json, linked_thread_id, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      input.sessionId,
      input.senderId,
      input.senderName ?? null,
      input.type,
      input.content,
      JSON.stringify(input.attachments ?? []),
      input.skillUsed ?? null,
      input.planPayload ? JSON.stringify(input.planPayload) : null,
      input.linkedThreadId ?? null,
      timestamp
    );

    // 同步刷新会话 updated_at
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(timestamp, input.sessionId);

    return {
      id,
      sessionId: input.sessionId,
      senderId: input.senderId,
      senderName: input.senderName,
      type: input.type,
      content: input.content,
      attachments: input.attachments ?? [],
      skillUsed: input.skillUsed,
      planPayload: input.planPayload,
      linkedThreadId: input.linkedThreadId,
      timestamp,
    };
  }

  updateMessage(
    messageId: string,
    patch: Partial<Pick<ChatMessage, 'type' | 'content' | 'skillUsed' | 'planPayload' | 'linkedThreadId'>>
  ): ChatMessage | null {
    const existing = this.getMessageById(messageId);
    if (!existing) return null;

    const next: ChatMessage = {
      ...existing,
      type: patch.type !== undefined ? patch.type : existing.type,
      content: patch.content !== undefined ? patch.content : existing.content,
      skillUsed: patch.skillUsed !== undefined ? patch.skillUsed : existing.skillUsed,
      planPayload: patch.planPayload !== undefined ? patch.planPayload : existing.planPayload,
      linkedThreadId: patch.linkedThreadId !== undefined ? patch.linkedThreadId : existing.linkedThreadId,
    };

    const stmt = this.db.prepare(`
      UPDATE messages
      SET type = ?, content = ?, skill_used = ?, plan_payload_json = ?, linked_thread_id = ?
      WHERE id = ?
    `);
    stmt.run(
      next.type,
      next.content,
      next.skillUsed ?? null,
      next.planPayload ? JSON.stringify(next.planPayload) : null,
      next.linkedThreadId ?? null,
      messageId
    );
    return next;
  }

  deleteMessage(messageId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
    const result = stmt.run(messageId);
    return Number(result.changes) > 0;
  }

  findMessageByPlanId(sessionId: string, planId: string): ChatMessage | null {
    const messages = this.listMessagesBySession(sessionId);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].planPayload?.planId === planId) {
        return messages[i];
      }
    }
    return null;
  }

  /**
   * 混合 FTS5 (trigram) + SQL LIKE 全量历史消息检索（支持时间区间与同工作区跨会话查询）
   */
  searchHistoryMessages(params: {
    sessionId?: string;
    workspacePath?: string;
    query: string;
    startTs?: number;
    endTs?: number;
    includeCrossSession?: boolean;
    limit?: number;
  }): Array<ChatMessage & { sessionTitle?: string; score: number }> {
    const rawQuery = (params.query || '').trim();
    const limit = Math.max(1, Math.min(30, Math.floor(params.limit ?? 10)));
    const includeCrossSession = params.includeCrossSession !== false;

    const cleanLower = rawQuery.toLowerCase();
    const tokenSet = new Set<string>();
    for (const m of cleanLower.match(/[a-z0-9_.-]{2,}/g) ?? []) tokenSet.add(m);
    for (const h of cleanLower.match(/[a-z0-9]+[\u4e00-\u9fa5]|[\u4e00-\u9fa5][a-z0-9]+/g) ?? []) {
      tokenSet.add(h);
      if (h === '大a' || h === 'a股') {
        tokenSet.add('a股');
        tokenSet.add('大a');
        tokenSet.add('股市');
      }
    }
    for (const run of cleanLower.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      if (run.length <= 8) tokenSet.add(run);
      for (let i = 0; i < run.length - 1; i += 1) {
        tokenSet.add(run.slice(i, i + 2));
      }
    }
    const tokens = Array.from(tokenSet).slice(0, 24);
    const hasTimeBound = params.startTs !== undefined || params.endTs !== undefined;
    if (tokens.length === 0 && !hasTimeBound) return [];

    // 1. 先利用 FTS5 trigram 索引快速定位 3+ 字符词命中 ID（不可用时自动跳过）
    const ftsHitIds = new Set<string>();
    const ftsTokens = tokens.filter((t) => t.length >= 3).slice(0, 10);
    if (ftsTokens.length > 0) {
      try {
        const ftsExpr = ftsTokens
          .map((t) => `"${t.replace(/"/g, '""')}"`)
          .join(' OR ');
        const ftsRows = this.db
          .prepare('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ? LIMIT 200')
          .all(ftsExpr) as DbRow[];
        for (const row of ftsRows) {
          const mid = asString(row.message_id);
          if (mid) ftsHitIds.add(mid);
        }
      } catch {
        // 忽略 FTS5 降级到下方 LIKE / 内存评分
      }
    }

    // 2. 从会话作用域捞取候选记录并用 LIKE / 时间边界过滤，覆盖 2 字短词如 a股 / 股市 / 走势
    const whereParts: string[] = [
      "m.type IN ('USER_TEXT', 'EXECUTION_FEEDBACK', 'PLAN_APPROVAL_CARD')",
    ];
    const bindParams: Array<string | number> = [];

    if (includeCrossSession && params.workspacePath) {
      whereParts.push('s.workspace_path = ?');
      bindParams.push(params.workspacePath);
    } else if (params.sessionId) {
      whereParts.push('m.session_id = ?');
      bindParams.push(params.sessionId);
    }

    if (params.startTs !== undefined) {
      whereParts.push('m.timestamp >= ?');
      bindParams.push(params.startTs);
    }
    if (params.endTs !== undefined) {
      whereParts.push('m.timestamp <= ?');
      bindParams.push(params.endTs);
    }

    if (tokens.length > 0) {
      const orClauses: string[] = [];
      for (const tok of tokens.slice(0, 12)) {
        orClauses.push('lower(m.content) LIKE ?');
        bindParams.push(`%${tok}%`);
      }
      if (ftsHitIds.size > 0) {
        const ftsList = Array.from(ftsHitIds).slice(0, 80);
        orClauses.push(`m.id IN (${ftsList.map(() => '?').join(',')})`);
        bindParams.push(...ftsList);
      }
      whereParts.push(`(${orClauses.join(' OR ')})`);
    }

    const sql = `
      SELECT m.*, s.title AS session_title
      FROM messages m
      LEFT JOIN sessions s ON s.id = m.session_id
      WHERE ${whereParts.join(' AND ')}
      ORDER BY m.timestamp DESC
      LIMIT 120
    `;
    const rows = this.db.prepare(sql).all(...bindParams) as DbRow[];

    const scored = rows.map((row) => {
      const msg = this.mapMessageRow(row);
      const sessionTitle = asOptionalString(row.session_title);
      const lowerContent = msg.content.toLowerCase();
      let score = ftsHitIds.has(msg.id) ? 3 : 0;
      for (const tok of tokens) {
        if (lowerContent.includes(tok)) {
          score += tok.length >= 3 ? 3 : 2;
        }
      }
      if (params.sessionId && msg.sessionId === params.sessionId) {
        score += 2;
      }
      if (hasTimeBound) {
        score += 3;
      }
      return { ...msg, sessionTitle, score };
    });

    return scored
      .filter((item) => item.score > 0 || hasTimeBound)
      .sort((a, b) => b.score - a.score || b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  /**
   * 按消息 ID 读取完整未截断原文及其前后邻近对话上下文
   */
  getMessageWithContext(
    messageId: string,
    neighborRadius = 2
  ): { target: ChatMessage; sessionTitle?: string; context: ChatMessage[] } | null {
    const targetRow = this.db
      .prepare(
        `
      SELECT m.*, s.title AS session_title
      FROM messages m
      LEFT JOIN sessions s ON s.id = m.session_id
      WHERE m.id = ?
    `
      )
      .get(messageId) as DbRow | undefined;
    if (!targetRow) return null;

    const target = this.mapMessageRow(targetRow);
    const sessionTitle = asOptionalString(targetRow.session_title);
    const sessionMessages = this.listMessagesBySession(target.sessionId).filter(
      (m) =>
        m.id === target.id ||
        m.type === 'USER_TEXT' ||
        m.type === 'EXECUTION_FEEDBACK' ||
        m.type === 'PLAN_APPROVAL_CARD'
    );
    const idx = sessionMessages.findIndex((m) => m.id === target.id);
    if (idx === -1) {
      return { target, sessionTitle, context: [target] };
    }
    const radius = Math.max(0, Math.min(6, Math.floor(neighborRadius)));
    const start = Math.max(0, idx - radius);
    const end = Math.min(sessionMessages.length, idx + radius + 1);
    return {
      target,
      sessionTitle,
      context: sessionMessages.slice(start, end),
    };
  }

  // ============================================================================
  // Thread Nodes
  // ============================================================================

  /** 先获取写锁，再复查卡片版本。事务内不广播事件或启动工位。 */
  persistPlanMessage(input: {
    sessionId: string; supervisorId: string; supervisorName: string; plan: PlanPayload;
    existingMessageId?: string; approvalMessageId?: string; lockedAgentIds?: Record<string, string>;
  }): ChatMessage | null {
    const { sessionId, plan, supervisorId, existingMessageId, approvalMessageId } = input;
    return this.atomicRun(() => {
      const session = this.getSessionById(sessionId);
      if (!session) throw new Error('方案所属会话不存在');
      if (plan.previousPlanId && !approvalMessageId && !existingMessageId && plan.status === 'PENDING') {
        this.db.prepare('INSERT INTO stage_offers(session_id, previous_plan_id, next_plan_id) VALUES (?, ?, ?)')
          .run(sessionId, plan.previousPlanId, plan.planId);
      }
      let message: ChatMessage | null;
      if (approvalMessageId) {
        const card = this.getMessageById(approvalMessageId);
        if (card?.sessionId !== sessionId || card.type !== 'PLAN_APPROVAL_CARD' ||
            card.planPayload?.planId !== plan.planId || card.planPayload.revisionCount !== plan.revisionCount) {
          throw new Error('方案版本已变化，请刷新后重试。');
        }
        if (card.planPayload.status === 'APPROVED') return null;
        if (card.planPayload.status !== 'PENDING') throw new Error('此方案已取消或已被修订，不能执行。');
        message = this.updateMessage(approvalMessageId, { planPayload: plan });
      } else {
        const fields = {
          type: (plan.status === 'PENDING' ? 'PLAN_APPROVAL_CARD' : 'SUPERVISOR_PLAN') as MessageType,
          content: plan.planMarkdown, skillUsed: plan.skillName, planPayload: plan,
        };
        if (existingMessageId) {
          const existing = this.getMessageById(existingMessageId);
          if (existing?.sessionId !== sessionId || existing.senderId !== supervisorId || existing.planPayload) {
            throw new Error('规划占位消息与当前会话不匹配');
          }
          message = this.updateMessage(existingMessageId, fields);
        } else {
          message = this.addMessage({ sessionId, senderId: supervisorId, senderName: input.supervisorName, attachments: [], ...fields });
        }
      }
      if (!message) throw new Error('保存方案失败');
      if (plan.status === 'APPROVED') {
        if (!plan.runId || this.getManagedRun(plan.runId)) throw new Error('方案运行标识缺失或已占用');
        this.saveManagedRun(plan.runId, {
          sessionId, phase: 'PREPARING', threadIds: [], schemaVersion: 1,
          supervisorId, allowAutoPublish: true, workspaceKey: session.workspacePath,
          ...approvalWorkspace(session.workspacePath),
          planId: plan.planId, revisionCount: plan.revisionCount, originMessageId: plan.originMessageId,
          goal: plan.originalGoal ?? plan.planMarkdown, attachmentIds: plan.attachmentIds ?? [],
          disablePrerequisites: plan.disablePrerequisites, tasks: plan.proposedTasks,
          // Capture planner attempts atomically with approval, not on a later dispatch or continuation.
          calls:plan.planningInfo?.stage===1 ? (plan.planningInfo.attempts ?? []).flatMap(a=>a.usage?[a.usage]:[]) : [],
          dispatchDecisions:plan.dispatchDecisions,
          lockedAgentIds: input.lockedAgentIds, policy: this.getModelRoutingPolicy(),
        });
      }
      return message;
    });
  }

  getManagedRun(runId: string): ManagedRunSnapshot | null {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(`orchestration_run:${runId}`);
    return row ? safeParseJson<ManagedRunSnapshot | null>(row.value_json, null) : null;
  }

  listManagedRuns(sessionId?: string): ManagedRunSnapshot[] {
    const rows = this.db.prepare("SELECT key, value_json FROM app_settings WHERE key GLOB 'orchestration_run:*' ORDER BY updated_at DESC, key").all();
    const result: ManagedRunSnapshot[] = [];
    for (const row of rows) {
      const run = safeParseJson<ManagedRunSnapshot | null>(row.value_json, null);
      const runId = asString(row.key).slice('orchestration_run:'.length);
      if (!run || !runId || (run.runId && run.runId !== runId) || !Array.isArray(run.threadIds) ||
          !run.sessionId || (sessionId !== undefined && run.sessionId !== sessionId)) continue;
      result.push({ ...run, runId });
    }
    return result;
  }

  saveManagedRun(runId: string, state: ManagedRunSnapshot): void {
    this.atomicRun(() => {
      const previous = this.getManagedRun(runId);
      if (previous && previous.sessionId !== state.sessionId) throw new Error('运行与会话不匹配');
      // 快照部分更新时，未提供的字段不应抹掉已记录的回执、审批或取消意图。
      const patch = Object.fromEntries(Object.entries(state).filter(([, value]) => value !== undefined));
      const snapshot = {
        ...previous, ...patch, runId, sessionId:state.sessionId, phase:state.phase, workspace:state.workspace,
        threadIds:state.threadIds, goal:state.goal, revision: (previous?.revision ?? 0) + 1,
        schemaVersion: previous ? previous.schemaVersion : 1,
        originalSha: previous?.originalSha ?? state.originalSha,
        repository: previous?.repository ?? state.repository,
        originalBranch: previous?.originalBranch ?? state.originalBranch,
        workspaceKey: previous?.workspaceKey ?? state.workspaceKey,
        supervisorId: previous?.supervisorId ?? state.supervisorId,
        allowAutoPublish: previous?.allowAutoPublish ?? state.allowAutoPublish,
        cancelled: previous?.cancelled || state.cancelled,
      };
      this.db.prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(`orchestration_run:${runId}`, JSON.stringify(snapshot), Date.now());
      if (this.getSessionById(snapshot.sessionId) && (previous?.phase !== snapshot.phase ||
          previous?.candidateSha !== snapshot.candidateSha || previous?.review?.sha !== snapshot.review?.sha ||
          previous?.cancelled !== snapshot.cancelled || previous?.settled !== snapshot.settled)) {
        const receipt = projectDelivery(snapshot);
        this.db.prepare(`INSERT INTO delivery_events
          (run_id, revision, session_id, phase, candidate, reason, checked_json, recorded_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, snapshot.revision, snapshot.sessionId, snapshot.phase,
            receipt.candidate ?? null, receipt.reason, JSON.stringify(receipt.verified), Date.now());
      }
    });
  }

  private inspectRecoveryClaim(sessionId: string, runId: string, request: RecoveryRequest) {
    const run = this.getManagedRun(runId);
    if (!run || run.sessionId !== sessionId || (run.runId && run.runId !== runId) || !this.getSessionById(sessionId)) {
      throw new Error('运行不存在或与会话不匹配');
    }
    const { action, revision, expectedSha, idempotencyKey, taskId, agentId } = request;
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) throw new Error('确认操作缺少幂等键');
    if (!['prepare', 'resume', 'publish', 'end', 'reassign', 'dismiss'].includes(action)) throw new Error('未知恢复操作');
    // 明确列出协议字段，避免顺序不同误判重复请求，或记录客户端额外传入的文本。
    const key = `recovery_claim:${JSON.stringify([runId, idempotencyKey])}`;
    const payload = JSON.stringify({ sessionId, action, revision, expectedSha, taskId, agentId });
    const existing = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key);
    if (existing && existing.value_json !== payload) throw new Error('幂等键已用于不同的确认请求');
    return { run, key, payload, duplicate: !!existing };
  }

  isRecoveryDuplicate(sessionId: string, runId: string, request: RecoveryRequest): boolean {
    return this.inspectRecoveryClaim(sessionId, runId, request).duplicate;
  }

  claimRecovery(sessionId: string, runId: string, request: RecoveryRequest): 'claimed' | 'duplicate' {
    return this.atomicRun(() => {
      const { run, key, payload, duplicate } = this.inspectRecoveryClaim(sessionId, runId, request);
      if (duplicate) return 'duplicate';
      if (request.revision !== (run.revision ?? 0)) throw new Error('恢复版本已变化，请刷新后重试');
      if (request.expectedSha !== (run.candidateSha ?? run.originalSha ?? '')) throw new Error('预期提交已变化，请刷新后重试');
      if (request.action !== 'end' && request.action !== 'dismiss' &&
          (run.cancelled || run.schemaVersion !== 1 || !run.originalSha || !run.repository || !run.originalBranch ||
            !run.workspaceKey || !run.supervisorId || !run.planId || !run.tasks?.length || !run.policy)) {
        throw new Error('运行已取消或缺少审批依据，无法继续');
      }
      if (request.action === 'reassign' && (typeof request.agentId !== 'string' || !request.agentId.trim() ||
          !run.tasks?.some(task => task.id === request.taskId))) {
        throw new Error('改派需要有效的任务与成员');
      }
      this.db.prepare('INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(key, payload, Date.now());
      this.saveManagedRun(runId, run);
      return 'claimed';
    });
  }

  recoverManagedRuns(): void {
    this.atomicRun(() => {
      for (const run of this.listManagedRuns()) {
        if (!run.runId || !['PREPARING', 'RUNNING', 'REVIEWING', 'PUBLISHING'].includes(run.phase)) continue;
        const session = this.getSessionById(run.sessionId);
        if (!session) continue;
        for (const id of run.threadIds) {
          if (typeof id !== 'string') continue;
          const thread = this.getThreadById(id);
          if (thread?.sessionId === run.sessionId && thread.status !== 'FAILED' && thread.status !== 'DONE') {
            this.updateThread(id, { status: 'FAILED', latestLine: run.cancelled ? '已取消，保留现场' : '执行中断，需核对候选，未自动重跑' });
          }
        }
        const note = [
          run.cancelled ? '本轮执行已取消，已保留现场。' : '本轮执行因重启而中断，未自动重跑。',
          run.candidateBranch && `候选分支：${run.candidateBranch}。`,
          run.candidatePath && `候选工作树：${run.candidatePath}。`,
          run.phase === 'PUBLISHING' && '重启前有合入操作，请先核对实际 Git 提交。',
        ].filter(Boolean).join('');
        this.saveManagedRun(run.runId, { ...run, phase: 'INTERRUPTED', interruptedPhase: run.phase, summary: note });
        if (session.planStatus === 'EXECUTING') this.updateSession(run.sessionId, { planStatus: 'IDLE' });
        this.addMessage({ sessionId: run.sessionId, senderId: 'system', senderName: '恢复检查', type: 'SYSTEM_EVENT', content: note, attachments: [] });
      }
    });
  }

  private mapThreadRow(row: DbRow): ThreadNode {
    const targetFiles = safeParseJson<string[]>(row.target_files_json, []);
    const attachments = safeParseJson<Attachment[]>(row.attachments_json, []);
    const receipt = safeParseJson<ExecutionReceipt | undefined>(row.receipt_json, undefined);
    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      agentId: asString(row.agent_id),
      agentName: asString(row.agent_name),
      title: asString(row.title),
      status: asString(row.status, 'PENDING') as ThreadStatus,
      progress: asNumber(row.progress, 0),
      executionSpec: asString(row.execution_spec),
      targetFiles,
      attachments,
      latestLine: asString(row.latest_line),
      logSnapshot: asString(row.log_snapshot),
      receipt,
      attempt: asNumber(row.attempt, 1),
      maxAttempts: asNumber(row.max_attempts, 3),
      reworkReason: asOptionalString(row.rework_reason),
      worktreePath: asOptionalString(row.worktree_path),
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
    };
  }

  listThreadsBySession(sessionId: string): ThreadNode[] {
    const stmt = this.db.prepare(
      'SELECT * FROM thread_nodes WHERE session_id = ? ORDER BY created_at ASC'
    );
    const rows = stmt.all(sessionId) as DbRow[];
    const recentThreshold = Math.max(0, rows.length - 8);
    return rows.map((row, index) => {
      const mapped = this.mapThreadRow(row);
      if (
        index < recentThreshold &&
        (mapped.status === 'DONE' || mapped.status === 'FAILED') &&
        mapped.logSnapshot.length > MAX_OLD_THREAD_LOG_SNAPSHOT_CHARS
      ) {
        return {
          ...mapped,
          logSnapshot: mapped.logSnapshot.slice(-MAX_OLD_THREAD_LOG_SNAPSHOT_CHARS),
        };
      }
      return mapped;
    });
  }

  getThreadById(threadId: string): ThreadNode | null {
    const stmt = this.db.prepare('SELECT * FROM thread_nodes WHERE id = ?');
    const row = stmt.get(threadId) as DbRow | undefined;
    return row ? this.mapThreadRow(row) : null;
  }

  createThread(
    input: Omit<ThreadNode, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): ThreadNode {
    const now = Date.now();
    const id = input.id ?? `thr_${randomUUID().slice(0, 8)}`;
    const boundedLogSnapshot = trimLogTail(input.logSnapshot);
    const stmt = this.db.prepare(`
      INSERT INTO thread_nodes (
        id, session_id, agent_id, agent_name, title, status, progress,
        execution_spec, target_files_json, attachments_json, latest_line,
        log_snapshot, receipt_json, attempt, max_attempts, rework_reason,
        worktree_path, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      input.sessionId,
      input.agentId,
      input.agentName,
      input.title,
      input.status,
      input.progress,
      input.executionSpec,
      JSON.stringify(input.targetFiles ?? []),
      JSON.stringify(input.attachments ?? []),
      input.latestLine ?? '',
      boundedLogSnapshot,
      input.receipt ? JSON.stringify(input.receipt) : null,
      input.attempt ?? 1,
      input.maxAttempts ?? 3,
      input.reworkReason ?? null,
      input.worktreePath ?? null,
      now,
      now
    );
    return {
      ...input,
      logSnapshot: boundedLogSnapshot,
      id,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateThread(
    threadId: string,
    patch: Partial<
      Pick<
        ThreadNode,
        | 'agentId'
        | 'agentName'
        | 'status'
        | 'progress'
        | 'executionSpec'
        | 'targetFiles'
        | 'latestLine'
        | 'logSnapshot'
        | 'receipt'
        | 'attempt'
        | 'reworkReason'
        | 'worktreePath'
      >
    >
  ): ThreadNode | null {
    const existing = this.getThreadById(threadId);
    if (!existing) return null;

    const next: ThreadNode = {
      ...existing,
      agentId: patch.agentId ?? existing.agentId,
      agentName: patch.agentName ?? existing.agentName,
      status: patch.status ?? existing.status,
      progress: patch.progress !== undefined ? Math.max(0, Math.min(100, Math.round(patch.progress))) : existing.progress,
      executionSpec: patch.executionSpec ?? existing.executionSpec,
      targetFiles: patch.targetFiles ?? existing.targetFiles,
      latestLine: patch.latestLine ?? existing.latestLine,
      logSnapshot: trimLogTail(patch.logSnapshot ?? existing.logSnapshot),
      receipt: patch.receipt !== undefined ? patch.receipt : existing.receipt,
      attempt: patch.attempt ?? existing.attempt,
      reworkReason: patch.reworkReason !== undefined ? patch.reworkReason : existing.reworkReason,
      worktreePath: patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath,
      updatedAt: Date.now(),
    };

    const stmt = this.db.prepare(`
      UPDATE thread_nodes
      SET agent_id = ?, agent_name = ?, status = ?, progress = ?, execution_spec = ?,
          target_files_json = ?, latest_line = ?, log_snapshot = ?, receipt_json = ?,
          attempt = ?, rework_reason = ?, worktree_path = ?, updated_at = ?
      WHERE id = ?
    `);
    stmt.run(
      next.agentId,
      next.agentName,
      next.status,
      next.progress,
      next.executionSpec,
      JSON.stringify(next.targetFiles),
      next.latestLine,
      next.logSnapshot,
      next.receipt ? JSON.stringify(next.receipt) : null,
      next.attempt,
      next.reworkReason ?? null,
      next.worktreePath ?? null,
      next.updatedAt,
      threadId
    );
    return next;
  }

  // ============================================================================
  // Attachments
  // ============================================================================

  private mapAttachmentRow(row: DbRow): Attachment {
    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      filename: asString(row.filename),
      originalName: asString(row.original_name),
      mimeType: asString(row.mime_type),
      size: asNumber(row.size, 0),
      kind: asString(row.kind, 'document') as AttachmentKind,
      localPath: asString(row.local_path),
      url: asString(row.url),
      previewText: asOptionalString(row.preview_text),
      createdAt: asNumber(row.created_at),
    };
  }

  saveAttachment(attachment: Attachment): Attachment {
    const stmt = this.db.prepare(`
      INSERT INTO attachments (
        id, session_id, filename, original_name, mime_type,
        size, kind, local_path, url, preview_text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      attachment.id,
      attachment.sessionId,
      attachment.filename,
      attachment.originalName,
      attachment.mimeType,
      attachment.size,
      attachment.kind,
      attachment.localPath,
      attachment.url,
      attachment.previewText ?? null,
      attachment.createdAt
    );
    return attachment;
  }

  getAttachmentsByIds(ids: string[]): Attachment[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const stmt = this.db.prepare(`SELECT * FROM attachments WHERE id IN (${placeholders})`);
    const rows = stmt.all(...ids) as DbRow[];
    return rows.map((row) => this.mapAttachmentRow(row));
  }

  // ============================================================================
  // Project Memories
  // ============================================================================

  private mapMemoryRow(row: DbRow): ProjectMemory {
    return {
      id: asString(row.id),
      workspacePath: asString(row.workspace_path),
      ruleSummary: asString(row.rule_summary),
      category: normalizeMemoryCategory(row.category),
      pinned: asNumber(row.pinned, 0) !== 0,
      updatedAt: asNumber(row.updated_at),
    };
  }

  getMemoryById(memoryId: string): ProjectMemory | null {
    const stmt = this.db.prepare('SELECT * FROM project_memories WHERE id = ?');
    const row = stmt.get(memoryId) as DbRow | undefined;
    return row ? this.mapMemoryRow(row) : null;
  }

  listMemoriesByWorkspace(workspacePath: string): ProjectMemory[] {
    const stmt = this.db.prepare(
      'SELECT * FROM project_memories WHERE workspace_path = ? ORDER BY pinned DESC, updated_at DESC'
    );
    const rows = stmt.all(workspacePath) as DbRow[];
    return rows.map((row) => this.mapMemoryRow(row));
  }

  listAllMemories(): ProjectMemory[] {
    const stmt = this.db.prepare(
      'SELECT * FROM project_memories ORDER BY pinned DESC, updated_at DESC'
    );
    const rows = stmt.all() as DbRow[];
    return rows.map((row) => this.mapMemoryRow(row));
  }

  addMemory(
    workspacePath: string,
    ruleSummary: string,
    options?: { category?: ProjectMemoryCategory; pinned?: boolean }
  ): ProjectMemory {
    const trimmed = ruleSummary.trim();
    const category = normalizeMemoryCategory(options?.category);
    const pinned = Boolean(options?.pinned);
    const now = Date.now();

    // 去重：避免同工作区写入高度雷同的重复记忆
    const incomingKey = normalizeMemoryKey(trimmed);
    if (incomingKey) {
      const recent = this.listMemoriesByWorkspace(workspacePath).slice(0, 12);
      const duplicate = recent.find((m) => normalizeMemoryKey(m.ruleSummary) === incomingKey);
      if (duplicate) {
        return this.upsertMemory({
          id: duplicate.id,
          workspacePath,
          ruleSummary: trimmed,
          category: options?.category ?? duplicate.category,
          pinned: options?.pinned ?? duplicate.pinned,
        });
      }
    }

    const id = `mem_${randomUUID().slice(0, 8)}`;
    const stmt = this.db.prepare(`
      INSERT INTO project_memories (id, workspace_path, rule_summary, category, pinned, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(id, workspacePath, trimmed, category, pinned ? 1 : 0, now);
    return {
      id,
      workspacePath,
      ruleSummary: trimmed,
      category,
      pinned,
      updatedAt: now,
    };
  }

  upsertMemory(req: UpsertMemoryRequest): ProjectMemory {
    const existing = req.id ? this.getMemoryById(req.id) : null;
    if (!existing) {
      return this.addMemory(req.workspacePath, req.ruleSummary, {
        category: req.category,
        pinned: req.pinned,
      });
    }

    const now = Date.now();
    const nextSummary = req.ruleSummary.trim() || existing.ruleSummary;
    const nextCategory = normalizeMemoryCategory(req.category ?? existing.category);
    const nextPinned = req.pinned !== undefined ? Boolean(req.pinned) : Boolean(existing.pinned);
    const stmt = this.db.prepare(`
      UPDATE project_memories
      SET rule_summary = ?, category = ?, pinned = ?, updated_at = ?
      WHERE id = ?
    `);
    stmt.run(nextSummary, nextCategory, nextPinned ? 1 : 0, now, existing.id);
    return {
      id: existing.id,
      workspacePath: existing.workspacePath,
      ruleSummary: nextSummary,
      category: nextCategory,
      pinned: nextPinned,
      updatedAt: now,
    };
  }

  deleteMemory(memoryId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM project_memories WHERE id = ?');
    const res = stmt.run(memoryId);
    return Number(res.changes) > 0;
  }

  // ============================================================================
  // Providers
  // ============================================================================

  private mapProviderRow(row: DbRow, maskKey: boolean): ProviderConfig {
    const rawKey = asString(row.api_key);
    const masked = maskApiKey(rawKey);
    return {
      id: asString(row.id),
      name: asString(row.name),
      type: asString(row.type, 'openai-compatible') as ProviderType,
      baseUrl: asString(row.base_url),
      apiKey: maskKey ? masked : rawKey,
      maskedApiKey: masked,
      models: safeParseJson<string[]>(row.models_json, []),
      selectedModel: asOptionalString(row.selected_model),
      isVerified: asNumber(row.is_verified, 0) !== 0,
      updatedAt: asNumber(row.updated_at),
    };
  }

  listProviders(maskKey = true): ProviderConfig[] {
    const stmt = this.db.prepare('SELECT * FROM providers ORDER BY updated_at DESC');
    const rows = stmt.all() as DbRow[];
    return rows.map((row) => this.mapProviderRow(row, maskKey));
  }

  getProviderRawById(providerId: string): ProviderConfig | null {
    const stmt = this.db.prepare('SELECT * FROM providers WHERE id = ?');
    const row = stmt.get(providerId) as DbRow | undefined;
    return row ? this.mapProviderRow(row, false) : null;
  }

  upsertProvider(input: UpsertProviderRequest & { isVerified?: boolean }): ProviderConfig {
    const now = Date.now();
    const existing = input.id ? this.getProviderRawById(input.id) : null;
    const id = existing ? existing.id : input.id ?? `prov_${randomUUID().slice(0, 8)}`;

    // 编辑时如果传入空字符串或包含 **** 的脱敏占位符，则保留原有 API Key
    const incomingKey = input.apiKey.trim();
    const shouldKeepExistingKey =
      existing !== null && (incomingKey.length === 0 || incomingKey.includes('****'));
    const finalApiKey = shouldKeepExistingKey ? existing.apiKey : incomingKey;

    const models = input.models && input.models.length > 0
      ? input.models
      : existing?.models ?? [];
    const selectedModel = input.selectedModel ?? existing?.selectedModel ?? models[0];
    const isVerified = input.isVerified ?? existing?.isVerified ?? false;

    if (existing) {
      const stmt = this.db.prepare(`
        UPDATE providers
        SET name = ?, type = ?, base_url = ?, api_key = ?,
            models_json = ?, selected_model = ?, is_verified = ?, updated_at = ?
        WHERE id = ?
      `);
      stmt.run(
        input.name.trim(),
        input.type,
        input.baseUrl.trim(),
        finalApiKey,
        JSON.stringify(models),
        selectedModel ?? null,
        isVerified ? 1 : 0,
        now,
        id
      );
    } else {
      const stmt = this.db.prepare(`
        INSERT INTO providers (
          id, name, type, base_url, api_key, models_json, selected_model, is_verified, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        id,
        input.name.trim(),
        input.type,
        input.baseUrl.trim(),
        finalApiKey,
        JSON.stringify(models),
        selectedModel ?? null,
        isVerified ? 1 : 0,
        now
      );
    }

    const saved = this.getProviderRawById(id);
    if (!saved) {
      throw new Error('Failed to load saved provider');
    }
    return {
      ...saved,
      apiKey: saved.maskedApiKey ?? maskApiKey(saved.apiKey),
    };
  }

  deleteProvider(providerId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM providers WHERE id = ?');
    const res = stmt.run(providerId);
    return Number(res.changes) > 0;
  }

  // ============================================================================
  // Custom Agents
  // ============================================================================

  private mapCustomAgentRow(row: DbRow): CustomAgentConfig {
    return {
      id: asString(row.id),
      name: asString(row.name),
      displayName: asString(row.display_name),
      providerId: asString(row.provider_id),
      modelId: asString(row.model_id),
      systemPrompt: asOptionalString(row.system_prompt),
      roleTag: asOptionalString(row.role_tag),
      createdAt: asNumber(row.created_at),
    };
  }

  listCustomAgents(): CustomAgentConfig[] {
    const stmt = this.db.prepare('SELECT * FROM custom_agents ORDER BY created_at ASC');
    const rows = stmt.all() as DbRow[];
    return rows.map((row) => this.mapCustomAgentRow(row));
  }

  getCustomAgentById(agentId: string): CustomAgentConfig | null {
    const stmt = this.db.prepare('SELECT * FROM custom_agents WHERE id = ?');
    const row = stmt.get(agentId) as DbRow | undefined;
    return row ? this.mapCustomAgentRow(row) : null;
  }

  upsertCustomAgent(input: CreateCustomAgentRequest): CustomAgentConfig {
    const existing = input.id ? this.getCustomAgentById(input.id) : null;
    const id = existing ? existing.id : input.id ?? `api_${randomUUID().slice(0, 8)}`;
    const now = existing ? existing.createdAt : Date.now();

    if (existing) {
      const stmt = this.db.prepare(`
        UPDATE custom_agents
        SET name = ?, display_name = ?, provider_id = ?, model_id = ?,
            system_prompt = ?, role_tag = ?
        WHERE id = ?
      `);
      stmt.run(
        input.name.trim(),
        input.displayName.trim(),
        input.providerId,
        input.modelId,
        input.systemPrompt?.trim() ?? null,
        input.roleTag?.trim() ?? null,
        id
      );
    } else {
      const stmt = this.db.prepare(`
        INSERT INTO custom_agents (
          id, name, display_name, provider_id, model_id, system_prompt, role_tag, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        id,
        input.name.trim(),
        input.displayName.trim(),
        input.providerId,
        input.modelId,
        input.systemPrompt?.trim() ?? null,
        input.roleTag?.trim() ?? null,
        now
      );
    }

    const saved = this.getCustomAgentById(id);
    if (!saved) {
      throw new Error('Failed to load saved custom agent');
    }
    return saved;
  }

  deleteCustomAgent(agentId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM custom_agents WHERE id = ?');
    const res = stmt.run(agentId);
    return Number(res.changes) > 0;
  }

  // ============================================================================
  // App Settings & Model Routing Policy
  // ============================================================================

  private static readonly MODEL_ROUTING_POLICY_KEY = 'model_routing_policy';

  getModelRoutingPolicy(): ModelRoutingPolicy {
    try {
      const stmt = this.db.prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?');
      const row = stmt.get(KernelRepository.MODEL_ROUTING_POLICY_KEY) as DbRow | undefined;
      if (!row) {
        return { ...DEFAULT_MODEL_ROUTING_POLICY };
      }
      const parsed = safeParseJson<Partial<ModelRoutingPolicy>>(row.value_json, {});
      return {
        ...DEFAULT_MODEL_ROUTING_POLICY,
        ...parsed,
        planningTimeoutSeconds: normalizePlanningTimeouts(parsed.planningTimeoutSeconds),
        exhaustedThresholdPercent:
          typeof parsed.exhaustedThresholdPercent === 'number' &&
          Number.isFinite(parsed.exhaustedThresholdPercent)
            ? Math.max(0, Math.min(90, parsed.exhaustedThresholdPercent))
            : DEFAULT_MODEL_ROUTING_POLICY.exhaustedThresholdPercent,
        maxTokensPerModel:
          typeof parsed.maxTokensPerModel === 'number' &&
          Number.isFinite(parsed.maxTokensPerModel)
            ? Math.max(0, Math.round(parsed.maxTokensPerModel))
            : DEFAULT_MODEL_ROUTING_POLICY.maxTokensPerModel,
        workerCliOnly:
          typeof parsed.workerCliOnly === 'boolean'
            ? parsed.workerCliOnly
            : DEFAULT_MODEL_ROUTING_POLICY.workerCliOnly,
        workerTimeoutSeconds:
          typeof parsed.workerTimeoutSeconds === 'number' &&
          Number.isFinite(parsed.workerTimeoutSeconds)
            ? parsed.workerTimeoutSeconds <= 0
              ? 0
              : Math.max(30, Math.min(7200, Math.round(parsed.workerTimeoutSeconds)))
            : DEFAULT_MODEL_ROUTING_POLICY.workerTimeoutSeconds,
        workerConcurrency:
          typeof parsed.workerConcurrency === 'number' &&
          Number.isFinite(parsed.workerConcurrency)
            ? Math.max(1, Math.min(6, Math.round(parsed.workerConcurrency)))
            : DEFAULT_MODEL_ROUTING_POLICY.workerConcurrency,
        approvedVerificationChecksByWorkspace:
          parsed.approvedVerificationChecksByWorkspace &&
          typeof parsed.approvedVerificationChecksByWorkspace === 'object' &&
          !Array.isArray(parsed.approvedVerificationChecksByWorkspace)
            ? Object.fromEntries(
                Object.entries(parsed.approvedVerificationChecksByWorkspace).flatMap(
                  ([workspacePath, checks]) => {
                    if (!workspacePath.trim() || !Array.isArray(checks)) return [];
                    const validChecks = Array.from(
                      new Set(checks.filter((check): check is 'test' | 'typecheck' | 'build' =>
                        check === 'test' || check === 'typecheck' || check === 'build'
                      )),
                    );
                    return validChecks.length > 0 ? [[workspacePath, validChecks]] : [];
                  },
                ),
              )
            : DEFAULT_MODEL_ROUTING_POLICY.approvedVerificationChecksByWorkspace,
        supervisorSystemPrompt:
          typeof parsed.supervisorSystemPrompt === 'string' &&
          parsed.supervisorSystemPrompt.trim()
            ? parsed.supervisorSystemPrompt
            : DEFAULT_MODEL_ROUTING_POLICY.supervisorSystemPrompt,
        workerDispatchPreface:
          typeof parsed.workerDispatchPreface === 'string' &&
          parsed.workerDispatchPreface.trim()
            ? parsed.workerDispatchPreface
            : DEFAULT_MODEL_ROUTING_POLICY.workerDispatchPreface,
        updatedAt: asNumber(row.updated_at, parsed.updatedAt ?? 0),
      };
    } catch {
      return { ...DEFAULT_MODEL_ROUTING_POLICY };
    }
  }

  saveModelRoutingPolicy(patch: UpdateModelRoutingPolicyRequest): ModelRoutingPolicy {
    const current = this.getModelRoutingPolicy();
    const now = Date.now();
    const next: ModelRoutingPolicy = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.supervisorUseBestThinking !== undefined
        ? { supervisorUseBestThinking: Boolean(patch.supervisorUseBestThinking) }
        : {}),
      ...(patch.preferFreeForWorkers !== undefined
        ? { preferFreeForWorkers: Boolean(patch.preferFreeForWorkers) }
        : {}),
      ...(patch.fallbackToCheapForWorkers !== undefined
        ? { fallbackToCheapForWorkers: Boolean(patch.fallbackToCheapForWorkers) }
        : {}),
      ...(patch.exhaustedThresholdPercent !== undefined &&
      Number.isFinite(patch.exhaustedThresholdPercent)
        ? {
            exhaustedThresholdPercent: Math.max(
              0,
              Math.min(90, Math.round(patch.exhaustedThresholdPercent))
            ),
          }
        : {}),
      ...(patch.maxTokensPerModel !== undefined && Number.isFinite(patch.maxTokensPerModel)
        ? {
            maxTokensPerModel: Math.max(0, Math.round(patch.maxTokensPerModel)),
          }
        : {}),
      ...(patch.workerCliOnly !== undefined
        ? { workerCliOnly: Boolean(patch.workerCliOnly) }
        : {}),
      planningTimeoutSeconds: normalizePlanningTimeouts(patch.planningTimeoutSeconds ?? current.planningTimeoutSeconds),
      ...(patch.workerTimeoutSeconds !== undefined && Number.isFinite(patch.workerTimeoutSeconds)
        ? {
            workerTimeoutSeconds:
              patch.workerTimeoutSeconds <= 0
                ? 0
                : Math.max(30, Math.min(7200, Math.round(patch.workerTimeoutSeconds))),
          }
        : {}),
      ...(patch.workerConcurrency !== undefined && Number.isFinite(patch.workerConcurrency)
        ? {
            workerConcurrency: Math.max(1, Math.min(6, Math.round(patch.workerConcurrency))),
          }
        : {}),
      ...(patch.cliReviewByWorkspace !== undefined ? {
        cliReviewByWorkspace: Object.fromEntries(Object.entries(patch.cliReviewByWorkspace ?? {})
          .filter(([workspace, enabled]) => isAbsolute(workspace) && enabled === true)),
      } : {}),
      ...(patch.approvedVerificationChecksByWorkspace !== undefined
        ? {
            approvedVerificationChecksByWorkspace: Object.fromEntries(
              Object.entries(patch.approvedVerificationChecksByWorkspace).flatMap(
                ([workspacePath, checks]) => {
                  if (!workspacePath.trim() || !Array.isArray(checks)) return [];
                  const validChecks = Array.from(
                    new Set(checks.filter((check) =>
                      check === 'test' || check === 'typecheck' || check === 'build'
                    )),
                  );
                  return validChecks.length > 0 ? [[workspacePath, validChecks]] : [];
                },
              ),
            ),
          }
        : {}),
      ...(patch.supervisorPreferredModel !== undefined
        ? { supervisorPreferredModel: patch.supervisorPreferredModel.trim() || undefined }
        : {}),
      ...(patch.supervisorSystemPrompt !== undefined
        ? {
            supervisorSystemPrompt:
              patch.supervisorSystemPrompt.trim().slice(0, 4000) ||
              DEFAULT_MODEL_ROUTING_POLICY.supervisorSystemPrompt,
          }
        : {}),
      ...(patch.workerDispatchPreface !== undefined
        ? {
            workerDispatchPreface:
              patch.workerDispatchPreface.trim().slice(0, 4000) ||
              DEFAULT_MODEL_ROUTING_POLICY.workerDispatchPreface,
          }
        : {}),
      ...(patch.manualFallback !== undefined ? { manualFallback: patch.manualFallback } : {}),
      updatedAt: now,
    };

    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
    `);
    stmt.run(KernelRepository.MODEL_ROUTING_POLICY_KEY, JSON.stringify(next), now);
    return next;
  }

  private static readonly CLI_MODEL_OVERRIDES_KEY = 'cli_model_overrides';

  getCliModelOverrides(): Record<string, string> {
    try {
      const stmt = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?');
      const row = stmt.get(KernelRepository.CLI_MODEL_OVERRIDES_KEY) as DbRow | undefined;
      if (!row) return {};
      const parsed = safeParseJson<Record<string, unknown>>(row.value_json, {});
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) {
          clean[k] = v.trim();
        }
      }
      return clean;
    } catch {
      return {};
    }
  }

  setCliModelOverride(agentId: string, modelId: string | null): Record<string, string> {
    const current = this.getCliModelOverrides();
    const id = agentId.trim();
    if (!id) return current;

    if (modelId && modelId.trim()) {
      current[id] = modelId.trim();
    } else {
      delete current[id];
    }

    const now = Date.now();
    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
    `
      )
      .run(KernelRepository.CLI_MODEL_OVERRIDES_KEY, JSON.stringify(current), now);
    return current;
  }

  // ============================================================================
  // Dispatch Transcripts (持久化主控派单对话记录 + 历史 thread_nodes 回填)
  // ============================================================================

  private mapDispatchTranscriptRow(row: DbRow): DispatchTranscriptItem {
    const rawStage = asOptionalString(row.route_stage);
    const routeStage: RouteStage | undefined =
      rawStage === 'supervisor-flagship' ||
      rawStage === 'worker-free' ||
      rawStage === 'worker-cheap' ||
      rawStage === 'worker-fallback' ||
      rawStage === 'worker-default'
        ? rawStage
        : undefined;

    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      threadId: asString(row.thread_id),
      timestamp: asNumber(row.timestamp),
      supervisorId: asString(row.supervisor_id),
      supervisorName: asString(row.supervisor_name),
      workerAgentId: asString(row.worker_agent_id),
      workerAgentName: asString(row.worker_agent_name),
      modelId: asString(row.model_id),
      ...(routeStage ? { routeStage } : {}),
      taskTitle: asString(row.task_title),
      dispatchedPrompt: asString(row.dispatched_prompt),
      ...(asOptionalString(row.system_prompt) ? { systemPrompt: asString(row.system_prompt) } : {}),
      prerequisiteSkills: safeParseJson<string[]>(row.prerequisite_skills_json, []),
      isDirectMention: asNumber(row.is_direct_mention) === 1,
    };
  }

  private resolveSupervisorDisplayName(supervisorId: string): string {
    switch (supervisorId) {
      case 'claude':
        return 'Claude Code';
      case 'codex':
        return 'Codex CLI';
      case 'gemini':
        return 'Gemini CLI';
      case 'opencode':
        return 'OpenCode';
      case 'antigravity':
      case 'agy':
        return 'Antigravity CLI';
      case 'grok':
        return 'Grok CLI';
      case 'cursor':
        return 'Cursor CLI';
      case 'codebuddy':
      case 'workbuddy':
        return 'CodeBuddy / WorkBuddy';
      case 'qwen':
        return 'Qwen Code';
      case 'kimi':
        return 'Kimi Code CLI';
      case 'copilot':
        return 'GitHub Copilot CLI';
      default:
        return supervisorId || 'Claude Code';
    }
  }

  addDispatchTranscript(item: DispatchTranscriptItem): DispatchTranscriptItem {
    const trimmedPrompt =
      item.dispatchedPrompt.length > MAX_TRANSCRIPT_PROMPT_CHARS
        ? `${item.dispatchedPrompt.slice(0, MAX_TRANSCRIPT_PROMPT_CHARS)}\n...(truncated)`
        : item.dispatchedPrompt;
    const trimmedSystem =
      item.systemPrompt && item.systemPrompt.length > MAX_TRANSCRIPT_SYSTEM_CHARS
        ? `${item.systemPrompt.slice(0, MAX_TRANSCRIPT_SYSTEM_CHARS)}\n...(truncated)`
        : item.systemPrompt;

    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO dispatch_transcripts (
        id, session_id, thread_id, timestamp,
        supervisor_id, supervisor_name,
        worker_agent_id, worker_agent_name,
        model_id, route_stage, task_title,
        dispatched_prompt, system_prompt,
        prerequisite_skills_json, is_direct_mention
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        item.id,
        item.sessionId,
        item.threadId,
        item.timestamp,
        item.supervisorId,
        item.supervisorName,
        item.workerAgentId,
        item.workerAgentName,
        item.modelId,
        item.routeStage ?? null,
        item.taskTitle,
        trimmedPrompt,
        trimmedSystem ?? null,
        JSON.stringify(item.prerequisiteSkills ?? []),
        item.isDirectMention ? 1 : 0
      );

    // 保留最近 50 条持久化派单记录，避免无限膨胀
    this.db
      .prepare(
        `
      DELETE FROM dispatch_transcripts
      WHERE id NOT IN (
        SELECT id FROM dispatch_transcripts ORDER BY timestamp DESC LIMIT ${MAX_DISPATCH_TRANSCRIPTS}
      )
    `
      )
      .run();

    return {
      ...item,
      dispatchedPrompt: trimmedPrompt,
      ...(trimmedSystem ? { systemPrompt: trimmedSystem } : {}),
      prerequisiteSkills: [...(item.prerequisiteSkills ?? [])],
    };
  }

  listDispatchTranscripts(limit = 30, sessionId?: string): DispatchTranscriptItem[] {
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
    const trimmedSessionId = sessionId?.trim() || undefined;

    const persistedRows = trimmedSessionId
      ? (this.db
          .prepare(
            `
          SELECT * FROM dispatch_transcripts
          WHERE session_id = ?
          ORDER BY timestamp DESC
          LIMIT ?
        `
          )
          .all(trimmedSessionId, safeLimit) as DbRow[])
      : (this.db
          .prepare(
            `
          SELECT * FROM dispatch_transcripts
          ORDER BY timestamp DESC
          LIMIT ?
        `
          )
          .all(safeLimit) as DbRow[]);

    const persisted = persistedRows.map((row) => this.mapDispatchTranscriptRow(row));
    if (persisted.length >= safeLimit) {
      return persisted;
    }

    const seenThreadIds = new Set(persisted.map((item) => item.threadId));
    const legacyRows = trimmedSessionId
      ? (this.db
          .prepare(
            `
          SELECT
            t.id, t.session_id, t.agent_id, t.agent_name, t.title,
            t.execution_spec, t.receipt_json, t.log_snapshot, t.created_at,
            s.supervisor_agent_id
          FROM thread_nodes t
          LEFT JOIN sessions s ON s.id = t.session_id
          WHERE t.session_id = ?
          ORDER BY t.created_at DESC
          LIMIT ?
        `
          )
          .all(trimmedSessionId, safeLimit) as DbRow[])
      : (this.db
          .prepare(
            `
          SELECT
            t.id, t.session_id, t.agent_id, t.agent_name, t.title,
            t.execution_spec, t.receipt_json, t.log_snapshot, t.created_at,
            s.supervisor_agent_id
          FROM thread_nodes t
          LEFT JOIN sessions s ON s.id = t.session_id
          ORDER BY t.created_at DESC
          LIMIT ?
        `
          )
          .all(safeLimit) as DbRow[]);

    const backfilled: DispatchTranscriptItem[] = [];
    for (const row of legacyRows) {
      const threadId = asString(row.id);
      if (!threadId || seenThreadIds.has(threadId)) continue;

      const supervisorId = asString(row.supervisor_agent_id) || 'claude';
      const receipt = safeParseJson<{ testOutput?: string } | null>(row.receipt_json, null);
      const sourceText = `${receipt?.testOutput ?? ''}\n${asString(row.log_snapshot)}`;
      const modelMatch = sourceText.match(/模型:\s*([^\s·\r\n]+)/);
      const modelId = modelMatch?.[1]?.trim() || '历史派单记录';
      const dispatchedPrompt = asString(row.execution_spec).trim() || asString(row.title);

      backfilled.push({
        id: `legacy_${threadId}`,
        sessionId: asString(row.session_id),
        threadId,
        timestamp: asNumber(row.created_at),
        supervisorId,
        supervisorName: this.resolveSupervisorDisplayName(supervisorId),
        workerAgentId: asString(row.agent_id),
        workerAgentName: asString(row.agent_name),
        modelId,
        taskTitle: asString(row.title),
        dispatchedPrompt,
        prerequisiteSkills: [],
        isDirectMention: false,
      });
    }

    return [...persisted, ...backfilled]
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, safeLimit);
  }

  clearDispatchTranscripts(sessionId?: string): number {
    const trimmedSessionId = sessionId?.trim() || undefined;
    const res = trimmedSessionId
      ? this.db.prepare('DELETE FROM dispatch_transcripts WHERE session_id = ?').run(trimmedSessionId)
      : this.db.prepare('DELETE FROM dispatch_transcripts').run();
    return Number(res.changes);
  }

  // ============================================================================
  // 3D 工作室 DIY 建模与灯光模式持久化
  // ============================================================================

  private static readonly OFFICE3D_DIY_CONFIG_KEY = 'office3d_diy_config';

  private sanitizeOffice3DDiyItems(raw: unknown): Office3DDiyItem[] {
    if (!Array.isArray(raw)) return [];
    const validShapes = new Set<Office3DDiyShape>([
      'box',
      'cylinder',
      'sphere',
      'cone',
      'torus',
      'pyramid',
      'server_rack',
      'big_screen',
      'cat_bed',
      'trophy',
      'floor_lamp',
      'glb',
    ]);
    const validMaterials = new Set<Office3DDiyMaterial>(['matte', 'metal', 'glass', 'neon']);
    const validAnimations = new Set<Office3DDiyAnimation>(['none', 'spin', 'float']);
    const clampNum = (v: unknown, min: number, max: number, fallback: number): number => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };

    const clean: Office3DDiyItem[] = [];
    for (const entry of raw.slice(0, 60)) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const shape = validShapes.has(obj.shape as Office3DDiyShape)
        ? (obj.shape as Office3DDiyShape)
        : 'box';
      const material = validMaterials.has(obj.material as Office3DDiyMaterial)
        ? (obj.material as Office3DDiyMaterial)
        : 'matte';
      const animation = validAnimations.has(obj.animation as Office3DDiyAnimation)
        ? (obj.animation as Office3DDiyAnimation)
        : 'none';
      const id =
        typeof obj.id === 'string' && obj.id.trim()
          ? obj.id.trim().slice(0, 48)
          : `diy_${randomUUID().slice(0, 8)}`;
      const name =
        typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim().slice(0, 48)
          : shape;
      const color =
        typeof obj.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(obj.color.trim())
          ? obj.color.trim()
          : '#38bdf8';

      clean.push({
        id,
        name,
        shape,
        x: clampNum(obj.x, 0.2, 15.8, 8),
        y: clampNum(obj.y, 0, 4, 0),
        z: clampNum(obj.z, 0.2, 11.8, 6),
        sx: clampNum(obj.sx, 0.2, 5, 1),
        sy: clampNum(obj.sy, 0.2, 5, 1),
        sz: clampNum(obj.sz, 0.2, 5, 1),
        rotationY: clampNum(obj.rotationY, -360, 360, 0),
        color,
        material,
        animation,
        ...(typeof obj.glbUrl === 'string' && obj.glbUrl.trim()
          ? { glbUrl: obj.glbUrl.trim().slice(0, 500) }
          : {}),
        visible: obj.visible !== false,
      });
    }
    return clean;
  }

  getOffice3DDiyConfig(): Office3DDiyConfig {
    try {
      const stmt = this.db.prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?');
      const row = stmt.get(KernelRepository.OFFICE3D_DIY_CONFIG_KEY) as DbRow | undefined;
      if (!row) {
        return { ...DEFAULT_OFFICE3D_DIY_CONFIG, items: [] };
      }
      const parsed = safeParseJson<Partial<Office3DDiyConfig>>(row.value_json, {});
      const lightingMode: Office3DLightingMode =
        parsed.lightingMode === 'on' || parsed.lightingMode === 'off' ? parsed.lightingMode : 'auto';
      const avatarGlbUrl =
        typeof parsed.avatarGlbUrl === 'string' && parsed.avatarGlbUrl.trim()
          ? parsed.avatarGlbUrl.trim().slice(0, 500)
          : undefined;
      return {
        lightingMode,
        items: this.sanitizeOffice3DDiyItems(parsed.items),
        ...(avatarGlbUrl ? { avatarGlbUrl } : {}),
        updatedAt: asNumber(row.updated_at),
      };
    } catch {
      return { ...DEFAULT_OFFICE3D_DIY_CONFIG, items: [] };
    }
  }

  saveOffice3DDiyConfig(input: Partial<Office3DDiyConfig>): Office3DDiyConfig {
    const current = this.getOffice3DDiyConfig();
    const lightingMode: Office3DLightingMode =
      input.lightingMode === 'auto' || input.lightingMode === 'on' || input.lightingMode === 'off'
        ? input.lightingMode
        : current.lightingMode;
    const items =
      input.items !== undefined ? this.sanitizeOffice3DDiyItems(input.items) : current.items;
    const avatarGlbUrl =
      input.avatarGlbUrl !== undefined
        ? typeof input.avatarGlbUrl === 'string' && input.avatarGlbUrl.trim()
          ? input.avatarGlbUrl.trim().slice(0, 500)
          : undefined
        : current.avatarGlbUrl;
    const now = Date.now();
    const next: Office3DDiyConfig = {
      lightingMode,
      items,
      ...(avatarGlbUrl ? { avatarGlbUrl } : {}),
      updatedAt: now,
    };

    this.db
      .prepare(
        `
      INSERT OR REPLACE INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
    `
      )
      .run(KernelRepository.OFFICE3D_DIY_CONFIG_KEY, JSON.stringify(next), now);

    return next;
  }

  // ============================================================================
  // Repo Code Index (AST 骨架索引、符号搜索与引用边查询)
  // ============================================================================

  getSchemaVersion(): number {
    return getDatabaseSchemaVersion(this.db);
  }

  private mapRepoFileRow(row: DbRow): RepoFileRecord {
    return {
      id: asString(row.id),
      workspacePath: asString(row.workspace_path),
      relPath: asString(row.rel_path),
      language: asString(row.language),
      sizeBytes: asNumber(row.size_bytes),
      lineCount: asNumber(row.line_count),
      mtimeMs: asNumber(row.mtime_ms),
      contentHash: asString(row.content_hash),
      importsCount: asNumber(row.imports_count),
      exportsCount: asNumber(row.exports_count),
      summary: asString(row.summary),
      indexedAt: asNumber(row.indexed_at),
    };
  }

  private mapRepoSymbolRow(row: DbRow): RepoSymbolRecord {
    return {
      id: asString(row.id),
      workspacePath: asString(row.workspace_path),
      relPath: asString(row.rel_path),
      name: asString(row.name),
      qualifiedName: asString(row.qualified_name),
      kind: asString(row.kind),
      signature: asString(row.signature),
      startLine: asNumber(row.start_line),
      endLine: asNumber(row.end_line),
      exported: asNumber(row.exported, 0) !== 0,
      docSummary: asString(row.doc_summary),
    };
  }

  private mapRepoEdgeRow(row: DbRow): RepoEdgeRecord {
    return {
      id: asString(row.id),
      workspacePath: asString(row.workspace_path),
      sourceRelPath: asString(row.source_rel_path),
      targetSpecifier: asString(row.target_specifier),
      resolvedRelPath: asOptionalString(row.resolved_rel_path) ?? null,
      importedNames: safeParseJson<string[]>(row.imported_names_json, []),
      kind: asString(row.kind, 'import'),
    };
  }

  listRepoFiles(workspacePath: string): RepoFileRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM repo_files WHERE workspace_path = ? ORDER BY rel_path ASC')
      .all(workspacePath) as DbRow[];
    return rows.map((row) => this.mapRepoFileRow(row));
  }

  replaceRepoFileIndex(
    file: RepoFileRecord,
    symbols: RepoSymbolRecord[],
    edges: RepoEdgeRecord[]
  ): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // 删除旧文件记录会经由外键 ON DELETE CASCADE 自动清理 repo_symbols、repo_edges 及 repo_symbols_fts
      this.db
        .prepare('DELETE FROM repo_files WHERE workspace_path = ? AND rel_path = ?')
        .run(file.workspacePath, file.relPath);

      this.db
        .prepare(
          `
          INSERT INTO repo_files (
            id, workspace_path, rel_path, language, size_bytes, line_count,
            mtime_ms, content_hash, imports_count, exports_count, summary, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .run(
          file.id,
          file.workspacePath,
          file.relPath,
          file.language,
          file.sizeBytes,
          file.lineCount,
          file.mtimeMs,
          file.contentHash,
          file.importsCount,
          file.exportsCount,
          file.summary,
          file.indexedAt
        );

      const insertSymbol = this.db.prepare(`
        INSERT INTO repo_symbols (
          id, workspace_path, rel_path, name, qualified_name, kind,
          signature, start_line, end_line, exported, doc_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const sym of symbols) {
        insertSymbol.run(
          sym.id,
          sym.workspacePath,
          sym.relPath,
          sym.name,
          sym.qualifiedName,
          sym.kind,
          sym.signature,
          sym.startLine,
          sym.endLine,
          sym.exported ? 1 : 0,
          sym.docSummary
        );
      }

      const insertEdge = this.db.prepare(`
        INSERT INTO repo_edges (
          id, workspace_path, source_rel_path, target_specifier,
          resolved_rel_path, imported_names_json, kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const edge of edges) {
        insertEdge.run(
          edge.id,
          edge.workspacePath,
          edge.sourceRelPath,
          edge.targetSpecifier,
          edge.resolvedRelPath,
          JSON.stringify(edge.importedNames ?? []),
          edge.kind
        );
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  touchRepoFileMtime(
    workspacePath: string,
    relPath: string,
    mtimeMs: number,
    indexedAt: number
  ): void {
    this.db
      .prepare(
        `
        UPDATE repo_files
        SET mtime_ms = ?, indexed_at = ?
        WHERE workspace_path = ? AND rel_path = ?
      `
      )
      .run(mtimeMs, indexedAt, workspacePath, relPath);
  }

  deleteStaleRepoFiles(workspacePath: string, keepRelPaths: Set<string>): number {
    const existing = this.db
      .prepare('SELECT rel_path FROM repo_files WHERE workspace_path = ?')
      .all(workspacePath) as DbRow[];
    const stalePaths = existing
      .map((row) => asString(row.rel_path))
      .filter((relPath) => relPath && !keepRelPaths.has(relPath));
    if (stalePaths.length === 0) return 0;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const delStmt = this.db.prepare(
        'DELETE FROM repo_files WHERE workspace_path = ? AND rel_path = ?'
      );
      for (const relPath of stalePaths) {
        delStmt.run(workspacePath, relPath);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
    return stalePaths.length;
  }

  listRepoEdgesByWorkspace(workspacePath: string): RepoEdgeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM repo_edges WHERE workspace_path = ?')
      .all(workspacePath) as DbRow[];
    return rows.map((row) => this.mapRepoEdgeRow(row));
  }

  updateRepoEdgesResolvedPaths(
    workspacePath: string,
    updates: Array<{ id: string; resolvedRelPath: string | null }>
  ): void {
    if (updates.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const stmt = this.db.prepare(
        'UPDATE repo_edges SET resolved_rel_path = ? WHERE workspace_path = ? AND id = ?'
      );
      for (const u of updates) {
        stmt.run(u.resolvedRelPath, workspacePath, u.id);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  getRepoFileInDegrees(workspacePath: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `
        SELECT resolved_rel_path AS rel_path, COUNT(DISTINCT source_rel_path) AS in_degree
        FROM repo_edges
        WHERE workspace_path = ? AND resolved_rel_path IS NOT NULL
        GROUP BY resolved_rel_path
      `
      )
      .all(workspacePath) as DbRow[];
    const map = new Map<string, number>();
    for (const row of rows) {
      const rel = asString(row.rel_path);
      if (rel) {
        map.set(rel, asNumber(row.in_degree, 0));
      }
    }
    return map;
  }

  listRepoSymbolsByFiles(workspacePath: string, relPaths: string[]): RepoSymbolRecord[] {
    if (relPaths.length === 0) return [];
    const results: RepoSymbolRecord[] = [];
    const chunkSize = 200;
    for (let i = 0; i < relPaths.length; i += chunkSize) {
      const chunk = relPaths.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `
          SELECT * FROM repo_symbols
          WHERE workspace_path = ? AND rel_path IN (${placeholders})
          ORDER BY rel_path ASC, start_line ASC
        `
        )
        .all(workspacePath, ...chunk) as DbRow[];
      for (const row of rows) {
        results.push(this.mapRepoSymbolRow(row));
      }
    }
    return results;
  }

  searchRepoSymbols(
    workspacePath: string,
    opts: { query: string; kind?: string; filePrefix?: string; limit?: number }
  ): RepoSymbolRecord[] {
    const rawQuery = (opts.query || '').trim();
    if (!rawQuery) return [];
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
    const lowerQuery = rawQuery.toLowerCase();
    const tokens = Array.from(
      new Set(
        lowerQuery
          .split(/[\s./:()<>[\],;]+/)
          .map((t) => t.trim())
          .filter(Boolean)
      )
    );
    if (tokens.length === 0) tokens.push(lowerQuery);

    const candidateMap = new Map<string, RepoSymbolRecord>();
    const addCandidate = (sym: RepoSymbolRecord) => {
      if (opts.kind && sym.kind.toLowerCase() !== opts.kind.toLowerCase()) return;
      if (opts.filePrefix && !sym.relPath.startsWith(opts.filePrefix)) return;
      candidateMap.set(sym.id, sym);
    };

    // 1. 长度 >= 3 时优先使用 FTS5 trigram 倒排索引
    const ftsTokens = tokens.filter((t) => t.length >= 3).slice(0, 6);
    if (ftsTokens.length > 0) {
      try {
        const ftsExpr = ftsTokens
          .map((t) => `"${t.replace(/"/g, '""')}"`)
          .join(' OR ');
        const ftsRows = this.db
          .prepare(
            `
            SELECT s.*
            FROM repo_symbols_fts f
            JOIN repo_symbols s ON s.id = f.symbol_id
            WHERE f.repo_symbols_fts MATCH ? AND s.workspace_path = ?
            LIMIT 200
          `
          )
          .all(ftsExpr, workspacePath) as DbRow[];
        for (const row of ftsRows) {
          addCandidate(this.mapRepoSymbolRow(row));
        }
      } catch {
        // FTS5 不可用或特殊语法失败时回退到 SQL LIKE
      }
    }

    // 2. SQL LIKE 兜底（覆盖 1~2 字符短查询及精确字段匹配）
    const primaryLike = `%${lowerQuery}%`;
    const whereParts: string[] = [
      'workspace_path = ?',
      '(lower(name) LIKE ? OR lower(qualified_name) LIKE ? OR lower(signature) LIKE ? OR lower(rel_path) LIKE ?)',
    ];
    const bindParams: Array<string | number> = [
      workspacePath,
      primaryLike,
      primaryLike,
      primaryLike,
      primaryLike,
    ];
    if (opts.kind) {
      whereParts.push('lower(kind) = ?');
      bindParams.push(opts.kind.toLowerCase());
    }
    if (opts.filePrefix) {
      whereParts.push('rel_path LIKE ?');
      bindParams.push(`${opts.filePrefix}%`);
    }
    const likeRows = this.db
      .prepare(
        `
        SELECT * FROM repo_symbols
        WHERE ${whereParts.join(' AND ')}
        LIMIT 200
      `
      )
      .all(...bindParams) as DbRow[];
    for (const row of likeRows) {
      addCandidate(this.mapRepoSymbolRow(row));
    }

    if (candidateMap.size === 0) return [];
    const inDegrees = this.getRepoFileInDegrees(workspacePath);

    const scored = Array.from(candidateMap.values()).map((sym) => {
      const nameLower = sym.name.toLowerCase();
      const qualLower = sym.qualifiedName.toLowerCase();
      const sigLower = sym.signature.toLowerCase();
      const pathLower = sym.relPath.toLowerCase();
      let score = 0;

      if (nameLower === lowerQuery) score += 100;
      else if (qualLower === lowerQuery) score += 90;
      else if (nameLower.startsWith(lowerQuery)) score += 65;
      else if (qualLower.endsWith(`.${lowerQuery}`)) score += 60;
      else if (nameLower.includes(lowerQuery)) score += 45;
      else if (qualLower.includes(lowerQuery)) score += 35;
      else if (sigLower.includes(lowerQuery)) score += 20;
      else if (pathLower.includes(lowerQuery)) score += 10;

      for (const tok of tokens) {
        if (nameLower.includes(tok)) score += 8;
        if (qualLower.includes(tok)) score += 5;
        if (pathLower.includes(tok)) score += 3;
      }

      if (sym.exported) score += 12;
      score += Math.min(15, (inDegrees.get(sym.relPath) ?? 0) * 2);
      return { sym, score };
    });

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.sym.relPath.localeCompare(b.sym.relPath) ||
        a.sym.startLine - b.sym.startLine
    );
    return scored.slice(0, limit).map((item) => item.sym);
  }

  findRepoSymbolInFile(
    workspacePath: string,
    relPath: string,
    symbolName: string
  ): RepoSymbolRecord | null {
    const target = symbolName.trim();
    if (!target) return null;

    const exactQualified = this.db
      .prepare(
        `
        SELECT * FROM repo_symbols
        WHERE workspace_path = ? AND rel_path = ? AND qualified_name = ?
        ORDER BY start_line ASC
        LIMIT 1
      `
      )
      .get(workspacePath, relPath, target) as DbRow | undefined;
    if (exactQualified) return this.mapRepoSymbolRow(exactQualified);

    const exactName = this.db
      .prepare(
        `
        SELECT * FROM repo_symbols
        WHERE workspace_path = ? AND rel_path = ? AND lower(name) = ?
        ORDER BY exported DESC, start_line ASC
        LIMIT 1
      `
      )
      .get(workspacePath, relPath, target.toLowerCase()) as DbRow | undefined;
    if (exactName) return this.mapRepoSymbolRow(exactName);

    const suffixMatch = this.db
      .prepare(
        `
        SELECT * FROM repo_symbols
        WHERE workspace_path = ? AND rel_path = ? AND lower(qualified_name) LIKE ?
        ORDER BY exported DESC, start_line ASC
        LIMIT 1
      `
      )
      .get(workspacePath, relPath, `%.${target.toLowerCase()}`) as DbRow | undefined;
    return suffixMatch ? this.mapRepoSymbolRow(suffixMatch) : null;
  }

  findRepoEdgesForReferences(
    workspacePath: string,
    targetFiles: string[],
    symbolName: string
  ): RepoEdgeRecord[] {
    const cleanSymbol = symbolName.trim();
    const edgeMap = new Map<string, RepoEdgeRecord>();

    if (targetFiles.length > 0) {
      const chunkSize = 100;
      for (let i = 0; i < targetFiles.length; i += chunkSize) {
        const chunk = targetFiles.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.db
          .prepare(
            `
            SELECT * FROM repo_edges
            WHERE workspace_path = ? AND resolved_rel_path IN (${placeholders})
          `
          )
          .all(workspacePath, ...chunk) as DbRow[];
        for (const row of rows) {
          const edge = this.mapRepoEdgeRow(row);
          edgeMap.set(edge.id, edge);
        }
      }
    }

    if (cleanSymbol) {
      const rows = this.db
        .prepare(
          `
          SELECT * FROM repo_edges
          WHERE workspace_path = ? AND imported_names_json LIKE ?
          LIMIT 200
        `
        )
        .all(workspacePath, `%${cleanSymbol}%`) as DbRow[];
      for (const row of rows) {
        const edge = this.mapRepoEdgeRow(row);
        if (
          edge.importedNames.includes(cleanSymbol) ||
          edge.importedNames.includes('*')
        ) {
          edgeMap.set(edge.id, edge);
        }
      }
    }

    return Array.from(edgeMap.values());
  }

  getRepoIndexStats(workspacePath: string): RepoIndexStats {
    const fileRow = this.db
      .prepare(
        `
        SELECT COUNT(*) AS file_count, MAX(indexed_at) AS last_indexed_at
        FROM repo_files
        WHERE workspace_path = ?
      `
      )
      .get(workspacePath) as DbRow | undefined;

    const symRow = this.db
      .prepare('SELECT COUNT(*) AS symbol_count FROM repo_symbols WHERE workspace_path = ?')
      .get(workspacePath) as DbRow | undefined;

    const edgeRow = this.db
      .prepare('SELECT COUNT(*) AS edge_count FROM repo_edges WHERE workspace_path = ?')
      .get(workspacePath) as DbRow | undefined;

    const lastRaw = fileRow?.last_indexed_at;
    return {
      workspacePath,
      fileCount: asNumber(fileRow?.file_count, 0),
      symbolCount: asNumber(symRow?.symbol_count, 0),
      edgeCount: asNumber(edgeRow?.edge_count, 0),
      lastIndexedAt:
        typeof lastRaw === 'number' || typeof lastRaw === 'bigint' ? Number(lastRaw) : null,
    };
  }

  private queryRepoEdgesByColumn(
    workspacePath: string,
    column: 'source_rel_path' | 'resolved_rel_path',
    relPaths: string[]
  ): RepoEdgeRecord[] {
    if (relPaths.length === 0) return [];
    const results: RepoEdgeRecord[] = [];
    const chunkSize = 150;
    for (let i = 0; i < relPaths.length; i += chunkSize) {
      const chunk = relPaths.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `
          SELECT * FROM repo_edges
          WHERE workspace_path = ? AND ${column} IN (${placeholders})
        `
        )
        .all(workspacePath, ...chunk) as DbRow[];
      for (const row of rows) {
        results.push(this.mapRepoEdgeRow(row));
      }
    }
    return results;
  }

  listRepoEdgesFromFiles(workspacePath: string, sourceRelPaths: string[]): RepoEdgeRecord[] {
    return this.queryRepoEdgesByColumn(workspacePath, 'source_rel_path', sourceRelPaths);
  }

  listRepoEdgesToFiles(workspacePath: string, targetRelPaths: string[]): RepoEdgeRecord[] {
    return this.queryRepoEdgesByColumn(workspacePath, 'resolved_rel_path', targetRelPaths);
  }

  // ============================================================================
  // Project Blueprints & Context Packs (v3)
  // ============================================================================

  private mapProjectBlueprintRow(row: DbRow): ProjectBlueprintRecord {
    return {
      workspacePath: asString(row.workspace_path),
      techStack: safeParseJson<string[]>(row.tech_stack_json, []),
      packageManager: asString(row.package_manager),
      scripts: safeParseJson<Record<string, string>>(row.scripts_json, {}),
      moduleMap: safeParseJson<ProjectBlueprintModuleInfo[]>(row.module_map_json, []),
      conventions: safeParseJson<string[]>(row.conventions_json, []),
      blueprintMarkdown: asString(row.blueprint_markdown),
      sourceFingerprint: asString(row.source_fingerprint),
      updatedAt: asNumber(row.updated_at),
    };
  }

  getProjectBlueprint(workspacePath: string): ProjectBlueprintRecord | null {
    const row = this.db
      .prepare('SELECT * FROM project_blueprints WHERE workspace_path = ?')
      .get(workspacePath) as DbRow | undefined;
    return row ? this.mapProjectBlueprintRow(row) : null;
  }

  upsertProjectBlueprint(record: ProjectBlueprintRecord): ProjectBlueprintRecord {
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO project_blueprints (
          workspace_path, tech_stack_json, package_manager, scripts_json,
          module_map_json, conventions_json, blueprint_markdown,
          source_fingerprint, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        record.workspacePath,
        JSON.stringify(record.techStack ?? []),
        record.packageManager ?? '',
        JSON.stringify(record.scripts ?? {}),
        JSON.stringify(record.moduleMap ?? []),
        JSON.stringify(record.conventions ?? []),
        record.blueprintMarkdown,
        record.sourceFingerprint ?? '',
        record.updatedAt
      );
    return record;
  }

  private mapContextPackRow(row: DbRow): ContextPackRecord {
    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      threadId: asOptionalString(row.thread_id) ?? null,
      workspacePath: asString(row.workspace_path),
      taskTitle: asString(row.task_title),
      targetFiles: safeParseJson<string[]>(row.target_files_json, []),
      forbiddenFiles: safeParseJson<string[]>(row.forbidden_files_json, []),
      dependencyFiles: safeParseJson<string[]>(row.dependency_files_json, []),
      packText: asString(row.pack_text),
      estimatedTokens: asNumber(row.estimated_tokens, 0),
      createdAt: asNumber(row.created_at),
    };
  }

  saveContextPack(pack: ContextPackRecord): ContextPackRecord {
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO context_packs (
          id, session_id, thread_id, workspace_path, task_title,
          target_files_json, forbidden_files_json, dependency_files_json,
          pack_text, estimated_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        pack.id,
        pack.sessionId,
        pack.threadId,
        pack.workspacePath,
        pack.taskTitle,
        JSON.stringify(pack.targetFiles ?? []),
        JSON.stringify(pack.forbiddenFiles ?? []),
        JSON.stringify(pack.dependencyFiles ?? []),
        pack.packText,
        pack.estimatedTokens,
        pack.createdAt
      );
    return pack;
  }

  getLatestContextPackForThread(threadId: string): ContextPackRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM context_packs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get(threadId) as DbRow | undefined;
    return row ? this.mapContextPackRow(row) : null;
  }

  listContextPacksBySession(sessionId: string, limit = 20): ContextPackRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        'SELECT * FROM context_packs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?'
      )
      .all(sessionId, safeLimit) as DbRow[];
    return rows.map((row) => this.mapContextPackRow(row));
  }

  // ============================================================================
  // Task Token Efficiency Telemetry (v4)
  // ============================================================================

  private mapTokenTelemetryRow(row: DbRow): TaskTokenTelemetryRecord {
    const rawPhase = asString(row.phase, 'worker');
    const phase: TokenTelemetryPhase =
      rawPhase === 'planning' || rawPhase === 'rework' ? rawPhase : 'worker';
    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      threadId: asOptionalString(row.thread_id) ?? null,
      agentId: asString(row.agent_id),
      agentName: asString(row.agent_name),
      modelId: asString(row.model_id),
      phase,
      attempt: asNumber(row.attempt, 1),
      promptTokens: asNumber(row.prompt_tokens, 0),
      completionTokens: asNumber(row.completion_tokens, 0),
      cachedPromptTokens: asNumber(row.cached_prompt_tokens, 0),
      staticPrefixTokens: asNumber(row.static_prefix_tokens, 0),
      contextPackTokens: asNumber(row.context_pack_tokens, 0),
      reworkWasteTokens: asNumber(row.rework_waste_tokens, 0),
      savedDiagChars: asNumber(row.saved_diag_chars, 0),
      prefixHash: asString(row.prefix_hash),
      createdAt: asNumber(row.created_at),
    };
  }

  recordTaskTokenTelemetry(item: TaskTokenTelemetryRecord): void {
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO task_token_telemetry (
          id, session_id, thread_id, agent_id, agent_name, model_id,
          phase, attempt, prompt_tokens, completion_tokens,
          cached_prompt_tokens, static_prefix_tokens, context_pack_tokens,
          rework_waste_tokens, saved_diag_chars, prefix_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        item.id,
        item.sessionId,
        item.threadId,
        item.agentId,
        item.agentName,
        item.modelId,
        item.phase,
        item.attempt,
        Math.max(0, Math.round(item.promptTokens)),
        Math.max(0, Math.round(item.completionTokens)),
        Math.max(0, Math.round(item.cachedPromptTokens)),
        Math.max(0, Math.round(item.staticPrefixTokens)),
        Math.max(0, Math.round(item.contextPackTokens)),
        Math.max(0, Math.round(item.reworkWasteTokens)),
        Math.max(0, Math.round(item.savedDiagChars)),
        item.prefixHash ?? '',
        item.createdAt
      );

    // 保留最近 500 条遥测记录，避免无限膨胀
    this.db
      .prepare(
        `
        DELETE FROM task_token_telemetry
        WHERE id NOT IN (
          SELECT id FROM task_token_telemetry ORDER BY created_at DESC LIMIT 500
        )
      `
      )
      .run();
  }

  getTokenEfficiencySummary(sessionId?: string): TokenEfficiencySummary {
    const trimmedSessionId = sessionId?.trim() || undefined;
    const rows = trimmedSessionId
      ? (this.db
          .prepare(
            'SELECT * FROM task_token_telemetry WHERE session_id = ? ORDER BY created_at DESC LIMIT 500'
          )
          .all(trimmedSessionId) as DbRow[])
      : (this.db
          .prepare('SELECT * FROM task_token_telemetry ORDER BY created_at DESC LIMIT 500')
          .all() as DbRow[]);

    const records = rows.map((r) => this.mapTokenTelemetryRow(r));
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedPromptTokens = 0;
    let staticPrefixTokens = 0;
    let reworkWasteTokens = 0;
    let totalSavedDiagChars = 0;
    let contextPackTokenSum = 0;
    let contextPackCalls = 0;

    const phaseMap = new Map<TokenTelemetryPhase, TokenEfficiencyPhaseBreakdown>([
      ['planning', { phase: 'planning', calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }],
      ['worker', { phase: 'worker', calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }],
      ['rework', { phase: 'rework', calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }],
    ]);

    const seenPrefixCounts = new Map<string, number>();
    for (const r of records) {
      promptTokens += r.promptTokens;
      completionTokens += r.completionTokens;
      cachedPromptTokens += r.cachedPromptTokens;
      staticPrefixTokens += r.staticPrefixTokens;
      reworkWasteTokens += r.reworkWasteTokens;
      totalSavedDiagChars += r.savedDiagChars;
      if (r.contextPackTokens > 0) {
        contextPackTokenSum += r.contextPackTokens;
        contextPackCalls += 1;
      }
      if (r.prefixHash) {
        seenPrefixCounts.set(r.prefixHash, (seenPrefixCounts.get(r.prefixHash) ?? 0) + 1);
      }

      const bucket = phaseMap.get(r.phase)!;
      bucket.calls += 1;
      bucket.promptTokens += r.promptTokens;
      bucket.completionTokens += r.completionTokens;
      bucket.totalTokens += r.promptTokens + r.completionTokens;
    }

    let prefixRepeatHits = 0;
    for (const count of seenPrefixCounts.values()) {
      if (count > 1) prefixRepeatHits += count - 1;
    }

    const totalTokens = promptTokens + completionTokens;
    const cacheablePrefixRatio =
      promptTokens > 0
        ? Math.min(1, Number((staticPrefixTokens / promptTokens).toFixed(4)))
        : 0;
    const reworkWasteRatio =
      totalTokens > 0
        ? Math.min(1, Number((reworkWasteTokens / totalTokens).toFixed(4)))
        : 0;

    return {
      ...(trimmedSessionId ? { sessionId: trimmedSessionId } : {}),
      totalCalls: records.length,
      totalTokens,
      promptTokens,
      completionTokens,
      cachedPromptTokens,
      staticPrefixTokens,
      cacheablePrefixRatio,
      prefixRepeatHits,
      planningTokens: phaseMap.get('planning')!.totalTokens,
      workerTokens: phaseMap.get('worker')!.totalTokens,
      reworkWasteTokens,
      reworkWasteRatio,
      avgContextPackTokens:
        contextPackCalls > 0 ? Math.round(contextPackTokenSum / contextPackCalls) : 0,
      totalSavedDiagChars,
      byPhase: Array.from(phaseMap.values()),
      recent: records.slice(0, 15),
    };
  }
}
