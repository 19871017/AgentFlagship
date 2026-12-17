import { retriesLeft } from './repair.js';
import { hasReview, mayCheckTarget, returned } from './delivery.js';
import type { AgentInfo, RecoveryPreview, RecoveryTask } from '@agent-office/shared';
import { isDeepStrictEqual } from 'node:util';
import type { KernelRepository, ManagedRunSnapshot as Snapshot } from '../db/repository.js';
import { RunIntegration, type RecoveryGitBase } from '../pty/run-integration.js';
import { validateTaskGraph } from './task-graph.js';
import { affectedTasks, suggestAdjustment, canResumeWith } from './run-adjustment.js';

export interface RecoveryInspection {
  preview: RecoveryPreview;
  integration?: RunIntegration;
  published?: boolean;
}

function gitBase(run: Snapshot): RecoveryGitBase {
  const {repository, originalSha, originalBranch, workspace} = run;
  if (!repository || !originalSha || !originalBranch) throw new Error('缺少审批时的 Git 基线，请重新规划');
  return {repository, originalSha, originalBranch, workspace};
}

export function assertApproved(repo: KernelRepository, run: Snapshot) {
  const session = repo.getSessionById(run.sessionId);
  const card = run.planId && repo.findMessageByPlanId(run.sessionId, run.planId);
  const plan = card && card.planPayload;
  if (!session || !plan || run.schemaVersion !== 1 || session.workspacePath !== run.workspaceKey ||
      run.supervisorId !== session.supervisorAgentId || !run.policy || run.allowAutoPublish !== true ||
      plan.status !== 'APPROVED' || plan.runId !== run.runId || run.runId !== `run_${plan.planId}` ||
      plan.revisionCount !== run.revisionCount || !isDeepStrictEqual(plan.proposedTasks, run.tasks) ||
      (plan.originalGoal ?? plan.planMarkdown) !== run.goal || plan.previousStageSha && plan.previousStageSha !== run.originalSha ||
      !isDeepStrictEqual(plan.attachmentIds ?? [], run.attachmentIds ?? []) || plan.disablePrerequisites !== run.disablePrerequisites) {
    throw new Error('原方案、主控或工作区无法核对，只能查看原记录');
  }
  const attachments = repo.getAttachmentsByIds(run.attachmentIds ?? []);
  if (attachments.length !== (run.attachmentIds ?? []).length || attachments.some(a => a.sessionId !== run.sessionId)) {
    throw new Error('原始附件缺失或所属会话已变化');
  }
  return {attachments, tasks:validateTaskGraph(plan.proposedTasks, {strict:plan.graphVersion === 1})};
}

export function assertPolicy(repo: KernelRepository, run: Snapshot): void {
  const policy = run.policy;
  const current = repo.getModelRoutingPolicy();
  const key = run.workspaceKey!;
  if (!policy || !key || (policy.approvedVerificationChecksByWorkspace?.[key] ?? []).some(c =>
      !current.approvedVerificationChecksByWorkspace?.[key]?.includes(c)) ||
      (policy.cliReviewByWorkspace?.[key] && !current.cliReviewByWorkspace?.[key])) {
    throw new Error('原验证或复核授权已撤销，请重新审批');
  }
  for (const field of ['enabled','fallbackToCheapForWorkers','preferFreeForWorkers','workerCliOnly','manualFallback',
    'supervisorPreferredModel','workerDispatchPreface','maxTokensPerModel','exhaustedThresholdPercent'] as const) {
    if (!isDeepStrictEqual(policy[field], current[field])) throw new Error('路由策略已变化，请重新审批');
  }
}

/** 不执行模型、用户脚本或 Git 写操作。合入对账必须早于候选重连。 */
export class RunRecovery {
  constructor(private readonly repo: KernelRepository) {}

