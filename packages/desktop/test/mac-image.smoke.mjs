import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import test from 'node:test';
import * as mac from '../scripts/package-mac.mjs';
import { temporary, put, tinyApp } from './mac-fixture.mjs';

test('临时 DMG 只读挂载后执行隔离安装，成功和拒绝旧版本后均卸载并清理', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = temporary(t);
  const app = join(dir, 'AgentFlagship.app');
  const dmg = join(dir, 'fixture.dmg');
  const local = join(dir, 'database.js');
  tinyApp(app);
  const source = fs.readFileSync(new URL('../../kernel/src/db/database.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  put(local, outputText);
  put(join(app, 'Contents/Resources/kernel/dist/db/database.js'), outputText);
  put(join(app, 'Contents/Resources/kernel/package.json'), '{"type":"module","version":"1.3.0"}');
  mac.signApp(app);
  execFileSync('hdiutil', ['create', '-srcfolder', app, '-format', 'UDZO', '-volname', 'AgentFlagship Test', dmg]);
  const before = fs.readdirSync(dir);
  await mac.verifyImage(dmg, '1.3.0', local);
  assert.deepEqual(fs.readdirSync(dir), before);
  await assert.rejects(mac.verifyImage(dmg, '1.3.0', local, 'abcdef1'), /镜像提交/);
  await assert.rejects(mac.verifyImage(dmg, '1.2.0', local), /版本/);
  assert.deepEqual(fs.readdirSync(dir), before);
});
