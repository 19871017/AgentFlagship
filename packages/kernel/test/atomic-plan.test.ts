import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { type ProposedTask } from '@agent-office/shared';
import { initDatabase } from '../src/db/database.js';
import { KernelRepository } from '../src/db/repository.js';
import { Orchestrator, type OrchestratorDeps } from '../src/supervisor/orchestrator.js';

const task: ProposedTask = {
  id: 'implementation', agentId: 'worker', title: '实现设置页',
  executionSpec: '仅在 settings.ts 中实现设置表单', targetFiles: ['settings.ts'],
};
function fixture(t: TestContext, requirePlanApproval = true) {
  const dir = mkdtempSync(join(tmpdir(), 'approval-'));
  const file = join(dir, 'test.sqlite');
  let db = initDatabase(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  function restart() {
    db.close();
    db = initDatabase(file);
    return new KernelRepository(db);
  }
  const repo = new KernelRepository(db);
  const session = repo.createSession({ requirePlanApproval }, '/fixture', 'worker');
  const calls: string[] = [];
  function create() {
    const instance = new Orchestrator({ repo: new KernelRepository(db), scanner: {setAgentRuntimeOverlay() {}}, broadcast() {} } as unknown as OrchestratorDeps);
    Object.assign(instance, { getAgents: () => [], broadcastAgentsUpdated() {},
      dispatchProposedTasks: async (...args: unknown[]) => calls.push((args[4] as {runId:string}).runId) });
    return instance;
  }
  const orchestrator = create();
  const propose = () => orchestrator.proposeExecutionPlan({sessionId:session.id, originalGoal:'原目标', attachmentIds:[], disablePrerequisites:true, planMarkdown:'方案', proposedTasks:[task]});
  const card = () => repo.listMessagesBySession(session.id)[0].planPayload!;
  return {db,repo,restart,session,create,orchestrator,calls,propose,card};
}

test('同版并发审批只派发一次，重启保留批准时的快照且不重跑', async t => {
  const f = fixture(t);
  const {planId} = await f.propose();
  const approve = (instance: Orchestrator) => instance.approvePlan(f.session.id,{planId});
  await Promise.all([approve(f.orchestrator),approve(f.create())]);
  const runId = `run_${planId}`;
  assert.deepEqual(f.calls,[runId]);
  assert.equal(f.card().runId,runId);
  const tasks = f.card().proposedTasks;
  const policy = f.repo.getModelRoutingPolicy();
  const state = {sessionId:f.session.id, workspace:'/fixture', threadIds:[], goal:'原目标', phase:'RUNNING'};
  f.repo.saveManagedRun(runId,{...state, originalSha:'baseline'});
  f.repo.saveManagedRun(runId,{...state, originalSha:undefined});
  const reopened = f.restart();
  reopened.recoverManagedRuns();
  reopened.recoverManagedRuns();
  await approve(f.create());
  assert.deepEqual(f.calls,[runId]);
  const run = reopened.getManagedRun(runId)!;
  assert.equal(run.originalSha,'baseline');
  assert.equal(run.phase,'INTERRUPTED');
  assert.equal(run.goal,'原目标');
  assert.deepEqual(run.policy,policy);
  assert.equal(run.disablePrerequisites,true);
  assert.deepEqual(run.attachmentIds,[]);
  assert.deepEqual(run.tasks,tasks);
});

test('拒绝过期版本，运行记录写入失败时回滚审批并允许重试',async t => {
  const f = fixture(t);
  const {planId} = await f.propose();
  const approve = (revisionCount:number) => f.orchestrator.approvePlan(f.session.id,{planId,revisionCount});
  await assert.rejects(approve(1),/版本/);
  f.db.exec(`CREATE TRIGGER fail_run BEFORE INSERT ON app_settings WHEN NEW.key GLOB 'orchestration_run:*' BEGIN SELECT RAISE(ABORT, 'storage failed'); END`);
  await assert.rejects(approve(0),/storage failed/);
  assert.equal(f.card().status,'PENDING');
  assert.deepEqual(f.calls,[]);
  f.db.exec('DROP TRIGGER fail_run');
  await approve(0);
  assert.equal(f.calls.length,1);
});

test('自动批准也同步生成运行快照',async t => {
  const f = fixture(t,false);
  const plan = await f.propose();
  assert.ok(plan.runId);
  assert.equal(f.repo.getManagedRun(plan.runId)?.phase,'PREPARING');
});
