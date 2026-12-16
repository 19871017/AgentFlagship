import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentInfo, MemberProfile, ProposedTask, DispatchChoice } from '@agent-office/shared';
import { previewDispatch, resolveDispatch } from '../src/supervisor/dispatch-advice.js';
import { projectInsights } from '../src/supervisor/project-insights.js';
import { KernelRepository } from '../src/db/repository.js';
import { initDatabase } from '../src/db/database.js';
import { Orchestrator, type OrchestratorDeps } from '../src/supervisor/orchestrator.js';

const agent=(id:string)=>({id,installed:true,kind:'cli',status:'IDLE',executablePath:'/fixture'} as AgentInfo);
const profile=(member:string,first:number,tasks=5):MemberProfile=>({member,first,tasks,role:'implement',returned:first,retried:0,timed:0,medianMs:null});
const task:ProposedTask={id:'api',agentId:'codex',targetFiles:['a'],title:'api',role:'implement',executionSpec:'write a',writeScope:['a']};
const members=[agent('codex'),agent('gemini')];
const propose=(...rows:MemberProfile[])=>previewDispatch(['current'],[task],members,rows);
const accept:DispatchChoice={taskId:task.id,action:'accept',member:'codex'};

test('推荐 · 5 项和 80% 是下限，不把其他角色的高分混入',()=>{
  assert.equal(propose(profile('codex',4,4)).hints[0].suggested,undefined);
  assert.equal(propose(profile('codex',3)).hints[0].suggested,undefined);
  assert.equal(propose(profile('codex',4),{...profile('gemini',5),role:'docs'}).hints[0].suggested,'codex');
  assert.equal(previewDispatch([],[{...task,role:undefined}],members,[profile('codex',5)]).hints[0].suggested,undefined);
});
test('推荐 · 平分或领先不足 10 个百分点时不推荐，恰好达标可推荐',()=>{
  for (const first of [19,20]) assert.equal(propose(profile('codex',5),profile('gemini',first,20)).hints[0].suggested,undefined);
  assert.equal(propose(profile('codex',5),profile('gemini',9,10)).hints[0].suggested,'codex');
});
test('推荐 · 排除主控、繁忙、缺适配、非 CLI 和额度耗尽的高分成员',()=>{
  for(const patch of [{isSupervisor:true},{installed:false},{status:'BUSY'},{executablePath:''},{kind:'api'},
    {quota:{remainingTokens:0}},{quota:{remainingPercent:0}},{id:'unknown'}]) {
    const a={...agent('codex'),...patch} as AgentInfo;
    assert.deepEqual(previewDispatch([],[task],[a],[profile(a.id,5)]).hints[0].candidates,[]);
  }
});
test('推荐 · 证据、项目或候选发生变化，旧选择不能继续',()=>{
  const p=propose(profile('codex',5));
  for(const updated of [propose(profile('codex',4)),previewDispatch(['other'],[task],members,[profile('codex',5)]),
    previewDispatch(['current'],[task],members.slice(0,1),[profile('codex',5)])]){
    assert.throws(()=>resolveDispatch(updated,{stamp:p.stamp,choices:[accept]}),/变化/);
  }
});
test('推荐 · 只接受有效操作，拒绝重复、未知、冒用采纳和不可选成员',()=>{
  const p=previewDispatch([],[task,{...task,id:'b'}],members,[profile('codex',5)]);
  const resolve=(...choices:DispatchChoice[])=>resolveDispatch(p,{stamp:p.stamp,choices});
  for(const item of [{taskId:'none'},{member:'gemini'},{action:'change',member:'claude'},{action:'change'},
    {action:'decline'},{action:'invalid'}]) assert.throws(()=>resolve({...accept,...item} as DispatchChoice));
  assert.throws(()=>resolve(accept,accept));
  assert.throws(()=>resolve());
  assert.equal(resolve({taskId:'api',action:'decline'})[0].member,undefined);
  assert.equal(resolve({...accept,action:'change',member:'gemini'})[0].member,'gemini');
});

for (const action of ['accept','decline','change'] as const) test('推荐 · SQLite 审批原子保存、去重和实际归属：'+action,async t=>{
  const db=initDatabase(':memory:'); t.after(()=>db.close());
  const repo=new KernelRepository(db);
  const session=repo.createSession({},'/fixture-project','claude');
  const sid=session.id;
  const orchestrator=new Orchestrator({repo,broadcast() {}} as unknown as OrchestratorDeps);
  let starts=0;
  Object.assign(orchestrator,{getAgents:()=>members,dispatchProposedTasks:async()=>{starts++;}});
  const base={workspace:session.workspacePath,sessionId:sid,threadIds:['one'],goal:'test',phase:'BLOCKED',settled:true,
    tasks:[task],taskThreads:{api:'one'},attempts:[{taskId:'api',threadId:'one',agentId:'codex',id:'a',input:'x',dependencies:{},
      path:'x',branch:'x',startedAt:1,exitedAt:2,exitCode:0,receipt:'PASSED',after:'a'.repeat(40)}]};
  for(let i=0;i<5;i++) repo.saveManagedRun('prior-'+i,base);
  const msg=repo.persistPlanMessage({sessionId:sid,supervisorId:'claude',supervisorName:'main',
    plan:{planId:'p',status:'PENDING',revisionCount:0,planMarkdown:'demo',proposedTasks:[task]}})!;
  const p=orchestrator.dispatchPreview(sid,'p');
  assert.equal(p.hints[0].suggested,'codex');
  const member=action==='accept'?'codex':action==='change'?'gemini':undefined;
  const request={planId:'p',messageId:msg.id,revisionCount:0,dispatchSelection:{stamp:p.stamp,choices:[{taskId:'api',action,member}]}};
  await assert.rejects(orchestrator.approvePlan(sid,{...request,editedTasks:[task]}),/单独确认/);
  await assert.rejects(orchestrator.approvePlan(sid,{...request,revisionCount:1}),/版本/);
  repo.saveManagedRun('new',base);
  await assert.rejects(orchestrator.approvePlan(sid,request),/变化/);
  assert.equal(repo.getManagedRun('run_p'),null);
  assert.equal(starts,0);
  request.dispatchSelection.stamp=orchestrator.dispatchPreview(sid,'p').stamp;
  await orchestrator.approvePlan(sid,request);
  await orchestrator.approvePlan(sid,request);
  assert.equal(starts,1);
  const snapshot=repo.getManagedRun('run_p')!;
  assert.equal(snapshot.lockedAgentIds?.api,member);
  assert.equal(snapshot.dispatchDecisions?.[0].first,6);
  assert.deepEqual(snapshot.dispatchDecisions,repo.getMessageById(msg.id)?.planPayload?.dispatchDecisions);
  const totals=()=>projectInsights(session.workspacePath,repo.listSessions(),repo.listManagedRuns()).decisions;
  assert.equal(totals().pending,member?1:0);
  repo.saveManagedRun('run_p',base);
  assert.equal(totals().followed,action==='accept'?1:0);
  assert.equal(totals().diverged,action==='change'?1:0);
  assert.equal(totals().declined,action==='decline'?1:0);
});
