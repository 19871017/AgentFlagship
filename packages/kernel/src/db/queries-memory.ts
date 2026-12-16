import { randomUUID } from 'node:crypto';
import {
  type Attachment,
  type AttachmentKind,
  type ProjectMemory,
  type ProjectMemoryCategory,
  type UpsertMemoryRequest,
} from '@agent-office/shared';
import { normalizeMemoryCategory, normalizeMemoryKey, type DbRow, asString, asOptionalString, asNumber } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'addMemory' |
  'db' |
  'getMemoryById' |
  'listMemoriesByWorkspace' |
  'mapAttachmentRow' |
  'mapMemoryRow' |
  'upsertMemory'
>;

// ============================================================================
// Attachments
// ============================================================================

export function mapAttachmentRow(this: Port, row: DbRow): Attachment {
  return {
    id: asString(row.id),
    sessionId: asString(row.session_id),
    filename: asString(row.filename),
    originalName: asString(row.original_name),
    mimeType: asString(row.mime_type),
    size: asNumber(row.size, 0),
    kind: asString(row.kind, 'document') as AttachmentKind,
    localPath: asString(row.local_path),
    url: asString(row.url),
    previewText: asOptionalString(row.preview_text),
    createdAt: asNumber(row.created_at),
  };
}

export function saveAttachment(this: Port, attachment: Attachment): Attachment {
  const stmt = this.db.prepare(`
      INSERT INTO attachments (
        id, session_id, filename, original_name, mime_type,
        size, kind, local_path, url, preview_text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  stmt.run(
    attachment.id,
    attachment.sessionId,
    attachment.filename,
    attachment.originalName,
    attachment.mimeType,
    attachment.size,
    attachment.kind,
    attachment.localPath,
    attachment.url,
    attachment.previewText ?? null,
    attachment.createdAt
  );
  return attachment;
}

export function getAttachmentsByIds(this: Port, ids: string[]): Attachment[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const stmt = this.db.prepare(`SELECT * FROM attachments WHERE id IN (${placeholders})`);
  const rows = stmt.all(...ids) as DbRow[];
  return rows.map((row) => this.mapAttachmentRow(row));
}

// ============================================================================
// Project Memories
// ============================================================================

export function mapMemoryRow(this: Port, row: DbRow): ProjectMemory {
  return {
    id: asString(row.id),
    workspacePath: asString(row.workspace_path),
    ruleSummary: asString(row.rule_summary),
    category: normalizeMemoryCategory(row.category),
    pinned: asNumber(row.pinned, 0) !== 0,
    updatedAt: asNumber(row.updated_at),
  };
}

export function getMemoryById(this: Port, memoryId: string): ProjectMemory | null {
  const stmt = this.db.prepare('SELECT * FROM project_memories WHERE id = ?');
  const row = stmt.get(memoryId) as DbRow | undefined;
  return row ? this.mapMemoryRow(row) : null;
}

export function listMemoriesByWorkspace(this: Port, workspacePath: string): ProjectMemory[] {
  const stmt = this.db.prepare(
    'SELECT * FROM project_memories WHERE workspace_path = ? ORDER BY pinned DESC, updated_at DESC'
  );
  const rows = stmt.all(workspacePath) as DbRow[];
  return rows.map((row) => this.mapMemoryRow(row));
}

export function listAllMemories(this: Port): ProjectMemory[] {
  const stmt = this.db.prepare(
    'SELECT * FROM project_memories ORDER BY pinned DESC, updated_at DESC'
  );
  const rows = stmt.all() as DbRow[];
  return rows.map((row) => this.mapMemoryRow(row));
}

export function addMemory(this: Port,
  workspacePath: string,
  ruleSummary: string,
  options?: { category?: ProjectMemoryCategory; pinned?: boolean }
): ProjectMemory {
  const trimmed = ruleSummary.trim();
  const category = normalizeMemoryCategory(options?.category);
  const pinned = Boolean(options?.pinned);
  const now = Date.now();

  // 去重：避免同工作区写入高度雷同的重复记忆
  const incomingKey = normalizeMemoryKey(trimmed);
  if (incomingKey) {
    const recent = this.listMemoriesByWorkspace(workspacePath).slice(0, 12);
    const duplicate = recent.find((m) => normalizeMemoryKey(m.ruleSummary) === incomingKey);
    if (duplicate) {
      return this.upsertMemory({
        id: duplicate.id,
        workspacePath,
        ruleSummary: trimmed,
        category: options?.category ?? duplicate.category,
        pinned: options?.pinned ?? duplicate.pinned,
      });
    }
  }

  const id = `mem_${randomUUID().slice(0, 8)}`;
  const stmt = this.db.prepare(`
      INSERT INTO project_memories (id, workspace_path, rule_summary, category, pinned, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
  stmt.run(id, workspacePath, trimmed, category, pinned ? 1 : 0, now);
  return {
    id,
    workspacePath,
    ruleSummary: trimmed,
    category,
    pinned,
    updatedAt: now,
  };
}

export function upsertMemory(this: Port, req: UpsertMemoryRequest): ProjectMemory {
  const existing = req.id ? this.getMemoryById(req.id) : null;
  if (!existing) {
    return this.addMemory(req.workspacePath, req.ruleSummary, {
      category: req.category,
      pinned: req.pinned,
    });
  }

  const now = Date.now();
  const nextSummary = req.ruleSummary.trim() || existing.ruleSummary;
  const nextCategory = normalizeMemoryCategory(req.category ?? existing.category);
  const nextPinned = req.pinned !== undefined ? Boolean(req.pinned) : Boolean(existing.pinned);
  const stmt = this.db.prepare(`
      UPDATE project_memories
      SET rule_summary = ?, category = ?, pinned = ?, updated_at = ?
      WHERE id = ?
    `);
  stmt.run(nextSummary, nextCategory, nextPinned ? 1 : 0, now, existing.id);
  return {
    id: existing.id,
    workspacePath: existing.workspacePath,
    ruleSummary: nextSummary,
    category: nextCategory,
    pinned: nextPinned,
    updatedAt: now,
  };
}

export function deleteMemory(this: Port, memoryId: string): boolean {
  const stmt = this.db.prepare('DELETE FROM project_memories WHERE id = ?');
  const res = stmt.run(memoryId);
  return Number(res.changes) > 0;
}
