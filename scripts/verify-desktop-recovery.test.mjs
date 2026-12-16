import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyEvidence } from './verify-desktop-recovery.mjs';

const script = fileURLToPath(new URL('./verify-desktop-recovery.mjs', import.meta.url));

test('没有显式选择真实模式时不启动执行器', () => {
  for (const args of [[], ['--real'], ['--real', 'unknown'], ['restart']]) {
    const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /--real/);
  }
});

function proof() {
  return {
    baseline: 'a'.repeat(40), candidateSha: 'c'.repeat(40),
    review: { sha: 'c'.repeat(40), passed: true, checks: ['test'] },
    attempts: [
      { taskId: 'api', threadId: 'a', agentId: 'codex', before: 'a'.repeat(40), after: 'b'.repeat(40), receipt: 'PASSED', exitedAt: 3, exitCode: 0 },
      { taskId: 'docs', threadId: 'b', agentId: 'claude', before: 'b'.repeat(40), after: 'c'.repeat(40), receipt: 'PASSED', exitedAt: 6, exitCode: 0 },
    ],
    launches: [
      { threadId: 'a', member: 'codex', phase: 'initial', pid: 123 },
      { threadId: 'b', member: 'claude', phase: 'resume', pid: 456 },
    ],
    reviews: [{ member: 'claude', sha: 'c'.repeat(40) }],
  };
}

test('续做只接受两次不同成员的实际启动和对应提交上的复核', () => {
  verifyEvidence('restart', proof());
  for (const damage of [
    p => p.launches.push(p.launches[0]),
    p => p.launches[0].phase = 'resume',
    p => p.launches[0].member = 'claude',
    p => delete p.attempts[0].exitedAt,
    p => p.attempts[1].after = p.attempts[1].before,
    p => p.review.sha = p.baseline,
    p => p.review.checks = [],
    p => p.reviews.length = 0,
  ]) {
    const p = proof();
    damage(p);
    assert.throws(() => verifyEvidence('restart', p));
  }
});
