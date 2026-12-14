import assert from 'node:assert/strict';
import test from 'node:test';
import * as graph from '../src/supervisor/task-graph.js';

const task = (id: string, extra = {}) => ({ id, agentId: 'test', title: id, executionSpec: 'Implement the contract', targetFiles: [`src/${id}.ts`], writeScope: [`src/${id}.ts`], acceptanceCriteria: ['Return expected response'], dependsOn: [], role: 'implement' as const, ...extra });

test('rejects a dependency cycle, unknown dependency, and more than twelve tasks', () => {
  assert.throws(() => graph.validateTaskGraph([task('a', {dependsOn: ['b']}), task('b', {dependsOn: ['a']})]), /循环/);
  assert.throws(() => graph.validateTaskGraph([task('a', {dependsOn: ['missing']})]), /依赖/);
  assert.throws(() => graph.validateTaskGraph(Array.from({length: 13}, (_, i) => task(`t${i}`))), /12/);
});

test('rejects unsafe paths and unordered overlapping writes in a strict plan', () => {
  assert.throws(() => graph.validateTaskGraph([task('a', {writeScope: ['../private']})], {strict: true}), /范围/);
  assert.throws(() => graph.validateTaskGraph([task('a', {writeScope: ['src']}), task('b')], {strict: true}), /重叠/);
  assert.throws(() => graph.validateTaskGraph([task('a', {acceptanceCriteria: []})], {strict: true}), /验收/);
});

test('schedules independent tasks concurrently but sends unscoped legacy writes to a serial lane', () => {
  const output = graph.validateTaskGraph([task('a'), task('b'), task('c', {writeScope: undefined}), task('d')]);
  assert.deepEqual(output.map(t => t.dependsOn), [[], [], ['a', 'b'], ['c']]);
});

test('reserves three per workspace, six globally and only one per member', () => {
  const slots = new graph.ExecutionSlots();
  const releases = ['a','b','c'].map(a => slots.tryAcquire('/one', a));
  assert.ok(releases.every(Boolean));
  assert.equal(slots.tryAcquire('/one', 'd'), undefined);
  assert.equal(slots.tryAcquire('/two', 'a'), undefined);
  for (const a of ['d', 'e', 'f']) assert.ok(slots.tryAcquire('/two', a));
  assert.equal(slots.tryAcquire('/three', 'g', 6), undefined);
  releases[0]?.(); releases[0]?.();
  assert.ok(slots.tryAcquire('/three', 'g', 6));
  assert.equal(slots.tryAcquire('/four', 'h'), undefined);
});
