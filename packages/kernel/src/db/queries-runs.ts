import { randomUUID } from 'node:crypto';
import { projectDelivery } from '../supervisor/delivery.js';
import {
  type Attachment,
  type ExecutionReceipt,
  type RecoveryRequest,
  type ThreadNode,
  type ThreadStatus,
} from '@agent-office/shared';
import { type DbRow, MAX_OLD_THREAD_LOG_SNAPSHOT_CHARS, trimLogTail, asString, asOptionalString, asNumber, safeParseJson, type ManagedRunSnapshot } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'addMessage' |
  'atomicRun' |
  'db' |
  'getManagedRun' |
  'getSessionById' |
  'getThreadById' |
  'inspectRecoveryClaim' |
  'listManagedRuns' |
  'mapThreadRow' |
  'saveManagedRun' |
  'updateSession' |
  'updateThread'
>;

export function getManagedRun(this: Port, runId: string): ManagedRunSnapshot | null {
  const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(`orchestration_run:${runId}`);
  return row ? safeParseJson<ManagedRunSnapshot | null>(row.value_json, null) : null;
}

export function listManagedRuns(this: Port, sessionId?: string): ManagedRunSnapshot[] {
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

export function saveManagedRun(this: Port, runId: string, state: ManagedRunSnapshot): void {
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

export function isRecoveryDuplicate(this: Port, sessionId: string, runId: string, request: RecoveryRequest): boolean {
  return this.inspectRecoveryClaim(sessionId, runId, request).duplicate;
}

export function claimRecovery(this: Port, sessionId: string, runId: string, request: RecoveryRequest): 'claimed' | 'duplicate' {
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

export function recoverManagedRuns(this: Port): void {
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

export function mapThreadRow(this: Port, row: DbRow): ThreadNode {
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

export function listThreadsBySession(this: Port, sessionId: string): ThreadNode[] {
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

export function getThreadById(this: Port, threadId: string): ThreadNode | null {
  const stmt = this.db.prepare('SELECT * FROM thread_nodes WHERE id = ?');
  const row = stmt.get(threadId) as DbRow | undefined;
  return row ? this.mapThreadRow(row) : null;
}

export function createThread(this: Port,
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

export function updateThread(this: Port,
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
