import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// The guard covers the three previously oversized entry points and their domains.
const domains = [
  ['kernel/src/supervisor', /^(orchestrator|orchestration-support|ops-.+)\.ts$/, 'orchestrator.ts'],
  ['kernel/src/db', /^(repository|repository-records|queries-.+)\.ts$/, 'repository.ts'],
  ['ui/src/components', /^(GroupChat|ChatFormatting|ChatMarkdown|ChatStreaming|PlanCards|ExecutionFeedbackCard)\.tsx$/, 'GroupChat.tsx'],
];
for (const [dir, pattern, entry] of domains) {
  test('module budget: ' + entry, () => {
    const base = new URL('../packages/' + dir + '/', import.meta.url);
    const modules = readdirSync(base).filter(name => pattern.test(name));
    assert.ok(modules.includes(entry) && modules.length > 1, 'expected an entry point and extracted modules');
    for (const name of modules) {
      const text = readFileSync(new URL(name, base), 'utf8');
      const lines = text.replace(/\n$/, '').split('\n').length;
      assert.ok(lines <= 1500, name + ': ' + lines + ' lines; split by responsibility before adding more');
    }
  });
}
