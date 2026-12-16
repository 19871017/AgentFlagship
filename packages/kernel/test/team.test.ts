import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentInfo, MemberProfile, TeamTemplate } from '@agent-office/shared';
import { previewDispatch } from '../src/supervisor/dispatch-advice.js';
import { confirmTeam, parseTeam, previewTeam, teamCatalog, type TeamContext } from '../src/supervisor/team.js';
import { lab, task, waitFor } from './support/delivery-lab.js';

const agents = ['claude','codex','gemini'].map((id):AgentInfo=>({id,isSupervisor:id==='claude',installed:true,
  kind:'cli',name:id,displayName:id,status:'IDLE',progress:0,modelId:'local',executablePath:'/fixture/'+id}));
const tasks=[task('code'),{...task('guide'),role:'docs' as const}];
function context(n=4): TeamContext {
  const sample:MemberProfile={role:'implement',member:'codex',tasks:n,first:n,returned:n,retried:0,timed:0,medianMs:null};
  return {tasks,dispatch:previewDispatch(['session','repo','card','revision'],tasks,agents,[sample]),
    checks:['test','typecheck','build'],reviewer:'claude',reviewReady:true,concurrency:3};
}
const get=(i:number)=>teamCatalog(context()).builtins[i].template!;

test('three portable team presets round-trip, without project paths, history or credentials',()=>{
  for(const i of [0,1,2]) {
    const team=get(i); const raw=JSON.stringify(team);
    assert.deepEqual(parseTeam(JSON.parse(raw)),team);
    assert.doesNotMatch(raw,/fixture|workspace|session|samples|token|key|stamp/);
    const preview=previewTeam(context(),team);
    assert.equal(preview.assignments.length,2);
    assert.equal(preview.reviewer,'claude');
    assert.deepEqual(preview.required,['test','typecheck','build']);
    assert.equal(new Set(preview.assignments.map(a=>a.member)).size,i===2?2:1);
    assert.ok(preview.assignments.every(a=>!a.recommended));
  }
});

test('recommendations require same-role project evidence, not a built-in name or imported scores',()=>{
  const preview=previewTeam(context(5),get(2));
  assert.deepEqual(preview.assignments.map(a=>[a.member,a.role,a.tasks,a.recommended]),
    [['codex','implement',5,true],['gemini','docs',0,false]]);
  const team=get(2); team.members[0].roles=['docs'];team.members[1].roles=['implement'];
  assert.deepEqual(previewTeam(context(5),team).assignments.map(a=>a.member),['gemini','codex']);
  assert.equal(previewTeam({...context(),concurrency:1},team).warnings.length,1);
});

test('malformed, unknown, duplicate and capability-expanding imports fail with a reason',()=>{
  const t=get(0);
  for (const value of [null,{},[],{...t,name:'\n<test>'},{...t,schema:'v2'},{...t,command:'run'},
    {...t,acceptance:{independent:false,checks:['test']}},{...t,acceptance:{independent:true,checks:['cmd']}},
    {...t,members:[{id:'codex',roles:['hack']}]},{...t,members:[{id:'missing',roles:['docs']}]},
    {...t,members:[t.members[0],t.members[0]]},{...t,members:[{id:'codex',roles:['docs','docs']}]},
    {...t,mode:'parallel'},{...t,routing:'override'},{...t,stamp:'imported'}]) assert.throws(()=>parseTeam(value),/无效|不能|重复|需|适配/);
});

