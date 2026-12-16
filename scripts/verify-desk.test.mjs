import assert from 'node:assert/strict';
import test from 'node:test';
import { deskSignals } from '../packages/ui/src/utils/deskSignals.ts';
const card=(id,status='PENDING')=>({id,sessionId:'s',type:'PLAN_APPROVAL_CARD',planPayload:{planId:id,status,proposedTasks:[{id:'t'}]}});
const thread={id:'t',sessionId:'s',agentId:'code',title:'接口',runId:'run-1',status:'RUNNING'};
const receipt={sessionId:'s',runId:'run-1',attention:true,reason:'MISSING_DEPENDENCY',revision:2};
const view=(messages=[],threads=[],rows=[],connected=true)=>deskSignals('s',messages,threads,rows,connected);

test('desk: session scoped, one approval per plan, no phantom approvals after confirmation',()=>{
  const result=view([card('a'),card('a'),card('b','APPROVED'),{...card('x'),sessionId:'other'}],
    [{...thread,sessionId:'other'}],[{...receipt,sessionId:'other'}]);
  assert.deepEqual(result.actions.map(a=>a.messageId),['a']);
  assert.equal(result.actions[0].type,'approval');
  assert.equal(view([card('a','CANCELLED')]).actions.length,0);
});
test('desk: a returned worker is not a merge; receipt directs the correct project and run',()=>{
  const done={...thread,status:'DONE'};
  const result=view([],[done],[receipt]);
  assert.equal(result.byThread.get('t').label,'缺少依赖');
  assert.equal(result.actions[0].runId,'run-1');
  assert.equal(result.actions[0].type,'receipt');
  assert.equal(view([],[done],[{...receipt,reason:'AWAITING_MERGE'}]).byThread.get('t').label,'待合入');
  assert.equal(view([],[done],[{...receipt,attention:false,reason:'MERGED'}]).byThread.get('t').label,'已合入');
  assert.equal(view([],[done],[]).byThread.get('t').label,'已回传');
});
test('desk: failed thread opens logs, a queued dependency stays pending and a disconnected view cannot act',()=>{
  const result=view([],[{...thread,status:'FAILED'},{...thread,id:'p',status:'PENDING'}]);
  assert.equal(result.actions[0].threadId,'t');
  assert.equal(result.actions[0].type,'thread');
  assert.equal(result.byThread.get('p').label,'排队中');
  const offline=view([card('a')],[thread],[receipt],false);
  assert.equal(offline.actions.length,0);assert.equal(offline.byThread.get('t').label,'离线快照');
});
test('desk: every waiting plan can be selected, multiple workers do not duplicate the run action',()=>{
  const r=view([card('a'),card('b')],[thread,{...thread,id:'b'}],[receipt]);
  assert.equal(r.actions.length,3);assert.equal(r.actions.filter(a=>a.type==='receipt').length,1);
  assert.equal(view([],[thread],[{...receipt,runId:'other'}]).byThread.get('t').label,'执行中');
});

test('desk: latest plan card and highest receipt revision supersede stale actions',()=>{
  const settled={...card('a','APPROVED'),type:'SUPERVISOR_PLAN',id:'new'};
  const merged={...receipt,attention:false,revision:3,reason:'MERGED'};
  const r=view([card('a'),settled],[thread],[merged,receipt]);
  assert.deepEqual(r.actions,[]);
  assert.equal(r.byThread.get('t').label,'已合入');
  const failed=view([],[{...thread,status:'FAILED'}],[receipt]);
  assert.equal(failed.byThread.get('t').action.type,'thread');
  assert.equal(failed.actions.filter(a=>a.type==='receipt').length,1);
});
