import test from 'node:test';
import assert from 'node:assert/strict';
import { PtyManager } from '../src/pty/pty-manager.js';

test('请求停止后仍能收到对应的真实退出回执', {timeout:5000}, async () => {
  const pool = new PtyManager();
  const exit = Promise.withResolvers<void>();
  const handle = await pool.spawnProcess({command:process.execPath,args:['-e','setInterval(()=>{},1000)'],
    cwd:process.cwd(), onData(){}, onExit(){}, onClosed:()=>exit.resolve()});
  assert.ok(pool.kill(handle.id));
  await exit.promise;
});
