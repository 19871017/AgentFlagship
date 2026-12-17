import test from 'node:test';
import {readFileSync} from 'node:fs';
import {verifyVersion} from './verify-version.mjs';
import assert from 'node:assert/strict';
import {checkAssets, checkRefs, checkCI, checkPairs, checkLinks} from './release.mjs';

const commit = 'a'.repeat(40), tag = 'v1.6.3';
const name = 'AgentFlagship-1.6.3-arm64.dmg';
const hashes = {[name]: 'a'.repeat(64), SHA256SUMS: 'b'.repeat(64)};
const assets = Object.entries(hashes).map(([name, h]) => ({name, state:'uploaded', digest:'sha256:' + h}));
const sample = {tag_name: tag, draft:true, prerelease:false, assets};

test('草稿资产必须完整、无重复、版本和两个摘要都正确', () => {
  checkAssets(sample,tag,true,hashes);
  for (const overrides of [{draft:false},{tag_name:'v1.2.0'},{prerelease:true},{assets:assets.slice(1)},
    {assets:[...assets,assets[0]]},{assets:[assets[0],{...assets[1],digest:'sha256:bad'}]},
    {assets:[{...assets[0],state:'new'},assets[1]]}]) {
    assert.throws(() => checkAssets({...sample,...overrides},tag,true,hashes));
  }
});

test('拒绝 main 漂移、无标签和错指的附注标签', () => {
  const main = commit+'\trefs/heads/main', ref = commit+'\trefs/tags/'+tag+'^{}';
  checkRefs(main+'\n'+ref,commit,tag);
  for (const bad of [main,ref,main+'\n0'+ref,'0'+main+'\n'+ref]) assert.throws(() => checkRefs(bad,commit,tag));
});

test('必须是同一提交的 main push CI 验证完成', () => {
  const data = {head_sha:commit,head_branch:'main',event:'push',status:'completed',conclusion:'success'};
  checkCI(data,commit);
  for (const overrides of [{head_sha:'b'.repeat(40)},{status:'queued'},{conclusion:'cancelled'},{event:'pull_request'}]) {
    assert.throws(() => checkCI({...data,...overrides},commit));
  }
});

test('一标签一公开 Release，草稿不算', () => {
  checkPairs([tag],[{...sample,draft:false}]);
  assert.throws(() => checkPairs([tag],[sample]));
  assert.throws(() => checkPairs([],[{...sample,draft:false}]));
});

test('README 必须同时指向固定版本 DMG 和 SHA256SUMS', () => {
  const text = Object.keys(hashes).map(n => '[asset](https://github.com/19871017/AgentFlagship/releases/download/'+tag+'/'+n+')').join(' ');
  checkLinks(text,'1.6.3');
  assert.throws(() => checkLinks(text,'1.6.4'));
  assert.throws(() => checkLinks(text.replace('SHA256SUMS','other'),'1.6.3'));
});

test('v2.0.0: final release notes use the same assets as the stable packages', () => {
  const { version, channel } = verifyVersion();
  assert.equal(version, '2.0.0');
  assert.equal(channel, 'stable');
  const notes = readFileSync(new URL('../docs/releases/v' + version + '.md', import.meta.url), 'utf8');
  checkLinks(notes, version);
  assert.doesNotMatch(notes, /暂停发布|尚未发布|not yet released|release candidate/i);
  assert.match(notes, /最终开源版/);
  assert.match(notes, /final open-source release/i);
});

test('readme: reject a stale or unreleased direct link even alongside a matching pair', () => {
  const pair = Object.keys(hashes).map(n => '[asset](https://github.com/19871017/AgentFlagship/releases/download/'+tag+'/'+n+')').join(' ');
  assert.throws(()=>checkLinks(pair+' '+pair.replaceAll('1.6.3','2.0.0'),'1.6.3'));
});