  async inspect(run: Snapshot, agents: AgentInfo[], active = false): Promise<RecoveryInspection> {
    const prepare = run.phase === 'BLOCKED' && run.settled && run.blockReason === 'MISSING_DEPENDENCY' &&
      run.preflight?.eligible && run.preflight.sha === run.candidateSha && !!run.preflight.lockHash;
    const tasks = run.tasks ?? [];
    const locks = run.lockedAgentIds ?? {};
    const rows = tasks.map((task):RecoveryTask => {
      const attempts = run.attempts?.filter(a => a.taskId === task.id) ?? [];
      const last = attempts.at(-1);
      const thread = this.repo.getThreadById(run.taskThreads?.[task.id] ?? '');
      const status = active && thread?.status !== 'PENDING' ? (thread?.status === 'DONE' ? 'reuse' : 'running') : 'pending';
      return {id:task.id, title:task.title, status, agentId:locks[task.id] ?? last?.agentId ?? task.agentId,
        attempts:attempts.length, remaining:retriesLeft(attempts,thread?.maxAttempts), files:[],
        reason:active ? thread?.latestLine ?? '等待派发' : '尚未启动'};
    });
    const preview: RecoveryPreview = {sessionId:run.sessionId, runId:run.runId!, workspace:run.workspaceKey ?? run.workspace,
      goal:run.goal, phase:run.phase, revision:run.revision ?? 0, expectedSha:run.candidateSha ?? run.originalSha ?? '',
      candidateBranch:run.candidateBranch, tasks:rows, reason:'缺少完整审批或执行记录，仅可查看', actions:[]};
    const inspection: RecoveryInspection = {preview};
    if (run.cancelled || !run.planId || run.schemaVersion !== 1) {
      for (const row of rows) Object.assign(row,{status:'blocked',reason:'仅有历史记录'});
      return inspection;
    }
    if (!active && run.phase !== 'BLOCKED' && run.phase !== 'NEEDS_REWORK') preview.actions.push('end');
    const invalidated:string[] = [];
    const exitModels = new Map<string, string>();
    if (active) {
      for (const row of rows) {
        const last = run.attempts?.filter(a => a.taskId === row.id).at(-1);
        if (row.status === 'pending' && last?.checkpoint) exitModels.set(row.id, last.checkpoint.model);
      }
    }
    try {
      const approved = assertApproved(this.repo,run);
      const base = gitBase(run);
      if (!active && (prepare || !['BLOCKED','NEEDS_REWORK'].includes(run.phase))) {
        const head = await RunIntegration.checkTarget(base);
        assertPolicy(this.repo,run);
        if (run.publishIntent && run.publishIntent === run.candidateSha && hasReview(run) &&
            run.review?.sha === head && run.publishIntent === head && head !== base.originalSha &&
            (run.interruptedPhase === 'PUBLISHING' || run.phase === 'PUBLISHED')) {
          preview.reason = '原目标已包含验收结果，只需补记';
          inspection.published = true;
          preview.actions = [];
          return inspection;
        }
        if (head !== base.originalSha) throw new Error('原目标已前进，请保留候选并人工核对');
        if (run.phase === 'PUBLISHED') throw new Error('当前目标与已记录合入结果不一致');
        if (run.creatingCandidate) throw new Error('候选创建结果未知，请人工核对');
        const {candidateBranch, candidatePath, candidateSha} = run;
        if (candidateBranch && candidatePath && candidateSha) {
          inspection.integration = await RunIntegration.reconnect({...base,candidateBranch,candidatePath,candidateSha});
        } else if (run.interruptedPhase !== 'PREPARING' || candidateBranch || candidatePath || candidateSha || run.attempts?.length) {
          throw new Error('缺少候选工作树记录');
        }
        const mapped = Object.values(run.taskThreads ?? {});
        if (new Set(mapped).size !== mapped.length || run.threadIds.length !== mapped.length ||
            mapped.some(t => !run.threadIds.includes(t)) || run.attempts?.some(a => !tasks.some(t=>t.id===a.taskId))) {
          throw new Error('任务和线程映射不完整');
        }
        for (const row of rows) {
          const task = approved.tasks.find(t => t.id === row.id)!;
          const tid = run.taskThreads?.[row.id];
          const thread = tid && this.repo.getThreadById(tid);
          const attempt = run.attempts?.filter(a => a.taskId === row.id).at(-1);
          if ((tid && (!thread || thread.sessionId !== run.sessionId)) || (!tid && inspection.integration)) {
            throw new Error('原执行线程缺失');
          }
          if (!attempt) continue;
          // 只认可内核保存的排队映射：旧线程有失败回执，新线程没有启动痕迹。
          const queued = !!tid && !!thread && attempt.checkpoint?.pendingThreadId === tid && run.resumed &&
            !thread.worktreePath && !thread.receipt && thread.attempt === row.attempts + 1 &&
            !run.attempts?.some(a => a.threadId === tid);
          const sourceThread = queued ? this.repo.getThreadById(attempt.threadId) : thread;
          if (!attempt.exitedAt || !thread || (!queued && attempt.threadId !== tid) || !inspection.integration) {
            row.status='blocked'; row.reason='尚不能确认旧执行器已退出或交付记录不完整';
            row.worktree=attempt.path;
            if (!attempt.after && attempt.path) {
              try { row.files=await RunIntegration.inspectAttempt(base,attempt.path,attempt.branch,attempt.input,d=>row.diff=d); }
              catch { row.reason+='，旧工作树不可核对'; }
            }
            continue;
          }
          if (attempt.invalidated) { invalidated.push(row.id); continue; }
          if (attempt.after && attempt.before && attempt.receipt === 'PASSED' && thread.receipt?.status === 'PASSED' && attempt.exitCode === 0) {
            row.files=await inspection.integration.verifyDelivery(attempt.input,attempt.before,attempt.after,task.writeScope);
            const stale = (task.dependsOn ?? []).some(dep => {
              const source = run.attempts?.filter(a => a.taskId === dep).at(-1);
              return !source?.after || source.invalidated || source.after !== attempt.dependencies[dep];
            });
            if (stale || (task.role === 'verify' && attempt.input !== candidateSha)) { invalidated.push(row.id); continue; }
            if (!row.files.length && (task.role === 'implement' || task.role === 'docs')) throw new Error('写入任务缺少可核对的文件变更');
            row.status='reuse'; row.sha=attempt.after;
            row.reason=row.files.length ? '交付文件已核对' : '复用原输入上的只读回执';
          } else if (!attempt.after && !attempt.before && attempt.receipt !== 'PASSED') {
            row.worktree=attempt.path;
            row.files=await RunIntegration.inspectAttempt(base,attempt.path,attempt.branch,attempt.input,d=>row.diff=d);
            row.status='retry'; row.reason='已退出，保留旧工作树并另开一次尝试';
            if (attempt.checkpoint) {
              if (attempt.checkpoint.kind !== 'cli-exit' || typeof attempt.checkpoint.model !== 'string' ||
                  !Number.isSafeInteger(attempt.exitCode) || !attempt.exitCode || !locks[row.id] ||
                  attempt.receipt !== 'FAILED' || !sourceThread || sourceThread.sessionId !== run.sessionId ||
                  sourceThread.receipt?.status !== 'FAILED' || sourceThread.agentId !== attempt.agentId ||
                  sourceThread.worktreePath !== attempt.path || sourceThread.status !== 'FAILED') {
                throw new Error('CLI 退出记录与原任务不一致');
              }
              row.checkpoint={agentId:attempt.agentId, exitCode:attempt.exitCode};
              exitModels.set(row.id, attempt.checkpoint.model);
              row.reason='未交付，旧工作树仅供核对。续做从已核对的候选开始。';
            }
          } else throw new Error('交付记录不完整，不能判定是否已集成');
        }
        const affected = affectedTasks(tasks,[...invalidated, ...exitModels.keys()]);
        for (const row of rows) {
          if (row.status === 'blocked') continue;
          if (affected.has(row.id) && !row.checkpoint) {
            row.status=row.attempts ? 'retry' : 'waiting'; row.reason='前置或验收输入已变化，需重新执行'; delete row.sha;
          }
          if (row.status !== 'reuse' && !row.remaining) { row.status='blocked'; row.reason='已用尽 '+row.attempts+' 次尝试'; }
          if (row.status === 'pending' && tasks.find(t=>t.id===row.id)?.dependsOn?.some(id=>rows.find(r=>r.id===id)?.status!=='reuse')) {
            row.status='waiting'; row.reason='等待前置交付';
          }
        }
        if (rows.some(row=>row.status==='blocked')) preview.reason='有任务无法安全续做，请核对现场';
        else if (tasks.some(t => exitModels.has(t.id) && !canResumeWith(t, agents.find(a => a.id === locks[t.id]), exitModels.get(t.id)!))) {
          preview.reason='接手成员不可用或模型费用档已升高，请重新核对成员。';
        }
        else if (prepare) {
          if (!rows.length || !rows.every(r=>r.status==='reuse') || !inspection.integration) throw new Error('无法复用全部交付');
          preview.actions.push('prepare');
          preview.reason='离线准备并只重验原提交，不重新派工、不自动合入';
        }
        else if (run.phase === 'REVIEWED' || (run.phase === 'INTERRUPTED' && run.interruptedPhase === 'PUBLISHING')) {
          if (!rows.every(r=>r.status==='reuse') || !hasReview(run) ||
              (!run.resumed && run.publishIntent !== candidateSha)) throw new Error('缺少与候选一致的验收记录');
          preview.actions.push('publish'); preview.reason='已通过复核，等待确认合入';
        } else {
          preview.actions.push('resume'); preview.reason=rows.every(r=>r.status==='reuse') ? '只重新验收当前候选，不重做实现' : '继续剩余任务，合入前另行确认';
        }
      }
      if (!run.dismissed && run.blockReason !== 'MISSING_DEPENDENCY' && !rows.some(row=>row.status==='blocked')) {
        const failure = ['BLOCKED','NEEDS_REWORK'].includes(run.phase) ? run.review?.reasons.join('、') || run.summary?.slice(0,200) : undefined;
        preview.suggestion=suggestAdjustment({tasks,rows,locks,agents,invalidated,failure,exitModels});
        if (preview.suggestion) {
          preview.reason=preview.suggestion.reason;
          if (!exitModels.size) preview.actions.push('dismiss');
          if (!failure && preview.suggestion.alternatives.length) preview.actions.push('reassign');
        }
      }
    } catch (error) {
      preview.reason = `现场需核对，已暂停操作。${error instanceof Error ? error.message : '无法核对 Git'}`;
      preview.actions = preview.actions.filter(a=>a==='end');
      for (const row of rows) if (row.status !== 'reuse') { row.status='blocked'; row.reason='等待核对'; }
    }
    return inspection;
  }
}

