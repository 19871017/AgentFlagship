import { supportsWorkspaceRole, type Cohort, type ProjectInsights, type WorkRole } from '@agent-office/shared';
import type { ManagedRunSnapshot as Snapshot } from '../db/repository.js';
import type { RunAttempt } from './run-evidence.js';
import { projectDelivery, returned } from './delivery.js';

interface Observation {
  mode: 'single' | 'team';
  roles: WorkRole[];
  outcome: ProjectInsights['recent'][number]['outcome'];
  retried: boolean;
  span: number | null;
  end: number | null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a,b) => a-b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid-1] + values[mid]) / 2;
}

function cohort(rows: Observation[]): Cohort {
  const durations = rows.flatMap(r => r.span === null ? [] : [r.span]);
  return {
    runs: rows.length,
    passed: rows.filter(r => r.outcome === 'passed' || r.outcome === 'merged').length,
    merged: rows.filter(r => r.outcome === 'merged').length,
    retried: rows.filter(r => r.retried).length,
    medianMs: median(durations), timed: durations.length,
  };
}

function roleOf(role: unknown): WorkRole {
  return role === 'design' || role === 'implement' || role === 'verify' || role === 'docs' ? role : 'other';
}

// Wall-clock execution window, not the sum of overlapping workers or a billing measure.
function windowOf(attempts: RunAttempt[]) {
  let start = Infinity, end = 0;
  for (const a of attempts) {
    if (!Number.isSafeInteger(a.startedAt) || a.startedAt <= 0 || !Number.isSafeInteger(a.exitedAt) ||
        a.exitedAt! < a.startedAt) return {span:null, end:null};
    start = Math.min(start, a.startedAt);
    end = Math.max(end, a.exitedAt!);
  }
  return {span:end-start, end};
}

function inspectRun(run: Snapshot) {
  const { tasks, attempts } = run;
  if (run.cancelled || !run.settled || !['PUBLISHED','REVIEWED','BLOCKED','NEEDS_REWORK'].includes(run.phase))
    return 'unfinished' as const;
  if (run.schemaVersion !== 1 || !Array.isArray(tasks) || !tasks.length || !Array.isArray(attempts) ||
      !tasks.every(t => t && typeof t.id === 'string' && t.id.trim()) || new Set(tasks.map(t => t.id)).size !== tasks.length)
    return 'incomplete' as const;
  const byTask = new Map(tasks.map(t => [t.id, [] as RunAttempt[]]));
  const ids = new Set<string>();
  const workers = new Set<string>();
  for (const a of attempts) {
    if (!a || typeof a.id !== 'string' || !a.id.trim() || ids.has(a.id) || !byTask.has(a.taskId) ||
        typeof a.agentId !== 'string' || !a.agentId.trim() || !a.threadId || !a.exitedAt || !Number.isInteger(a.exitCode))
      return 'incomplete' as const;
    ids.add(a.id);
    workers.add(a.agentId);
    byTask.get(a.taskId)!.push(a);
  }
  for (const [id, list] of byTask) {
    if (!list.length || list.at(-1)!.threadId !== run.taskThreads?.[id]) return 'incomplete' as const;
    if (list.some(a => a.agentId !== list[0].agentId)) return 'handoff' as const;
  }
  const receipt = projectDelivery(run);
  if ((run.phase === 'PUBLISHED' && receipt.reason !== 'MERGED') ||
      (run.phase === 'REVIEWED' && receipt.reason !== 'AWAITING_MERGE')) return 'incomplete' as const;
  const valid = new Set(returned(run).map(t => t.id));
  const members = tasks.map(t => {
    const list = byTask.get(t.id)!;
    const agent = list[0].agentId;
    const quality = receipt.quality?.tasks.find(item=>item.id===t.id);
    const costs = receipt.usage?.rows.filter(c=>c.role==='worker' && c.task===t.id) ?? [];
    return {quality, costs, member:supportsWorkspaceRole(agent) ? agent : 'other', role:roleOf(t.role),
      retried:list.length > 1, returned:valid.has(t.id), span:windowOf(list).span};
  });
  const observation: Observation = {
    mode:workers.size === 1 ? 'single' : 'team', roles:members.map(m => m.role).sort(),
    outcome:receipt.reason === 'MERGED' ? 'merged' : receipt.reason === 'AWAITING_MERGE' ? 'passed' :
      run.phase === 'NEEDS_REWORK' ? 'rework' : 'blocked',
    retried:members.some(m => m.retried), ...windowOf(attempts),
  };
  return {members, observation};
}

