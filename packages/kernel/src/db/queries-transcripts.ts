import { type DispatchTranscriptItem, type RouteStage } from '@agent-office/shared';
import { type DbRow, MAX_DISPATCH_TRANSCRIPTS, MAX_TRANSCRIPT_PROMPT_CHARS, MAX_TRANSCRIPT_SYSTEM_CHARS, asString, asOptionalString, asNumber, safeParseJson } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'db' |
  'mapDispatchTranscriptRow' |
  'resolveSupervisorDisplayName'
>;

// ============================================================================
// Dispatch Transcripts (持久化主控派单对话记录 + 历史 thread_nodes 回填)
// ============================================================================

export function mapDispatchTranscriptRow(this: Port, row: DbRow): DispatchTranscriptItem {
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

export function resolveSupervisorDisplayName(this: Port, supervisorId: string): string {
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

export function addDispatchTranscript(this: Port, item: DispatchTranscriptItem): DispatchTranscriptItem {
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

export function listDispatchTranscripts(this: Port, limit: number, sessionId?: string): DispatchTranscriptItem[] {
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

export function clearDispatchTranscripts(this: Port, sessionId?: string): number {
  const trimmedSessionId = sessionId?.trim() || undefined;
  const res = trimmedSessionId
    ? this.db.prepare('DELETE FROM dispatch_transcripts WHERE session_id = ?').run(trimmedSessionId)
    : this.db.prepare('DELETE FROM dispatch_transcripts').run();
  return Number(res.changes);
}
