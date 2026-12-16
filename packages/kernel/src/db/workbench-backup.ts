import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, linkSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// This is a snapshot of existing history, before migrations, housekeeping or reconciliation.
// Do not copy the db file alone: the most recent committed messages may still be in WAL.
export async function snapshotBeforeWorkbench(file: string) {
  if (file === ':memory:' || !existsSync(file) || !statSync(file).size) return;
  const target = file + '.pre-1.7.0.bak';
  if (existsSync(target)) {
    if (!statSync(target).isFile() || !statSync(target).size) throw new Error('历史副本路径异常，已停止启动');
    return;
  }
  const temp = target + '.' + randomUUID();
  const source = new DatabaseSync(file, { readOnly: true });
  try {
    source.prepare('VACUUM INTO ?').run(temp);
    chmodSync(temp, 0o600);
    const copy = new DatabaseSync(temp, { readOnly: true });
    try {
      if (copy.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('历史副本校验未通过');
    } finally { copy.close(); }
    // Publish only a complete snapshot, without replacing a previous backup.
    linkSync(temp, target);
  } catch (error) {
    throw new Error('工作台升级前备份失败，已停止启动，请检查磁盘和权限', { cause: error });
  } finally {
    source.close();
    if (existsSync(temp)) unlinkSync(temp);
  }
}
