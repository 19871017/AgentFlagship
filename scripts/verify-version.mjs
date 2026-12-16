import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

// Supported packaging versions: X.Y.Z and X.Y.Z-(alpha|beta|rc).N.
export function buildChannel(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(?:alpha|beta|rc)\.(?:0|[1-9]\d*))?$/.exec(version);
  assert.ok(match, '无法识别构建版本：' + version);
  return match[4] ? 'dev' : 'stable';
}

export function verifyVersion(root = fileURLToPath(new URL('../', import.meta.url))) {
  const read = file => readFileSync(resolve(root, file), 'utf8');
  const { version } = JSON.parse(read('package.json'));
  const channel = buildChannel(version);
  for (const name of ['desktop', 'kernel', 'shared', 'ui']) {
    const file = 'packages/' + name + '/package.json';
    assert.equal(JSON.parse(read(file)).version, version, file + ' 版本与根包不一致');
  }
  const notes = 'docs/releases/v' + version + '.md';
  const heading = '# AgentFlagship · v' + version;
  const readme = read('README.md');
  const latest = read('CHANGELOG.md').split(/^## (?=\[)/m)[1];
  assert.ok(latest?.startsWith('[' + version + '] '), '最新变更记录与根包不一致');
  assert.ok(latest.includes('](./' + notes + ')'), '最新变更记录缺少版本说明链接');
  assert.ok(readme.startsWith(heading + ' ') && readme.includes('](./' + notes + ')'), 'README 版本或链接不一致');
  assert.ok(read(notes).startsWith('# AgentFlagship v' + version + ' '), '版本说明标题不一致');
  console.log('Version verified:', version, channel, '5 packages + README + CHANGELOG + release notes');
  return { version, channel };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) verifyVersion();
