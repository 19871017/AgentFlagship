import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { initDatabase } from '../src/db/database.js';
import { KernelRepository } from '../src/db/repository.js';
import { Orchestrator, type OrchestratorDeps } from '../src/supervisor/orchestrator.js';
import { WorktreeManager } from '../src/pty/worktree-manager.js';
import type { AgentInfo, ProposedTask } from '@agent-office/shared';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe']}).trim();
}
const agent = (id: string): AgentInfo => ({ id, name: id, displayName: id, installed: true, isSupervisor: id === 'supervisor', kind: 'cli', status:'IDLE', progress:0, modelId: 'test-free', executablePath: '/unit-test-cli' });
function fixture(t: TestContext, supervisorId = 'supervisor') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agentflagship-managed-'));
  const cwd = realpathSync(root);
  const oldHome = process.env.HOME;
  process.env.HOME = cwd;
  const repoPath = path.join(cwd, 'repo'); mkdirSync(repoPath);
  git(repoPath,'init','-b','main'); git(repoPath,'config','user.name','Fixture'); git(repoPath,'config','user.email','fixture@example.test');
  writeFileSync(path.join(repoPath,'package.json'), JSON.stringify({name:'fixture',scripts:{test:'node check.cjs'}}));
  writeFileSync(path.join(repoPath,'check.cjs'), "if (!require('fs').existsSync('api.txt')) process.exit(3);\n");
  git(repoPath,'add','.'); git(repoPath,'commit','-m','fixture');
  const db = initDatabase(':memory:');
  const repo = new KernelRepository(db);
  const session = repo.createSession({}, repoPath, supervisorId);
  const orchestrator = new Orchestrator({repo, worktreeManager:new WorktreeManager(),
    scanner:{setAgentRuntimeOverlay() {}}, broadcast() {}, getSupervisorMcpConfigPath:()=>undefined} as unknown as OrchestratorDeps);
  Object.assign(orchestrator, {getAgents:()=>['worker1','worker2','worker3','worker4','supervisor'].map(agent), broadcastAgentsUpdated() {}, listPrerequisiteSkills:()=>[]});
  async function report(index = 0) {
    for (let i=0; i<(supervisorId === 'claude' ? 12000 : 400); i++) {
      const message=repo.listMessagesBySession(session.id).filter(m=>m.type==='EXECUTION_FEEDBACK')[index];
      if (message) return message;
      await new Promise(r=>setTimeout(r,20));
    }
    assert.fail(JSON.stringify(repo.listThreadsBySession(session.id).map(th=>[th.title, th.status, th.latestLine])));
  }
  t.after(async () => {
    await orchestrator.shutdown(); db.close();
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    rmSync(cwd,{force:true,recursive:true});
  });
  return {root:repoPath, repo, session, orchestrator, report};
}
const task=(id:string,writeScope: string[] = [`${id}.txt`],dependsOn:string[] = []): ProposedTask=>({id,agentId:'worker1',title:id, executionSpec: writeScope.length ? 'Create requested files' : 'Check prerequisite output', targetFiles:writeScope, writeScope, role:writeScope.length?'implement':'verify', acceptanceCriteria:[`Finish ${id}`], dependsOn});

test('real worktrees respect worker limits and verify a dependency commit; no approval leaves a candidate only', async t=>{
  const f=fixture(t);
  const initial=git(f.root,'rev-parse','HEAD');
  let running=0, maximum=0; const used=new Set<string>();
  let dependencyVisible = false;
  Object.assign(f.orchestrator,{executeCliWorker: async (runtime: {assistantOutput:string}, a: AgentInfo, th:{title:string}, dir:string) => {
    assert.equal(used.has(a.id),false); used.add(a.id); running++; maximum=Math.max(running,maximum);
    await new Promise(r=>setTimeout(r,100));
    if(th.title==='verify') dependencyVisible=existsSync(path.join(dir,'api.txt'));
    else writeFileSync(path.join(dir,`${th.title}.txt`),`artifact for ${th.title}\n`);
    runtime.assistantOutput = `执行完成，已交付 ${th.title}，有可核对输出。`;
    used.delete(a.id); running--; return 0;
  }});
  const plan=await f.orchestrator.proposeExecutionPlan({sessionId:f.session.id,planMarkdown:'协作计划',proposedTasks:[task('api'),task('docs'),task('ui'),task('stats'),task('verify',[],['api'])]});
  await f.orchestrator.approvePlan(f.session.id,{planId:plan.planId});
  const report=await f.report();
  assert.equal(maximum,3);
  assert.ok(dependencyVisible);
  assert.match(report.content,/未授权自动验证，未合入/);
  assert.equal(report.senderId,'system');
  assert.equal(git(f.root,'rev-parse','HEAD'),initial);
  assert.equal(f.repo.getSessionById(f.session.id)?.planStatus,'IDLE');
});

