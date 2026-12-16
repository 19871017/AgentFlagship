import test from 'node:test';
import assert from 'node:assert/strict';
import type { ManagedRunSnapshot as Snapshot } from '../src/db/repository.js';
import { projectInsights } from '../src/supervisor/project-insights.js';

const workspace = '/private/only-here';
const sessions = ['s1','s2'].map(id => ({id,workspacePath:workspace}));
const after = 'a'.repeat(40), input = 'b'.repeat(40);
function sample(runId='private-run',agent='codex'): Snapshot {
  const tasks = (['implement','docs'] as const).map(id => ({id,role:id,agentId:'planned',title:'private-title',executionSpec:'private-spec',targetFiles:[]}));
  return {schemaVersion:1,runId,revision:1,sessionId:'s1',workspace,workspaceKey:workspace,threadIds:['implement','docs'],
    phase:'PUBLISHED',settled:true,goal:'private-goal',tasks,originalSha:input,candidateSha:after,publishIntent:after,
    review:{sha:after,checks:['test'],passed:true,reasons:['private-note']},
    policy:{approvedVerificationChecksByWorkspace:{[workspace]:['test']}} as Snapshot['policy'],
    taskThreads:{implement:'implement',docs:'docs'},attempts:tasks.map(({id},i)=>({
      id,taskId:id,threadId:id,agentId:i?agent:'codex',input,after,path:workspace,branch:'private-branch',dependencies:{},
      startedAt:100+i*50,exitedAt:200+i*50,exitCode:0,receipt:'PASSED',
    }))};
}
const read = (...rows:Snapshot[]) => projectInsights(workspace,sessions,rows);

test('实绩 · 只读同项目存续会话，原项目切换、孤立记录和空路径均隔离',()=>{
  const s = sample();
  const result = read(s,{...sample('two'),sessionId:'s2'}, {...sample('three'),sessionId:'orphan'},
    {...sample('four'),workspaceKey:'/different'});
  assert.equal(result.single.runs,2);
  assert.equal(projectInsights('',sessions,[s]).single.runs,0);
  assert.deepEqual(result.excluded,{unfinished:0,incomplete:0,handoff:0});
});
test('实绩 · 续做只看最新修订，待合入和已合入分别计数',()=>{
  const a = sample(), b = {...a,revision:2,phase:'REVIEWED'};
  const result = read(b,a,b);
  assert.equal(result.single.runs,1);
  assert.equal(result.single.passed,1);
  assert.equal(result.single.merged,0);
  assert.equal(result.recent[0].outcome,'passed');
});
test('实绩 · 相同任务组合忽略任务顺序，执行耗时不累加重叠区间',()=>{
  const b = sample('two','gemini'); b.tasks!.reverse();
  const r = read(sample(),b);
  assert.equal(r.matched.length,1);
  assert.equal(r.matched[0].team.medianMs,150);
  assert.equal(r.single.merged,1);
  assert.equal(r.profiles.find(p=>p.member==='gemini')?.role,'docs');
  b.tasks![0].role='verify';
  assert.equal(read(sample(),b).matched.length,0);
  b.tasks![0].role=undefined;
  assert.equal(read(b).matched.length,0);
});
test('实绩 · 多轮返工仍是一项任务，不记为一次回传',()=>{
  const s=sample();
  s.attempts!.unshift({...s.attempts![0],id:'old',startedAt:1,exitedAt:70,invalidated:true});
  const r=read(s);
  assert.equal(r.single.retried,1);
  assert.deepEqual(r.profiles.find(p=>p.role==='implement'),{
    member:'codex',role:'implement',tasks:1,first:0,returned:1,retried:1,medianMs:199,timed:1,
  });
});
test('实绩 · 任务有效回传不代表批次通过，失败与待返工留在分母',()=>{
  const s=sample();s.phase='BLOCKED';s.attempts![1].exitCode=1;
  const r=read(s,{...sample('rework'),phase:'NEEDS_REWORK'});
  assert.equal(r.single.passed,0);
  assert.equal(r.single.runs,2);
  assert.equal(r.profiles.find(p=>p.role==='docs')?.returned,1);
  assert.deepEqual(r.recent.map(x=>x.outcome),['blocked','rework']);
});
test('实绩 · 同任务换人、未结算、取消、无改动与缺证据不参与比较',()=>{
  const s=sample();s.attempts!.unshift({...s.attempts![0],id:'old',agentId:'claude'});
  const r=read(s,{...sample('active'),settled:false},{...sample('cancel'),cancelled:true},
    {...sample('no'),phase:'NO_CHANGES'}, {...sample('missing'),attempts:[]},
    {...sample('stale'),candidateSha:input},{...sample('legacy'),schemaVersion:undefined});
  assert.deepEqual(r.excluded,{unfinished:3,incomplete:3,handoff:1});
  assert.equal(r.single.runs+r.team.runs,0);
});
test('实绩 · 重复尝试标识、错线程、缺退出证据和损坏的旧数据不污染其他批次',()=>{
  const a=sample('a'), b=sample('b'), c=sample('c'), d=sample('d');
  a.attempts![0].id='docs'; b.attempts![1].threadId='wrong'; c.attempts![0].exitedAt=undefined;
  d.tasks![0]=null as never;
  const r=read(a,b,c,d,sample());
  assert.equal(r.excluded.incomplete,4);
  assert.equal(r.single.runs,1);
});
test('实绩 · 计时缺失不填零，最近记录至多十条并按实际退出时间排序',()=>{
  const s=sample();s.attempts![0].startedAt=999;
  const rows=Array.from({length:12},(_,i)=>sample('r'+i));
  rows[5].attempts![0].exitedAt=500; rows[5].phase='BLOCKED';
  const r=read(s,...rows);
  assert.equal(r.single.timed,12);
  assert.equal(r.single.runs,13);
  assert.equal(r.recent.length,10);
  assert.equal(r.recent[0].outcome,'blocked');
  assert.equal(read(s).single.medianMs,null);
});
test('实绩 · 仅导出受控字段，非内置成员、角色和原始文本不泄露',()=>{
  const s=sample('private-run','private-agent');
  s.tasks![0].role='private-role' as never;
  const result=read(s);
  assert.doesNotMatch(JSON.stringify(result),/private|planned|aaaaaa|bbbbbb|s1/);
  assert.equal(result.team.runs,1);
  assert.ok(result.profiles.some(p=>p.member==='other'));
  assert.ok(result.profiles.some(p=>p.role==='other'));
});
