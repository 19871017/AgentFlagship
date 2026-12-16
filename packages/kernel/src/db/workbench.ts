import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { type ComposerDraft, type Workbench, type ProjectCard, type WorkbenchAction } from '@agent-office/shared';
import type { KernelRepository } from './repository.js';
import { projectDelivery } from '../supervisor/delivery.js';

const key = 'workbench:v1';
const layout = z.object({ active: z.string(), tabs: z.array(z.string()), last: z.array(z.string()) });
const draft = z.object({ revision: z.number().int().nonnegative(), text: z.string().max(250_000),
  attachmentIds: z.array(z.string().min(1)).max(100) }).strict();
export const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('focus'), sessionId: z.string().min(1) }).strict(),
  z.object({ type: z.literal('close'), path: z.string().min(1) }).strict(),
]);
const draftKey = (id: string) => 'workbench:draft:v1:' + id;

// Session ownership and project paths are always derived from the live repository, not client state.
export class ProjectWorkbench {
  constructor(private db: DatabaseSync, private repo: KernelRepository) {}

  private read(name: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(name);
    if (!row) return undefined;
    try { return JSON.parse(String(row.value_json)); } catch { return null; }
  }
  private write(name: string, value: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO app_settings(key,value_json,updated_at) VALUES (?,?,?)')
      .run(name, JSON.stringify(value), Date.now());
  }

  private resolve() {
    const sessions = this.repo.listSessions();
    const byId = new Map(sessions.map(s => [s.id, s]));
    const last = new Map<string,string>();
    for (const s of sessions) if (!last.has(s.workspacePath)) last.set(s.workspacePath, s.id);
    const stored = layout.safeParse(this.read(key));
    const saved = stored.success ? stored.data : undefined;
    for (const id of saved?.last ?? []) {
      const s = byId.get(id);
      if (s) last.set(s.workspacePath, id);
    }
    const tabs = [...new Set(saved?.tabs.filter(p => last.has(p)) ?? [])];
    const active = byId.get(saved?.active ?? '') ?? byId.get(last.get(tabs[0]) ?? '') ?? sessions[0];
    if (active) {
      if (!tabs.includes(active.workspacePath)) tabs.push(active.workspacePath);
      last.set(active.workspacePath, active.id);
    }
    return { byId, last, tabs, active };
  }

  active() { return this.resolve().active; }

  // Pin the very first displayed session before a background update can reorder history.
  initialize() {
    if (this.read(key) !== undefined) return;
    const { active, tabs, last } = this.resolve();
    if (active) this.write(key, { active: active.id, tabs, last: [...last.values()] });
  }

  change(action: WorkbenchAction) {
    const { active, tabs, byId, last } = this.resolve();
    if (!active) throw new Error('没有可用会话');
    let selected = active.id;
    if (action.type === 'focus') {
      const s = byId.get(action.sessionId);
      if (!s) throw new Error('会话不存在');
      if (!tabs.includes(s.workspacePath)) tabs.push(s.workspacePath);
      last.set(s.workspacePath, s.id);
      selected = s.id;
    } else {
      if (active.workspacePath === action.path) throw new Error('请先切换到其他项目');
      const index = tabs.indexOf(action.path);
      if (index >= 0) tabs.splice(index, 1);
    }
    this.write(key, { active: selected, tabs, last: [...last.values()] });
    return this.overview();
  }

  overview(): Workbench {
    const { active, tabs, last, byId } = this.resolve();
    const projects = new Map<string,ProjectCard>();
    for (const [path, lastSessionId] of last) {
      projects.set(path, { path, lastSessionId, sessions: 0, activeRuns: 0, tasks: 0, returned: 0,
        approvals: [], merges: [], usage: { calls: 0, input: 0, output: 0, amounts: {}, unpriced: 0,
          estimated: 0, missing: 0, runsWithoutUsage: 0 } });
    }
    for (const session of byId.values()) projects.get(session.workspacePath)!.sessions++;
    const pending = this.db.prepare("SELECT id,session_id,json_extract(plan_payload_json,'$.planId') AS plan_id " +
      "FROM messages WHERE type IN ('PLAN_APPROVAL_CARD','SUPERVISOR_PLAN') AND CASE WHEN json_valid(plan_payload_json) " +
      "THEN json_extract(plan_payload_json,'$.status')='PENDING' ELSE 0 END ORDER BY timestamp DESC,rowid DESC").all();
    const seen = new Set<string>();
    for (const row of pending) {
      const s = byId.get(String(row.session_id));
      const planId = row.plan_id;
      if (!s || typeof planId !== 'string' || !planId) continue;
      const id = JSON.stringify([s.id, planId]);
      if (seen.has(id)) continue;
      seen.add(id);
      projects.get(s.workspacePath)!.approvals.push({ sessionId: s.id, planId, messageId: String(row.id) });
    }
    for (const run of this.repo.listManagedRuns()) {
      const session = byId.get(run.sessionId);
      if (!session || (run.workspaceKey ?? run.workspace) !== session.workspacePath) continue;
      const card = projects.get(session.workspacePath)!;
      const receipt = projectDelivery(run);
      if (receipt.integration === 'pending') card.merges.push({ sessionId: session.id, runId: receipt.runId, candidate: receipt.candidate });
      if (['ACTIVE','RETURNED'].includes(receipt.reason)) card.activeRuns++;
      card.tasks += receipt.total;
      card.returned += receipt.completed;
      // Deduplicate streams inside each run only. Different runs can share call IDs.
      const sum = receipt.usage;
      if (!sum) { card.usage.runsWithoutUsage++; continue; }
      const usage = card.usage;
      usage.calls += sum.rows.length;
      for (const k of ['input','output','estimated','missing','unpriced'] as const) usage[k] += sum[k];
      for (const c of ['USD','CNY'] as const) {
        if (sum.amounts[c] !== undefined) usage.amounts[c] = (usage.amounts[c] ?? 0) + sum.amounts[c];
      }
    }
    return { activeSessionId: active?.id ?? '', tabs, projects: [...projects.values()] };
  }

  private loadDraft(id: string) {
    if (!this.repo.getSessionById(id)) throw new Error('会话不存在');
    const row = this.read(draftKey(id));
    if (row === undefined) return { revision: 0, text: '', attachmentIds: [] };
    return draft.parse(row);
  }
  draft(id: string): ComposerDraft {
    const { revision, text, attachmentIds } = this.loadDraft(id);
    const files = new Map(this.repo.getAttachmentsByIds(attachmentIds).filter(a => a.sessionId === id).map(a => [a.id, a]));
    return { revision, text, attachments: attachmentIds.flatMap(a => files.get(a) ?? []) };
  }
  saveDraft(id: string, data: unknown) {
    const value = draft.safeParse(data);
    if (!value.success) throw new Error('草稿格式不正确或过长');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.loadDraft(id);
      if (value.data.revision !== current.revision) throw new Error('草稿已在其他窗口更新，请保留文本并刷新');
      const files = this.repo.getAttachmentsByIds(value.data.attachmentIds);
      if (files.length !== value.data.attachmentIds.length || files.some(a => a.sessionId !== id)) throw new Error('附件不属于本会话');
      const revision = current.revision + 1;
      this.write(draftKey(id), { ...value.data, revision });
      this.db.exec('COMMIT');
      return { revision };
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  forget(id: string) {
    this.db.prepare('DELETE FROM app_settings WHERE key=?').run(draftKey(id));
  }
}