test('publishes only after actual project checks and a structured reviewer PASS', async t=>{
  const f=fixture(t);
  f.repo.saveModelRoutingPolicy({approvedVerificationChecksByWorkspace:{[f.root]:['test']}});
  Object.assign(f.orchestrator,{
    executeCliWorker: async (runtime: {assistantOutput:string}, _a: AgentInfo, _th:unknown, dir:string) => {
      writeFileSync(path.join(dir,'api.txt'),'approved candidate\n'); runtime.assistantOutput='已完成实际实现，产物在 api.txt。'; return 0;
    },
    getBatchReviewModel: () => async ({prompt}:{prompt: string}) => {
      const sha=prompt.match(/"candidateSha"\s*:\s*"([a-f0-9]{40})"/)?.[1];
      return JSON.stringify({verdict:'PASS',candidateSha:sha,reasons:[{message:'已核对候选与验证结果',evidenceIds:['diff','check:test'],taskIds:['api'],criterionIds:['api:1']}]});
    },
  });
  const plan=await f.orchestrator.proposeExecutionPlan({sessionId:f.session.id,planMarkdown:'实现 API',proposedTasks:[task('api')]});
  await f.orchestrator.approvePlan(f.session.id,{planId:plan.planId});
  const report=await f.report();
  assert.match(report.content,/主控验收通过，已合入/);
  assert.ok(existsSync(path.join(f.root,'api.txt')));
  assert.equal(f.repo.getSessionById(f.session.id)?.planStatus,'COMPLETED');
  const head = git(f.root,'rev-parse','HEAD');
  Object.assign(f.orchestrator,{executeCliWorker: async (runtime:{assistantOutput:string})=>{
    runtime.assistantOutput='已完成第二轮，已合入。'; return 0;
  }});
  const next = await f.orchestrator.proposeExecutionPlan({sessionId:f.session.id,planMarkdown:'第二轮',proposedTasks:[task('docs')]});
  await f.orchestrator.approvePlan(f.session.id,{planId:next.planId});
  const failed = await f.report(1);
  assert.notEqual(failed.linkedThreadId,report.linkedThreadId);
  assert.match(failed.content,/docs/);
  assert.doesNotMatch(failed.content,/主控验收通过|已合入|check:test|已核对候选|api.txt/);
  assert.equal(git(f.root,'rev-parse','HEAD'),head);
});

test('reopens only the task cited by the supervisor and reviews the changed SHA again', async t=>{
  const f=fixture(t);
  f.repo.saveModelRoutingPolicy({approvedVerificationChecksByWorkspace:{[f.root]:['test']}});
  const calls=new Map<string,number>(); const reviewed: string[]=[];
  Object.assign(f.orchestrator,{
    executeCliWorker:async (runtime:{assistantOutput:string}, _a:AgentInfo, th:{title:string}, dir:string) => {
      const count=(calls.get(th.title) ?? 0)+1; calls.set(th.title,count);
      writeFileSync(path.join(dir,`${th.title}.txt`),`Revision ${count} for ${th.title}\n`);
      runtime.assistantOutput='已交付结果、核查改动范围及可核对的验证信息。'; return 0;
    },
    getBatchReviewModel:()=>async ({prompt}:{prompt:string})=>{
      const sha=prompt.match(/"candidateSha"\s*:\s*"([a-f0-9]{40})"/)?.[1]; assert.ok(sha); reviewed.push(sha);
      const reason=(taskId:string)=>({message:'基于候选差异和测试记录',evidenceIds:['diff','check:test'],taskIds:[taskId],criterionIds:[`${taskId}:1`]});
      return JSON.stringify({verdict:reviewed.length===1?'NEEDS_REWORK':'PASS',candidateSha:sha,reasons:reviewed.length===1?[reason('api')]:['api','docs'].map(reason)});
    },
  });
  const plan=await f.orchestrator.proposeExecutionPlan({sessionId:f.session.id,planMarkdown:'协作实施',proposedTasks:[task('api'),task('docs')]});
  await f.orchestrator.approvePlan(f.session.id,{planId:plan.planId});
  const report=await f.report();
  assert.match(report.content,/主控验收通过，已合入/);
  assert.deepEqual([calls.get('api'),calls.get('docs')],[2,1]);
  assert.equal(new Set(reviewed).size,2);
});

