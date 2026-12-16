import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, statSync } from 'node:fs';
import { checkLinks } from './release.mjs';

const root = new URL('../', import.meta.url);
const read = name => readFileSync(new URL(name, root), 'utf8');
const {version} = JSON.parse(read('package.json'));
for (const name of ['README.md', 'README.en.md']) {
  test(name + ': versioned downloads, media and install guidance', () => {
    const text = read(name);
    checkLinks(text, version);
    const expected = [...new Set(text.match(/AgentFlagship-[\d.]+-arm64\.dmg/g))];
    assert.deepEqual(expected, ['AgentFlagship-' + version + '-arm64.dmg']);
    for (const part of ['shasum -a 256 -c SHA256SUMS', 'xattr -dr com.apple.quarantine /Applications/AgentFlagship.app',
      './docs/media/workstation.png', './docs/media/dispatch.gif', './LICENSE', './CONTRIBUTING.md', './SECURITY.md']) {
      assert.ok(text.includes(part), name + ' missing ' + part);
    }
    for (const [, relative] of text.matchAll(/\]\((\.\/[^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(statSync(new URL(relative, root)).size > 0, relative);
    }
  });
}

test('README media are real local assets, not LFS placeholders', () => {
  const gif = readFileSync(new URL('docs/media/dispatch.gif', root));
  const png = readFileSync(new URL('docs/media/workstation.png', root));
  assert.equal(gif.subarray(0,6).toString(), 'GIF89a');
  assert.ok(gif.includes('NETSCAPE2.0') && gif.length < 5 * 1024 * 1024);
  assert.equal(png.subarray(0,8).toString('hex'), '89504e470d0a1a0a');
  assert.ok(png.readUInt32BE(16) >= 1000);
});