/** Reduce current snapshots only: retries and resume never create additional deliveries. */
export function projectInsights(workspace: string, sessions: {id:string; workspacePath:string}[], runs: Snapshot[]): ProjectInsights {
  const allowed = new Set(sessions.filter(s => workspace && s.workspacePath === workspace).map(s => s.id));
  const latest = new Map<string, Snapshot>();
  for (const r of runs) {
    if (!r.runId || !allowed.has(r.sessionId) || (r.workspaceKey ?? r.workspace) !== workspace) continue;
    const previous = latest.get(r.runId);
    if (!previous || (r.revision ?? 0) > (previous.revision ?? 0)) latest.set(r.runId,r);
  }
  const decisions = {accepted:0, declined:0, changed:0, followed:0, diverged:0, pending:0};
  const excluded = {unfinished:0, incomplete:0, handoff:0};
  const profiles = new Map<string, Omit<ProjectInsights['profiles'][number], 'medianMs'|'timed'> & {times:number[]}>();
  const rows: Observation[] = [];
  const buckets = new Map<string, Observation[]>();
  for (const run of latest.values()) {
    // Decision counts include unstarted runs. Match the latest actual attempt, never the planned assignee.
    const seen = new Set<string>();
    if (Array.isArray(run.dispatchDecisions)) for (const d of run.dispatchDecisions) {
      if (!d?.taskId || seen.has(d.taskId)) continue;
      seen.add(d.taskId);
      if (d.action === 'decline') { decisions.declined++; continue; }
      if (!d.member || (d.action !== 'accept' && d.action !== 'change')) continue;
      if (d.action === 'accept') decisions.accepted++; else decisions.changed++;
      const last = Array.isArray(run.attempts) ? run.attempts.filter(a=>a?.taskId===d.taskId).at(-1) : undefined;
      if (!last?.agentId || last.invalidated || last.threadId !== run.taskThreads?.[d.taskId]) decisions.pending++;
      else if (last.agentId === d.member) decisions.followed++;
      else decisions.diverged++;
    }
    let item;
    try { item = inspectRun(run); } catch { excluded.incomplete++; continue; } // malformed legacy snapshot
    if (typeof item === 'string') { excluded[item]++; continue; }
    const {observation, members} = item;
    rows.push(observation);
    if (!observation.roles.includes('other')) {
      const key = observation.roles.join(',');
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(observation);
    }
    for (const {member,role,retried,returned,span,quality,costs} of members) {
      const key = member + ':' + role;
      const entry: NonNullable<ReturnType<typeof profiles.get>> = profiles.get(key) ?? {member,role,tasks:0,first:0,returned:0,retried:0,times:[] as number[]};
      entry.tasks++;
      if (quality) {
        const q:NonNullable<typeof entry.quality>=entry.quality ??= {accepted:0,reworked:0,downstream:0,priced:0,amounts:{}};
        if (observation.outcome==='merged' || observation.outcome==='passed') q.accepted++;
        if (quality.directRework) q.reworked++;
        if (quality.repeatedForDependency) q.downstream++;
        if (costs.length===quality.attempts && costs.every(c=>c.rate && c.amount!==null)) {
          q.priced++;
          for (const c of costs) {
            const currency=c.rate!.currency;
            q.amounts[currency]=(q.amounts[currency]??0)+c.amount!;
          }
        }
      }
      if (retried) entry.retried++;
      if (returned) { entry.returned++; if (!retried) entry.first++; }
      if (span !== null) entry.times.push(span);
      profiles.set(key, entry);
    }
  }
  const compare = (list: Observation[]) => ({
    single:cohort(list.filter(r => r.mode === 'single')), team:cohort(list.filter(r => r.mode === 'team')),
  });
  return {
    schema:'project-observations-v1', decisions, excluded, ...compare(rows),
    profiles:[...profiles.values()].map(({times,...m}) => ({...m, medianMs:median(times), timed:times.length}))
      .sort((a,b) => b.tasks-a.tasks || a.member.localeCompare(b.member) || a.role.localeCompare(b.role)),
    matched:[...buckets.values()].flatMap(list => {
      const pair = compare(list);
      return pair.single.runs && pair.team.runs ? [{roles:list[0].roles,...pair}] : [];
    }).sort((a,b) => Math.min(b.single.runs,b.team.runs)-Math.min(a.single.runs,a.team.runs)),
    recent:rows.filter(r => r.end !== null).sort((a,b) => b.end!-a.end!).slice(0,10)
      .map(({mode,roles,retried,outcome}) => ({mode,tasks:roles.length,retried,outcome})),
  };
}