test('Claude 复核只接受本工作区明确授权，撤销后不再发送候选', async t => {
  const f = fixture(t);
  const cli = agent('claude');
  let calls = 0;
  Object.assign(f.orchestrator, {
    getAgents: () => [cli],
    tryRunCliPlanner: async (member: AgentInfo, prompt: string, cwd: string, _level: string, _model: unknown, _session: unknown, hooks: {toolFree:boolean; systemPrompt:string}) => {
      assert.equal(member.id, 'claude');
      assert.notEqual(cwd, f.root);
      assert.equal(hooks.toolFree, true);
      assert.equal(hooks.systemPrompt, 'instructions');
      assert.equal(prompt, 'candidate');
      calls++;
      return 'review';
    },
  });
  const choose = () => f.orchestrator['getBatchReviewModel']({} as never, {
    supervisorId:'claude', workspaceKey:f.root, policy:f.repo.getModelRoutingPolicy(),
  } as never);
  const request = {system:'instructions', prompt:'candidate', signal:new AbortController().signal};
  assert.equal(choose(), undefined);
  f.repo.saveModelRoutingPolicy({cliReviewByWorkspace:{[f.root]:true}});
  const review = choose();
  assert.ok(review);
  assert.equal(await review(request), 'review');
  f.repo.saveModelRoutingPolicy({cliReviewByWorkspace:{}});
  await assert.rejects(review(request));
  assert.equal(calls,1);
});

test('合成仓库中 Codex 返回文本，Claude 复核候选后合入', {skip: !process.env.AGENT_TEST_CLAUDE_PATH || !process.env.AGENT_TEST_CODEX_PATH}, async t => {
  const home = process.env.HOME!;
  const f = fixture(t, 'claude');
  const tempHome = process.env.HOME!;
  const cli = {...agent('claude'), isSupervisor:true, executablePath:process.env.AGENT_TEST_CLAUDE_PATH!};
  const planner = f.orchestrator['tryRunCliPlanner'].bind(f.orchestrator);
  f.repo.saveModelRoutingPolicy({approvedVerificationChecksByWorkspace:{[f.root]:['test']},cliReviewByWorkspace:{[f.root]:true}});
  Object.assign(f.orchestrator, {
    getAgents: () => [agent('worker1'),cli],
    tryRunCliPlanner: async (...args: Parameters<typeof planner>) => {
      process.env.HOME = home;
      try { return await planner(...args); } finally { process.env.HOME = tempHome; }
    },
    executeCliWorker: async (runtime:{assistantOutput:string}, _a:AgentInfo, _th:unknown, dir:string) => {
      const output = execFileSync(process.env.AGENT_TEST_CODEX_PATH!, ['exec','--ephemeral','--sandbox','read-only','--skip-git-repo-check','--ignore-user-config','Output only the literal text HELLO_API. Do not use tools.'], {cwd:dir, env:{...process.env,HOME:home},encoding:'utf8',timeout:60000,stdio:['ignore','pipe','ignore']}).trim();
      assert.equal(output,'HELLO_API');
      writeFileSync(path.join(dir,'api.txt'),output+'\n');
      runtime.assistantOutput='已生成 api.txt，内容为 HELLO_API。'; return 0;
    },
  });
  const plan=await f.orchestrator.proposeExecutionPlan({sessionId:f.session.id,planMarkdown:'写入 api.txt',proposedTasks:[{...task('api'),executionSpec:'在 api.txt 写入 HELLO_API',acceptanceCriteria:['api.txt 包含 HELLO_API']}]});
  await f.orchestrator.approvePlan(f.session.id,{planId:plan.planId});
  assert.match((await f.report()).content,/主控验收通过，已合入/);
  assert.equal(git(f.root,'show','HEAD:api.txt'),'HELLO_API');
});