/** 只允许协议明确定义的操作。路径、指令和执行预算完全来自内核。 */
export function readRecoveryRequest(value:unknown): import('@agent-office/shared').RecoveryRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('缺少恢复请求');
  const req = value as import('@agent-office/shared').RecoveryRequest;
  const key = (v:unknown) => typeof v === 'string' && v.length > 0 && v.length <= 160 && !!v.trim();
  const fields = ['action','revision','expectedSha','idempotencyKey'];
  if (req.action === 'reassign' || req.action === 'dismiss') fields.push('taskId');
  if (req.action === 'reassign') fields.push('agentId');
  if (!['end','prepare','resume','publish','reassign','dismiss'].includes(req.action) || !Number.isSafeInteger(req.revision) || req.revision < 0 ||
      !key(req.idempotencyKey) || typeof req.expectedSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})?$/.test(req.expectedSha) ||
      (req.action === 'reassign' && (!key(req.taskId) || !key(req.agentId))) ||
      (req.taskId !== undefined && !key(req.taskId)) || Object.keys(value).some(k=>!fields.includes(k))) throw new Error('恢复操作或版本无效');
  return req;
}

/** 只读核对。工作树可以已清理，仍须逐项核对原审批、回执和精确提交。 */
export async function verifyLanded(repo: KernelRepository, run: Snapshot) {
  const { tasks } = assertApproved(repo, run);
  assertPolicy(repo, run);
  if (!hasReview(run) || run.cancelled || !run.repository || !run.originalBranch || !run.originalSha ||
      !run.candidateSha || !tasks.length || returned(run).length !== tasks.length ||
      !mayCheckTarget(run) || new Set(Object.values(run.taskThreads ?? {})).size !== tasks.length ||
      !run.attempts?.some(a => !a.invalidated && a.after === run.candidateSha)) {
    throw new Error('候选与审批、检查或验收证据不一致，请重新验收。');
  }
  for (const task of tasks) {
    const id = run.taskThreads![task.id];
    const thread = repo.getThreadById(id);
    const last = run.attempts?.filter(a => a.taskId === task.id).at(-1);
    if (!last?.before || !last.input || task.dependsOn?.some(dep => {
      const parent = run.attempts?.filter(a => a.taskId === dep).at(-1);
      return !parent?.after || last.dependencies?.[dep] !== parent.after;
    })) throw new Error('依赖或提交依据已变化，请重新验收。');
    if (!run.threadIds.includes(id) || thread?.sessionId !== run.sessionId ||
        (thread.runId && thread.runId !== run.runId) || thread.receipt?.status !== 'PASSED') {
      throw new Error('成员交付回执不完整，请重新验收。');
    }
  }
  await RunIntegration.verifyLanding({workspace:run.workspace, repository:run.repository,
    originalBranch:run.originalBranch, originalSha:run.originalSha}, run.candidateSha);
}
