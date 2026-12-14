import { execFile } from 'node:child_process';
import { lstat, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeContext } from './worktree-manager.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function detail(error: unknown): string {
  if (error instanceof Error) {
    return (error as Error & { stderr?: string }).stderr?.trim() || error.message;
  }
  return String(error);
}

function paths(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

function gitPathLine(output: string): string {
  return output.replace(/\r?\n$/, '');
}

function head(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', '--verify', 'HEAD').then((out) => out.trim());
}

function checkedOutBranch(cwd: string): Promise<string> {
  return git(cwd, 'symbolic-ref', '--quiet', 'HEAD').then((out) => out.trim());
}

async function isClean(cwd: string): Promise<boolean> {
  return !await git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none');
}

async function commonDir(cwd: string): Promise<string> {
  return realpath(gitPathLine(await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')));
}

async function assertAncestor(cwd: string, base: string, tip: string): Promise<void> {
  try {
    await git(cwd, 'merge-base', '--is-ancestor', base, tip);
  } catch (error) {
    throw new Error(`Git history does not descend from the expected base: ${detail(error)}`);
  }
}

function normalizeScope(entries?: string[]): string[] | undefined {
  return entries?.map((entry) => {
    const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[a-z]:/i.test(normalized) ||
        normalized.split('/').some((segment) => ['', '.', '..', '.git'].includes(segment.toLowerCase()))) {
      throw new Error(`Invalid write scope: ${JSON.stringify(entry)}`);
    }
    return normalized;
  });
}

function assertScope(changed: string[], scope?: string[]): void {
  if (!scope) return;
  const outside = changed.find((file) => !scope.some((entry) => file === entry || file.startsWith(`${entry}/`)));
  if (outside !== undefined) throw new Error(`Path outside write scope: ${JSON.stringify(outside)}`);
}

async function assertHistoryScope(cwd: string, base: string, tip: string, scope?: string[]): Promise<void> {
  if (!scope || base === tip) return;
  // 检查整个即将合入的历史，而不只检查生成树的最终差异。关闭 rename 检测以同时验证移动前后的路径。
  const changed = await git(cwd, 'log', '--format=', '--name-only', '-z', '--no-renames', '-m', `${base}..${tip}`, '--');
  assertScope(paths(changed), scope);
}

/** 一个托管运行拥有的 Git 候选分支；只有 publish 会尝试更新原工作区。 */
export class RunIntegration {
  private queue: Promise<void> = Promise.resolve();
  private integratedSha: string;
  private worktreeRemoved = false;
  private closed = false;

  private constructor(
    readonly workspace: string,
    readonly repository: string,
    readonly originalBranch: string,
    readonly originalHead: string,
    readonly candidateBranch: string,
    readonly executionPath: string,
    private readonly scratch: string,
  ) {
    this.integratedSha = originalHead;
  }

  static async open(workspacePath: string, runId: string): Promise<RunIntegration> {
    const workdir = await realpath(workspacePath);
    const workspace = await realpath(gitPathLine(await git(workdir, 'rev-parse', '--show-toplevel')));
    const [repository, originalBranch, originalHead] = await Promise.all([
      commonDir(workspace),
      checkedOutBranch(workspace).catch((error) => { throw new Error(`Cannot start on a detached Git HEAD: ${detail(error)}`); }),
      head(workspace),
    ]);
    const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agentoffice-run-')));
    const executionPath = path.join(scratch, 'checkout');
    const safeId = runId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32) || 'run';
    const candidateBranch = `agentoffice/run-${safeId}-${path.basename(scratch).slice(-6)}`;
    try {
      await git(workspace, 'worktree', 'add', '-b', candidateBranch, executionPath, originalHead);
    } catch (error) {
      await rmdir(scratch).catch(() => {});
      throw new Error(`Cannot create Git candidate worktree: ${detail(error)}`);
    }
    return new RunIntegration(workspace, repository, originalBranch, originalHead, candidateBranch, executionPath, scratch);
  }

  get sourceRef(): string {
    return this.integratedSha;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private async assertCandidate(): Promise<void> {
    if (this.closed || this.worktreeRemoved) throw new Error('Git candidate worktree is closed');
    const [branch, sha, clean] = await Promise.all([
      checkedOutBranch(this.executionPath),
      head(this.executionPath),
      isClean(this.executionPath),
    ]);
    if (branch !== `refs/heads/${this.candidateBranch}` || sha !== this.integratedSha || !clean) {
      throw new Error('Git candidate worktree, branch, or HEAD changed outside this run');
    }
  }

  private async childHead(ctx: WorktreeContext, cwd: string): Promise<string> {
    const [branch, sha, worktrees] = await Promise.all([
      checkedOutBranch(cwd),
      head(cwd),
      git(this.workspace, 'worktree', 'list', '--porcelain', '-z'),
    ]);
    const registered = worktrees.split('\0\0').some((block) => {
      const fields = paths(block);
      return fields[0] === `worktree ${cwd}` && fields.includes(`branch ${branch}`);
    });
    if (!registered || branch !== `refs/heads/${ctx.branchName}`) {
      throw new Error('Git child worktree or branch does not match the assigned context');
    }
    return sha;
  }

  stage(ctx: WorktreeContext, expectedBase: string, options?: { writeScope?: string[] }): Promise<{ sha: string; filesChanged: boolean }> {
    return this.serialize(async () => {
      if (!ctx.isGitWorktree || !ctx.branchName) throw new Error('A Git child worktree and branch are required');
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedBase) || ctx.baseCommit !== expectedBase) {
        throw new Error('The Git child worktree does not match the expected base');
      }
      const scope = normalizeScope(options?.writeScope);
      await this.assertCandidate();
      const cwd = await realpath(ctx.executionPath);
      const [sourceWorkspace, childRepository] = await Promise.all([
        git(ctx.workspacePath, 'rev-parse', '--show-toplevel').then((out) => realpath(gitPathLine(out))),
        commonDir(cwd),
      ]);
      if (cwd === this.workspace || cwd === this.executionPath || sourceWorkspace !== this.workspace || childRepository !== this.repository) {
        throw new Error('Git child worktree does not belong to this run workspace');
      }
      const child = await this.childHead(ctx, cwd);
      await Promise.all([
        assertAncestor(cwd, expectedBase, child),
        assertAncestor(this.executionPath, expectedBase, this.integratedSha),
      ]);
      await assertHistoryScope(cwd, expectedBase, child, scope);

      const [tracked, indexed, other] = await Promise.all([
        git(cwd, 'diff', '--name-only', '-z', '--no-renames', 'HEAD', '--'),
        git(cwd, 'diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD', '--'),
        git(cwd, 'ls-files', '--others', '--exclude-standard', '-z', '--'),
      ]);
      const sharedLinks = new Set(ctx.sharedLinks);
      const untracked = [];
      for (const file of paths(other)) {
        if (sharedLinks.has(file) && (await lstat(path.join(cwd, file)).catch(() => null))?.isSymbolicLink()) continue;
        untracked.push(file);
      }
      const modified = [...paths(tracked), ...paths(indexed)];
      assertScope([...modified, ...untracked], scope);
      if (modified.length > 0) await git(cwd, 'add', '-u', '--');
      for (let index = 0; index < untracked.length; index += 64) {
        await git(cwd, '--literal-pathspecs', 'add', '--', ...untracked.slice(index, index + 64));
      }
      const staged = paths(await git(cwd, 'diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD', '--'));
      assertScope(staged, scope);
      if (staged.length > 0) {
        await git(cwd, 'commit', '-m', `chore(agentoffice): stage ${ctx.branchName}`);
      }
      const snapshot = await this.childHead(ctx, cwd);
      await assertAncestor(cwd, child, snapshot);
      await assertHistoryScope(cwd, child, snapshot, scope);
      if (!await git(cwd, 'diff', '--name-only', '-z', expectedBase, snapshot, '--')) {
        return { sha: this.integratedSha, filesChanged: false };
      }

      await this.assertCandidate();
      const previous = this.integratedSha;
      const mergeBase = (await git(this.executionPath, 'merge-base', previous, snapshot)).trim();
      try {
        if (mergeBase === previous) {
          assertScope(paths(await git(this.executionPath, 'diff', '--name-only', '-z', '--no-renames', previous, snapshot, '--')), scope);
          await git(this.executionPath, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', snapshot);
        } else if (mergeBase !== snapshot) {
          await git(this.executionPath, 'merge', '--no-ff', '--no-commit', '--no-autostash', '--no-overwrite-ignore', snapshot);
          // Git 可能将原路径上的更改应用到另一子任务已重命名的目标。提交前验证实际结果。
          const result = await git(this.executionPath, 'diff', '--cached', '--name-only', '-z', '--no-renames', previous, '--');
          assertScope(paths(result), scope);
          await git(this.executionPath, 'commit', '--no-edit');
        }
      } catch (error) {
        const mergeInProgress = await git(this.executionPath, 'rev-parse', '--verify', 'MERGE_HEAD').catch(() => '');
        if (mergeInProgress) await git(this.executionPath, 'merge', '--abort');
        throw new Error(`Git candidate merge failed for ${ctx.branchName}: ${detail(error)}`);
      }
      this.integratedSha = await head(this.executionPath);
      const diff = await git(this.executionPath, 'diff', '--name-only', '-z', previous, this.integratedSha, '--');
      return { sha: this.integratedSha, filesChanged: diff.length > 0 };
    });
  }

  publish(expectedSha: string): Promise<{ merged: boolean; note?: string }> {
    return this.serialize(async () => {
      try {
        if (expectedSha !== this.integratedSha) throw new Error('Verified SHA does not match the Git candidate');
        await this.assertCandidate();
        const [branch, sha, clean] = await Promise.all([
          checkedOutBranch(this.workspace),
          head(this.workspace),
          isClean(this.workspace),
        ]);
        if (branch !== this.originalBranch || sha !== this.originalHead) {
          throw new Error('Original Git branch or HEAD changed since the run started');
        }
        if (!clean) throw new Error('Original Git worktree has uncommitted changes');
        if (sha === expectedSha) return { merged: false, note: 'Git candidate has no commits to publish' };
        // Git 自身负责拒绝非快进或覆盖工作树文件；关闭自动 stash，不隐藏并发出现的未提交改动。
        await git(this.workspace, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', expectedSha);
        if (await checkedOutBranch(this.workspace) !== this.originalBranch || await head(this.workspace) !== expectedSha) {
          throw new Error('Published Git branch or HEAD does not match the verified candidate');
        }
        return { merged: true };
      } catch (error) {
        return { merged: false, note: `${detail(error)} (${this.candidateBranch})` };
      }
    });
  }

  close(keepCandidate = false): Promise<void> {
    return this.serialize(async () => {
      if (this.closed) return;
      if (!this.worktreeRemoved) {
        try {
          await this.assertCandidate();
          await git(this.workspace, 'worktree', 'remove', this.executionPath);
        } catch (error) {
          throw new Error(`Git candidate worktree not removed (${this.executionPath}): ${detail(error)}`);
        }
        this.worktreeRemoved = true;
        await rmdir(this.scratch);
      }
      if (!keepCandidate) {
        const sha = (await git(this.workspace, 'rev-parse', '--verify', `refs/heads/${this.candidateBranch}`)).trim();
        if (sha !== this.integratedSha) throw new Error(`Git candidate branch changed; not deleting ${this.candidateBranch}`);
        await git(this.workspace, 'branch', '-D', '--', this.candidateBranch);
      }
      this.closed = true;
    });
  }
}
