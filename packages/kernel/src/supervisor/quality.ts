import type { ProposedTask, QualityReport } from '@agent-office/shared';
import type { ManagedRunSnapshot } from '../db/repository.js';
import type { RunAttempt } from './run-evidence.js';
import type { RunReviewResult } from './run-review.js';
import { validateTaskGraph } from './task-graph.js';
import { affectedTasks } from './run-adjustment.js';
import { isDeepStrictEqual } from 'node:util';

export function criteriaFor(tasks: ProposedTask[]) {
  return tasks.flatMap(task => (task.acceptanceCriteria?.length ? task.acceptanceCriteria : [task.title])
    .map((description, index) => ({id:task.id+':'+(index+1),description,taskIds:[task.id]})));
}

/** 取所有实际执行记录（包括先前失败、改派和返工），不能只看规划中的成员名。 */
export function independent(reviewer: string, attempts: RunAttempt[]) {
  return !!reviewer && attempts.length > 0 && attempts.every(a => !!a.agentId && a.agentId !== reviewer);
}

function evidenceFor(tasks:ProposedTask[], attempts:RunAttempt[]):QualityReport['tasks'] {
  const last = new Map(attempts.map(a=>[a.taskId,a]));
  return tasks.map(task => {
    const history = attempts.filter(a=>a.taskId===task.id);
    const delivery = last.get(task.id);
    const affected = affectedTasks(tasks,[task.id]);
    const downstream = tasks.filter(t => t.id!==task.id && affected.has(t.id)).map(t=>t.id);
    return {id:task.id,member:delivery?.agentId ?? '',commit:delivery?.after ?? '',
      files:delivery?.files ?? [],fileCount:delivery?.fileCount ?? null,attempts:history.length,
      downstream,threads:[task.id,...downstream].flatMap(id=>last.get(id)?.threadId ?? []),
      directRework:history.some(a=>a.rework==='direct'),repeatedForDependency:history.some(a=>a.rework==='downstream')};
  });
}

export function qualityReport(tasks:ProposedTask[], attempts:RunAttempt[], reviewer:string, sha:string,
  required:string[], round:number, result?:RunReviewResult):QualityReport {
  const state = !independent(reviewer,attempts) ? 'conflict' : !result ? 'unchecked' :
    result.verdict==='PASS' ? 'passed' : result.verdict==='NEEDS_REWORK' ? 'rework' : 'incomplete';
  const reasons = result?.partial ?? result?.reasons ?? [];
  const rows = criteriaFor(tasks).map(({id,description,taskIds:[owner]}):QualityReport['rows'][number] => {
    const hits = reasons.filter(r=>r.criterionIds.includes(id) && r.taskIds.includes(owner));
    const complete = hits.find(r=>r.evidenceIds.includes('diff') && required.every(c=>r.evidenceIds.includes('check:'+c)));
    const hit = complete ?? hits.find(r=>r.evidenceIds.includes('diff')) ?? hits[0];
    const diff = hit?.evidenceIds.includes('diff') ?? false;
    const checks = required.filter(c=>hit?.evidenceIds.includes('check:'+c));
    return {id,owner,label:description,diff,checks,status:state==='rework' && diff ? 'rework' :
      !complete ? 'missing' : state==='passed' ? 'passed' : 'cited'};
  });
  return {sha,reviewer,round,state,rows,tasks:evidenceFor(tasks,attempts)};
}

/** 持久化记录在恢复合入、目标对账和报告投影时使用相同的通过条件。旧版无矩阵不伪造逐项结果。 */
export function validQuality(run:ManagedRunSnapshot, required:string[]):boolean {
  const {quality:q,attempts,tasks,preflight} = run;
  if (!run.qualityRequired && !q) return true;
  if (!q || q.state!=='passed' || q.sha!==run.candidateSha || q.reviewer!==run.supervisorId ||
      !attempts?.length || !tasks?.length || !independent(q.reviewer,attempts) ||
      !Number.isSafeInteger(q.round) || q.round<1 || !Array.isArray(q.rows) || !Array.isArray(q.tasks) ||
      preflight?.sha!==q.sha || !Array.isArray(preflight?.results) || preflight.results.length!==required.length ||
      !required.every(c=>preflight.results!.some(r=>r?.name===c && r.exitCode===0 && r.status==='passed'))) return false;
  // 调度会按 estimatedOrder 稳定排序，并补齐隐式依赖。审批卡保留用户原始排列。
  let dispatched: ProposedTask[];
  try { dispatched=validateTaskGraph([...tasks].sort((a,b)=>(a.estimatedOrder??0)-(b.estimatedOrder??0))); }
  catch { return false; }
  if (dispatched.some(t=>{
    const last=attempts.filter(a=>a.taskId===t.id).at(-1);
    return !last?.after || !last.exitedAt || last.invalidated || last.exitCode!==0 || last.receipt!=='PASSED' ||
      last.threadId!==run.taskThreads?.[t.id] || (t.dependsOn??[]).some(dep=>{
        const src=attempts.filter(a=>a.taskId===dep).at(-1);
        return !src?.after || last.dependencies?.[dep]!==src.after;
      });
  })) return false;
  const criteria = criteriaFor(tasks);
  if (q.rows.length!==criteria.length || !isDeepStrictEqual(q.tasks,evidenceFor(dispatched,attempts))) return false;
  return criteria.every(({id,description,taskIds:[owner]})=>{
    const row=q.rows.find(r=>r?.id===id);
    return row?.owner===owner && row.label===description && row.diff===true && row.status==='passed' &&
      isDeepStrictEqual(row.checks,required);
  });
}
