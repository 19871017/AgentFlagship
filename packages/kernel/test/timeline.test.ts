import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { initDatabase } from '../src/db/database.js';
import { KernelRepository } from '../src/db/repository.js';
import { carryStreams, liveWindow, restoreWindow } from '../../ui/src/utils/timeline.js';
import type { ChatMessage } from '@agent-office/shared';

function fixture(t: TestContext) {
  const db = initDatabase(':memory:');
  t.after(() => db.close());
  const repo = new KernelRepository(db);
  const id = repo.createSession({}, '/fixture', 'lead').id;
  const add = (content: string, extra: Partial<ChatMessage> = {}) => repo.addMessage({
    content, sessionId: id, senderId: 'user', type: 'USER_TEXT', timestamp: 42, attachments: [], ...extra,
  });
  return { repo, id, add };
}

test('cursor pages cover equal timestamps in both directions without hydrating legacy history', t => {
  const { repo, id, add } = fixture(t);
  assert.equal(repo.timeline(id)?.history.total, 0);
  const expected = Array.from({length: 207}, (_, i) => add(String(i)).id);
  add('内部卡片', { type: 'THREAD_CARD' });
  add('触发第 2 次返工', { type: 'SYSTEM_EVENT' });
  add('未通过质检', { type: 'SYSTEM_EVENT' });
  assert.equal(repo.getSessionDetail(id)?.messages.length, 210);
  repo.listMessagesBySession = () => { throw new Error('unexpected full read'); };
  const tail = repo.getSessionDetail(id, {})!.history!;
  assert.equal(tail.total, 207);
  const mid = repo.timeline(id, { before: tail.ids[0] })!.history;
  const first = repo.timeline(id, { before: mid.ids[0] })!.history;
  assert.deepEqual([first.start, mid.start, tail.start], [0, 7, 107]);
  assert.deepEqual([...first.ids, ...mid.ids, ...tail.ids], expected);
  assert.deepEqual(repo.timeline(id, { after: first.ids.at(-1) })!.history, mid);
  assert.deepEqual(repo.timeline(id, { after: mid.ids.at(-1) })!.history, tail);
});

test('foreign cursor is rejected, deleted reading anchor falls back to latest', t => {
  const { repo, id, add } = fixture(t);
  const other = repo.createSession({}, '/other', 'lead');
  const foreign = add('other', {sessionId: other.id});
  const anchor = add('old');
  add('new');
  assert.equal(repo.timeline(id, { before: foreign.id }), null);
  assert.equal(repo.timeline(id, { after: foreign.id }), null);
  assert.equal(repo.timeline(id, { end: anchor.id })!.history.total, 2);
  repo.deleteMessage(anchor.id);
  assert.deepEqual(repo.timeline(id, { end: anchor.id }), repo.timeline(id));
});

test('pending approval outside a page is unique and released when resolved; replan is session-scoped', t => {
  const { repo, id, add } = fixture(t);
  const goal = add('exact original');
  const plan = { planId:'plan', runId:'run', originMessageId:goal.id, planMarkdown:'task',
    status:'PENDING' as const, revisionCount:0, proposedTasks:[] };
  const card = add('task', {type:'PLAN_APPROVAL_CARD', planPayload:plan});
  for (let i = 0; i < 101; i++) add('m');
  const page = repo.timeline(id)!;
  assert.equal(page.messages.length, 101);
  assert.equal(page.messages[0].id, card.id);
  const earlier = repo.timeline(id, {before:page.history.ids[0]})!;
  assert.equal(earlier.messages.filter(m=>m.id===card.id).length, 1);
  assert.equal(repo.originalInstruction(id,'run'), goal.content);
  const other = repo.createSession({}, '/other', 'lead');
  add('other', {sessionId: other.id, type:'PLAN_APPROVAL_CARD', planPayload:plan});
  assert.equal(repo.originalInstruction(other.id,'run'), null);
  repo.updateMessage(card.id, {planPayload:{...plan, status:'APPROVED'}});
  assert.equal(repo.timeline(id)!.messages.length, 100);
});

test('changed text, new rows and deleted IDs reconstruct the exact new order', t => {
  const {repo,id,add} = fixture(t);
  const a=add('a'), b=add('b'); add('c');
  const old=repo.timeline(id)!;
  repo.updateMessage(a.id,{content:'edited'}); repo.deleteMessage(b.id); add('d');
  const next=repo.timeline(id)!;
  const diff=next.messages.filter(m=>old.history.versions[m.id]!==next.history.versions[m.id]);
  assert.deepEqual(diff.map(m=>m.content),['edited','d']);
  assert.deepEqual(restoreWindow(old.messages,diff,next.history.ids),next.messages);
  assert.equal(restoreWindow([],diff,next.history.ids),null);
});

test('live additions are bounded; browsing an older page does not jump to the tail', t => {
  const {repo,id,add}=fixture(t);
  for(let i=0;i<200;i++) add('m');
  const last=repo.timeline(id)!;
  const old=repo.timeline(id,{before:last.history.ids[0]})!;
  const row=add('new');
  const live=liveWindow(last,row,true);
  assert.deepEqual(live.history!.ids,repo.timeline(id)!.history.ids);
  assert.equal(live.messages.length,100);
  assert.equal(Object.keys(live.history!.versions).length,99);
  const reading=liveWindow(old,row,true);
  assert.equal(reading.history!.total,201);
  assert.deepEqual(reading.messages,old.messages);
});

test('active text streams survive page changes and invalidate stored fingerprints', t => {
  const {repo,id,add}=fixture(t);
  const row=add('saved');
  const active={...row,content:'live',streaming:true};
  const page=repo.timeline(id)!;
  const carried=carryStreams([active],page.messages,page.history);
  assert.deepEqual(carried.messages,[active]);
  assert.deepEqual(carried.history.versions,{});
  assert.deepEqual(carryStreams([active],[],page.history).messages,[active]);
});

test('characterization: nested rollback preserves outer timeline, cursor and version identity', t => {
  const {repo, id, add} = fixture(t);
  const first = add('before');
  const snapshot = repo.timeline(id)!;
  repo.atomicRun(() => {
    add('outer');
    assert.throws(() => repo.atomicRun(() => {
      repo.updateMessage(first.id, {content:'hidden edit'});
      add('hidden insert');
      throw new Error('rollback inner');
    }), /rollback inner/);
    add('after');
  });
  const next = repo.timeline(id)!;
  assert.deepEqual(next.messages.map(m => m.content), ['before','outer','after']);
  assert.equal(next.history.versions[first.id], snapshot.history.versions[first.id]);
  assert.deepEqual(repo.timeline(id, {before:next.history.ids[1]})!.history.ids, [first.id]);
  assert.throws(() => repo.atomicRun(() => {
    repo.atomicRun(() => { add('inner commit'); });
    throw new Error('rollback outer');
  }), /rollback outer/);
  assert.deepEqual(repo.timeline(id), next);
});
