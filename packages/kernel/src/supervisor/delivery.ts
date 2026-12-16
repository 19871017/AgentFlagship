import { RunIntegration } from '../pty/run-integration.js';
import { validQuality } from './quality.js';
import { tally } from '@agent-office/shared';
import type { DeliveryReason, DeliveryReceipt } from '@agent-office/shared';
import type { ManagedRunSnapshot as Snapshot } from '../db/repository.js';

const full = (sha?: string) => sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ? sha : undefined;
const safeChecks = (names?: string[]) => Array.isArray(names)
  ? [...new Set(names.filter(n => ['test','build','typecheck'].includes(n)))] : [];

export function hasReview(run: Snapshot): boolean {
  const checks = run.policy?.approvedVerificationChecksByWorkspace?.[run.workspaceKey ?? ''];
  const review = run.review;
  return !!((!run.coverage || (run.coverage.readable && run.coverage.inventoryComplete && run.coverage.sha===run.candidateSha)) &&
    run.schemaVersion === 1 && full(run.originalSha) && full(run.candidateSha) && run.candidateSha !== run.originalSha &&
    review?.passed === true && review.sha === run.candidateSha && checks?.length &&
    Array.isArray(review.checks) && safeChecks(checks).length === checks.length &&
    review.checks.length === checks.length && checks.every(name => review.checks.includes(name)) &&
    validQuality(run,checks) && Array.isArray(review.reasons) && review.reasons.some(reason => typeof reason === 'string' && reason.trim()));
}

export function returned(run: Snapshot) {
  if (!Array.isArray(run.tasks) || !Array.isArray(run.attempts)) return [];
  return run.tasks.filter(task => {
    const last = run.attempts?.filter(a => a.taskId === task.id).at(-1);
    return last && last.threadId === run.taskThreads?.[task.id] && !last.invalidated &&
      last.exitedAt && last.exitCode === 0 && last.receipt === 'PASSED' && full(last.after);
  });
}

/** 续做的候选默认不能自动合入。只有明确通过验收的阶段才可手动核对。 */
export function mayCheckTarget(run: Snapshot) {
  return !!run.candidateSha && (run.publishIntent === run.candidateSha ||
    (run.phase === 'REVIEWED' && run.resumed === true && !run.publishIntent));
}

export function projectDelivery(run: Snapshot): DeliveryReceipt {
  const total = run.tasks?.length ?? 0;
  const completed = returned(run).length;
  const done = total > 0 && completed === total;
  const passed = done && hasReview(run);
  const interruptedMerge = run.phase === 'INTERRUPTED' && run.interruptedPhase === 'PUBLISHING';
  const merged = passed && run.phase === 'PUBLISHED' && run.publishIntent === run.candidateSha;
  const pending = !run.cancelled && passed && (run.phase === 'REVIEWED' || interruptedMerge);
  const active = ['RUNNING','PREPARING','PUBLISHING','REVIEWING'].includes(run.phase);
  let reason: DeliveryReason;
  if (run.cancelled || run.phase === 'ENDED') reason = 'CANCELLED';
  else if (active) reason = run.phase === 'REVIEWING' ? 'RETURNED' : 'ACTIVE';
  else if (merged) reason = 'MERGED';
  else if (pending) reason = 'AWAITING_MERGE';
  else if (run.phase === 'INTERRUPTED') reason = 'INTERRUPTED';
  else if (run.phase === 'NO_CHANGES' && done && run.originalSha === run.candidateSha) reason = 'NO_CODE';
  else if (run.phase === 'NEEDS_REWORK') reason = 'REWORK';
  else reason = run.blockReason ?? 'INSUFFICIENT_EVIDENCE';
  const candidate = full(run.candidateSha);
  return {
    sessionId:run.sessionId, runId:run.runId!, revision:run.revision ?? 0, reason, completed, total,
    execution: done ? 'returned' : active ? 'working' : total ? 'incomplete' : 'unknown',
    review: reason === 'NO_CODE' ? 'none' : merged || pending ? 'passed' : reason === 'REWORK' ? 'rework'
      : active ? 'waiting' : 'blocked',
    integration: merged ? 'merged' : pending ? 'pending' : 'none',
    preflight: candidate && run.preflight?.sha === candidate ? run.preflight : undefined,
    coverage: candidate && run.coverage?.sha === candidate ? run.coverage : undefined,
    impact: run.impact,
    quality: candidate && run.quality?.sha===candidate && !active && !run.cancelled &&
      (run.quality.state!=='passed' || merged || pending) ? run.quality : undefined,
    usage: run.calls?.length ? tally(run.calls) : undefined,
    baseline:full(run.originalSha), candidate,
    branch:run.candidateBranch?.match(/^agentoffice\/run-[a-zA-Z0-9_-]+$/)?.[0],
    target:run.originalBranch?.replace(/^refs\/heads\//, ''),
    authorized:safeChecks(run.policy?.approvedVerificationChecksByWorkspace?.[run.workspaceKey ?? '']),
    verified:candidate && run.review?.sha === candidate ? safeChecks(run.review.checks) : [],
    canCheck:reason === 'AWAITING_MERGE' && mayCheckTarget(run) && !!run.planId && run.allowAutoPublish === true,
    attention:!['ACTIVE','RETURNED','MERGED','NO_CODE','CANCELLED'].includes(reason),
  };
}

/** Inspect the live branch for actionable receipts only. Do not rewrite historical evidence.
 * A draft blocks publication, but does not by itself change the approved base.
 * Exact manual fast-forwards must remain eligible for the separate read-only check.
 */
export async function liveDelivery(run: Snapshot): Promise<DeliveryReceipt> {
  const receipt = projectDelivery(run);
  if (receipt.reason !== 'AWAITING_MERGE') return receipt;
  const {workspace, repository, originalBranch, originalSha, candidateSha} = run;
  if (workspace && repository && originalBranch && originalSha && candidateSha) {
    try {
      const head = await RunIntegration.targetHead({workspace,repository,originalBranch,originalSha});
      if (head === originalSha || head === candidateSha) return receipt;
    } catch { /* A deleted, detached or replaced target is not a verified target. */ }
  }
  return {...receipt, reason:'TARGET_CHANGED', review:'blocked', integration:'none', canCheck:false,
    quality:undefined, verified:[], preflight:undefined, attention:true};
}

/** A single request may contain many historical batches. Limit concurrent Git readers. */
export async function liveDeliveries(runs: Snapshot[]) {
  const result: DeliveryReceipt[]=[];
  for (let i=0;i<runs.length;i+=4) result.push(...await Promise.all(runs.slice(i,i+4).map(liveDelivery)));
  return result;
}