test('missing role, unavailable member, self-review, lost check approval and stale preview block dispatch',()=>{
  const t=get(0);const c=context();
  const one=(id:string):TeamTemplate=>({...t,members:[{id,roles:['implement','docs']}]});
  assert.throws(()=>previewTeam(c,one('claude')),/复核人/);
  assert.throws(()=>previewTeam(c,one('aider')),/未就绪/);
  assert.throws(()=>previewTeam(c,{...t,members:[{id:'codex',roles:['implement']}]}),/缺少匹配角色/);
  assert.throws(()=>previewTeam({...c,checks:['test']},get(1)),/typecheck/);
  assert.throws(()=>previewTeam({...c,reviewReady:false},t),/独立主控/);
  const {stamp,template}=previewTeam(c,t);
  assert.throws(()=>confirmTeam(context(5),{stamp,template}),/变化/);
  assert.throws(()=>confirmTeam({...c,checks:['test']},{stamp,template}),/变化/);
  assert.throws(()=>confirmTeam(c,{stamp,template:one('gemini')}),/变化/);
  assert.throws(()=>confirmTeam(c,{stamp,template,assignments:[]}),/预览/);
  assert.deepEqual(confirmTeam(c,{stamp,template}).template,template);
});

test('one explicit approval locks both workers, preserves existing verification, and survives restart',async t=>{
  const f=lab(t,['test','build']);
  f.repo.updateSession(f.session,{supervisorAgentId:'claude'});
  f.repo.saveModelRoutingPolicy({approvedVerificationChecksByWorkspace:{[f.dir]:['test','build']},cliReviewByWorkspace:{[f.dir]:true}});
  writeFileSync(join(f.dir,'package.json'),JSON.stringify({name:'teams',scripts:{test:'node --version',build:'node --version'}}));
  f.git('add','.'); f.git('commit','-qm','base');
  const service=f.service;
  const calls:string[]=[];
  Object.assign(service,{getAgents:()=>agents,
    async executeCliWorker(runtime:{assistantOutput:string},agent:AgentInfo,th:{title:string},cwd:string){
      calls.push(agent.id); writeFileSync(join(cwd,th.title+'.txt'),agent.id);runtime.assistantOutput='已完成交付。';return 0;
    },
    getBatchReviewModel:()=>async({prompt}:{prompt:string})=>JSON.stringify({verdict:'PASS',candidateSha:JSON.parse(prompt).candidateSha,
      reasons:tasks.map(t=>({message:'逐项验收产物与检查结果',evidenceIds:['diff','check:test','check:build'],taskIds:[t.id],criterionIds:[t.id+':1']}))}),
  });
  const plan=await service.proposeExecutionPlan({sessionId:f.session,planMarkdown:'双成员开发',proposedTasks:tasks,graphVersion:1});
  const card=f.repo.findMessageByPlanId(f.session,plan.planId)!;
  const ctx=service.teamContext(f.session,plan.planId);
  const {stamp,template}=previewTeam(ctx,teamCatalog(ctx).builtins[2].template);
  const request={planId:plan.planId,messageId:card.id,revisionCount:0,teamChoice:{stamp,template}};
  await assert.rejects(service.approvePlan(f.session,{...request,editedTasks:tasks}),/不可混用/);
  await assert.rejects(service.approvePlan(f.session,{...request,teamChoice:{stamp:'0'.repeat(64),template}}),/变化/);
  assert.equal(f.repo.listManagedRuns().length,0); assert.equal(calls.length,0);
  await Promise.all([service.approvePlan(f.session,request),service.approvePlan(f.session,request)]);
  const id='run_'+plan.planId;
  await waitFor(()=>f.repo.listMessagesBySession(f.session).find(m=>m.type==='EXECUTION_FEEDBACK'),'等待模板交付');
  const run=f.repo.getManagedRun(id)!;
  assert.equal(run.phase,'PUBLISHED',run.summary);
  assert.deepEqual(calls.sort(),['codex','gemini']);
  assert.deepEqual(run.lockedAgentIds,{code:'codex',guide:'gemini'});
  assert.deepEqual(run.team?.template,template);assert.deepEqual(run.review?.checks,['test','build']);
  assert.equal(readFileSync(join(f.dir,'guide.txt'),'utf8'),'gemini');
  await f.restart();
  assert.deepEqual(f.repo.getManagedRun(id)?.team,run.team);
  assert.deepEqual(f.repo.findMessageByPlanId(f.session,plan.planId)?.planPayload?.team,run.team);
});
