import { createHash, randomUUID } from 'node:crypto';
import {
  type Attachment,
  type ChatMessage,
  type CreateSessionRequest,
  type MessageType,
  type PlanPayload,
  type PlanStatus,
  type SessionDetail,
  type TimelineSnapshot,
  TIMELINE_SIZE,
  type SessionSummary,
  type UpdateSessionRequest,
} from '@agent-office/shared';
import { type DbRow, asString, asOptionalString, asNumber, safeParseJson, type ManagedRunSnapshot, approvalWorkspace, type TimelineCursor } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'addMessage' |
  'atomicRun' |
  'createSession' |
  'db' |
  'getManagedRun' |
  'getMessageById' |
  'getModelRoutingPolicy' |
  'getSessionById' |
  'listManagedRuns' |
  'listMemoriesByWorkspace' |
  'listMessagesBySession' |
  'listSessions' |
  'listThreadsBySession' |
  'mapMessageRow' |
  'mapSessionRow' |
  'saveManagedRun' |
  'timeline' |
  'updateMessage'
>;

// ============================================================================
// Sessions
// ============================================================================

export function mapSessionRow(this: Port, row: DbRow): SessionSummary {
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

export function listSessions(this: Port): SessionSummary[] {
  const stmt = this.db.prepare(
    'SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC'
  );
  const rows = stmt.all() as DbRow[];
  return rows.map((row) => this.mapSessionRow(row));
}

export function getSessionById(this: Port, sessionId: string): SessionSummary | null {
  const stmt = this.db.prepare('SELECT * FROM sessions WHERE id = ?');
  const row = stmt.get(sessionId) as DbRow | undefined;
  return row ? this.mapSessionRow(row) : null;
}

export function createSession(this: Port, input: CreateSessionRequest, defaultWorkspacePath: string, defaultSupervisorId: string): SessionSummary {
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

export function updateSession(this: Port,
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

export function deleteSession(this: Port, sessionId: string): boolean {
  const stmt = this.db.prepare('DELETE FROM sessions WHERE id = ?');
  const result = stmt.run(sessionId);
  return Number(result.changes) > 0;
}

export function ensureDefaultSession(this: Port, defaultWorkspacePath: string, defaultSupervisorId: string): SessionSummary {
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
export function timeline(this: Port, sessionId: string, cursor: TimelineCursor): TimelineSnapshot | null {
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

export function originalInstruction(this: Port, sessionId: string, runId: string): string | null {
  const row = this.db.prepare("SELECT * FROM messages WHERE session_id=? AND " +
    "CASE WHEN json_valid(plan_payload_json) THEN json_extract(plan_payload_json,'$.runId')=? ELSE 0 END " +
    'ORDER BY timestamp,rowid LIMIT 1').get(sessionId, runId);
  if (!row) return null;
  const plan = this.mapMessageRow(row).planPayload;
  const original = plan?.originMessageId ? this.getMessageById(plan.originMessageId) : null;
  return original?.sessionId === sessionId && original.type === 'USER_TEXT'
    ? original.content : plan?.originalGoal ?? null;
}

export function getSessionDetail(this: Port, sessionId: string, cursor?: TimelineCursor): SessionDetail | null {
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

export function mapMessageRow(this: Port, row: DbRow): ChatMessage {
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

export function listMessagesBySession(this: Port, sessionId: string): ChatMessage[] {
  const stmt = this.db.prepare(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC'
  );
  const rows = stmt.all(sessionId) as DbRow[];
  return rows.map((row) => this.mapMessageRow(row));
}

export function getMessageById(this: Port, messageId: string): ChatMessage | null {
  const stmt = this.db.prepare('SELECT * FROM messages WHERE id = ?');
  const row = stmt.get(messageId) as DbRow | undefined;
  return row ? this.mapMessageRow(row) : null;
}

export function addMessage(this: Port, input: Omit<ChatMessage, 'id' | 'timestamp'> & { id?: string; timestamp?: number }): ChatMessage {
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

export function updateMessage(this: Port,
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

export function deleteMessage(this: Port, messageId: string): boolean {
  const stmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
  const result = stmt.run(messageId);
  return Number(result.changes) > 0;
}

export function findMessageByPlanId(this: Port, sessionId: string, planId: string): ChatMessage | null {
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
export function searchHistoryMessages(this: Port, params: {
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
export function getMessageWithContext(this: Port,
  messageId: string,
  neighborRadius: number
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
export function persistPlanMessage(this: Port, input: {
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
        team:plan.team, dispatchDecisions:plan.dispatchDecisions,
        lockedAgentIds: input.lockedAgentIds, policy: this.getModelRoutingPolicy(),
      });
    }
    return message;
  });
}
