import { type ProjectBlueprintModuleInfo, type ProjectBlueprintRecord, type ContextPackRecord, type TokenTelemetryPhase, type TaskTokenTelemetryRecord, type TokenEfficiencyPhaseBreakdown, type TokenEfficiencySummary, type DbRow, asString, asOptionalString, asNumber, safeParseJson } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'db' |
  'mapContextPackRow' |
  'mapProjectBlueprintRow' |
  'mapTokenTelemetryRow'
>;

// ============================================================================
// Project Blueprints & Context Packs (v3)
// ============================================================================

export function mapProjectBlueprintRow(this: Port, row: DbRow): ProjectBlueprintRecord {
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

export function getProjectBlueprint(this: Port, workspacePath: string): ProjectBlueprintRecord | null {
  const row = this.db
    .prepare('SELECT * FROM project_blueprints WHERE workspace_path = ?')
    .get(workspacePath) as DbRow | undefined;
  return row ? this.mapProjectBlueprintRow(row) : null;
}

export function upsertProjectBlueprint(this: Port, record: ProjectBlueprintRecord): ProjectBlueprintRecord {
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

export function mapContextPackRow(this: Port, row: DbRow): ContextPackRecord {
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

export function saveContextPack(this: Port, pack: ContextPackRecord): ContextPackRecord {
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

export function getLatestContextPackForThread(this: Port, threadId: string): ContextPackRecord | null {
  const row = this.db
    .prepare(
      'SELECT * FROM context_packs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1'
    )
    .get(threadId) as DbRow | undefined;
  return row ? this.mapContextPackRow(row) : null;
}

export function listContextPacksBySession(this: Port, sessionId: string, limit: number): ContextPackRecord[] {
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

export function mapTokenTelemetryRow(this: Port, row: DbRow): TaskTokenTelemetryRecord {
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

export function recordTaskTokenTelemetry(this: Port, item: TaskTokenTelemetryRecord): void {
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

export function getTokenEfficiencySummary(this: Port, sessionId?: string): TokenEfficiencySummary {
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
