import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForReadyTasks } from '../src/supervisor/task-graph.js';

test('failed prerequisites block only their dependants; completed prereqs release their tasks', () => {
  const tasks = [
    {id: 'api', dependsOn: []}, {id: 'ui', dependsOn: []},
    {id: 'verify', dependsOn: ['api','ui']}, {id: 'docs', dependsOn: []},
  ];
  const states = new Map([['api', 'done'], ['ui', 'running'], ['verify', 'pending'], ['docs', 'pending']] as const);
  assert.deepEqual(waitForReadyTasks(tasks, states), { ready: ['docs'], blocked: [] });
  states.set('ui', 'failed');
  assert.deepEqual(waitForReadyTasks(tasks, states), { ready: ['docs'], blocked: ['verify'] });
  states.set('ui', 'done');
  assert.deepEqual(waitForReadyTasks(tasks, states), { ready: ['verify','docs'], blocked: [] });
});
