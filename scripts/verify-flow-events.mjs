import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowSummary, recordFlowEvent, tokenSourceLabel } from '../packages/ui/src/utils/flowEvents.ts';

const task = { sessionId: 's', runId: 'r', id: 'a', status: 'DONE' };
const threads = [task, { ...task, id: 'b', status: 'RUNNING' }, { ...task, id: 'c', status: 'PENDING', latestLine: '等待前置任务交付' }];
const handoff = { type: 'THREAD_HANDOFF', sessionId: 's', runId: 'r', fromThreadId: 'a', toThreadId: 'b', timestamp: 1 };
const review = { type: 'BATCH_REVIEW_UPDATED', sessionId: 's', runId: 'r', status: 'REVIEWING', timestamp: 2 };
test('仅展示当前轮次真实交接，并按线程区分执行与等待', () => {
  const events = [handoff, handoff, { ...handoff, runId: 'other' }, { ...handoff, sessionId: 'other' }, { ...handoff, fromThreadId: 'missing' }].reduce(recordFlowEvent, []);
  const result = flowSummary(threads, events);
  assert.equal(result.running, 1);
  assert.equal(result.waiting, 1);
  assert.deepEqual(result.handoffs, [handoff]);
  assert.deepEqual(result.reviews, []);
});
test('单个任务完成不推断批次通过，过期验收事件不能覆盖新结果', () => {
  assert.deepEqual(flowSummary([task], []).reviews, []);
  const failed = { ...review, status: 'FAILED', timestamp: 3 };
  assert.deepEqual(flowSummary([task], [review, failed, review].reduce(recordFlowEvent, [])).reviews, [failed]);
});
test('区分估算、上报、混合及历史未知来源', () => {
  assert.deepEqual(['estimated', 'api', 'cli', 'mixed', undefined].map(tokenSourceLabel), ['估算', 'API', 'CLI', '混合', '来源未知']);
});
test('任务、运行实例和去重成员独立计数', () => {
  const result = flowSummary([...threads, ...['x','x','y'].map((agentId,i)=>({...task,id:`extra${i}`,agentId,status:'RUNNING'}))], []);
  assert.deepEqual([result.total,result.running,result.members],[6,4,2]);
});
