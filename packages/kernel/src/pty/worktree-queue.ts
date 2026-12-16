import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const tails = new Map<string, Promise<void>>();

// Git scans siblings even when adding another branch. Don't expose an unfinished
// commondir to another worktree command. Serialize metadata per common Git dir,
// not by checkout or session; keep unrelated repositories and CLI work parallel.
export async function withWorktreeMetadata<T>(cwd: string, args: string[], run: () => Promise<T>): Promise<T> {
  if (args[0] !== 'worktree' && args[0] !== 'branch') return run();
  const { stdout } = await exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd, timeout: 15_000,
  });
  const key = await realpath(stdout.replace(/\r?\n$/, ''));
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(run);
  const tail = result.then(() => {}, () => {});
  tails.set(key, tail);
  try {
    return await result;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}
