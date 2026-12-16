import { getDatabaseSchemaVersion } from './database.js';
import { type RepoFileRecord, type RepoSymbolRecord, type RepoEdgeRecord, type RepoIndexStats, type DbRow, asString, asOptionalString, asNumber, safeParseJson } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'db' |
  'getRepoFileInDegrees' |
  'mapRepoEdgeRow' |
  'mapRepoFileRow' |
  'mapRepoSymbolRow' |
  'queryRepoEdgesByColumn'
>;

// ============================================================================
// Repo Code Index (AST 骨架索引、符号搜索与引用边查询)
// ============================================================================

export function getSchemaVersion(this: Port): number {
  return getDatabaseSchemaVersion(this.db);
}

export function mapRepoFileRow(this: Port, row: DbRow): RepoFileRecord {
  return {
    id: asString(row.id),
    workspacePath: asString(row.workspace_path),
    relPath: asString(row.rel_path),
    language: asString(row.language),
    sizeBytes: asNumber(row.size_bytes),
    lineCount: asNumber(row.line_count),
    mtimeMs: asNumber(row.mtime_ms),
    contentHash: asString(row.content_hash),
    importsCount: asNumber(row.imports_count),
    exportsCount: asNumber(row.exports_count),
    summary: asString(row.summary),
    indexedAt: asNumber(row.indexed_at),
  };
}

export function mapRepoSymbolRow(this: Port, row: DbRow): RepoSymbolRecord {
  return {
    id: asString(row.id),
    workspacePath: asString(row.workspace_path),
    relPath: asString(row.rel_path),
    name: asString(row.name),
    qualifiedName: asString(row.qualified_name),
    kind: asString(row.kind),
    signature: asString(row.signature),
    startLine: asNumber(row.start_line),
    endLine: asNumber(row.end_line),
    exported: asNumber(row.exported, 0) !== 0,
    docSummary: asString(row.doc_summary),
  };
}

export function mapRepoEdgeRow(this: Port, row: DbRow): RepoEdgeRecord {
  return {
    id: asString(row.id),
    workspacePath: asString(row.workspace_path),
    sourceRelPath: asString(row.source_rel_path),
    targetSpecifier: asString(row.target_specifier),
    resolvedRelPath: asOptionalString(row.resolved_rel_path) ?? null,
    importedNames: safeParseJson<string[]>(row.imported_names_json, []),
    kind: asString(row.kind, 'import'),
  };
}

export function listRepoFiles(this: Port, workspacePath: string): RepoFileRecord[] {
  const rows = this.db
    .prepare('SELECT * FROM repo_files WHERE workspace_path = ? ORDER BY rel_path ASC')
    .all(workspacePath) as DbRow[];
  return rows.map((row) => this.mapRepoFileRow(row));
}

export function replaceRepoFileIndex(this: Port,
  file: RepoFileRecord,
  symbols: RepoSymbolRecord[],
  edges: RepoEdgeRecord[]
): void {
  this.db.exec('BEGIN IMMEDIATE;');
  try {
    // 删除旧文件记录会经由外键 ON DELETE CASCADE 自动清理 repo_symbols、repo_edges 及 repo_symbols_fts
    this.db
      .prepare('DELETE FROM repo_files WHERE workspace_path = ? AND rel_path = ?')
      .run(file.workspacePath, file.relPath);

    this.db
      .prepare(
        `
          INSERT INTO repo_files (
            id, workspace_path, rel_path, language, size_bytes, line_count,
            mtime_ms, content_hash, imports_count, exports_count, summary, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        file.id,
        file.workspacePath,
        file.relPath,
        file.language,
        file.sizeBytes,
        file.lineCount,
        file.mtimeMs,
        file.contentHash,
        file.importsCount,
        file.exportsCount,
        file.summary,
        file.indexedAt
      );

    const insertSymbol = this.db.prepare(`
        INSERT INTO repo_symbols (
          id, workspace_path, rel_path, name, qualified_name, kind,
          signature, start_line, end_line, exported, doc_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    for (const sym of symbols) {
      insertSymbol.run(
        sym.id,
        sym.workspacePath,
        sym.relPath,
        sym.name,
        sym.qualifiedName,
        sym.kind,
        sym.signature,
        sym.startLine,
        sym.endLine,
        sym.exported ? 1 : 0,
        sym.docSummary
      );
    }

    const insertEdge = this.db.prepare(`
        INSERT INTO repo_edges (
          id, workspace_path, source_rel_path, target_specifier,
          resolved_rel_path, imported_names_json, kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
    for (const edge of edges) {
      insertEdge.run(
        edge.id,
        edge.workspacePath,
        edge.sourceRelPath,
        edge.targetSpecifier,
        edge.resolvedRelPath,
        JSON.stringify(edge.importedNames ?? []),
        edge.kind
      );
    }

    this.db.exec('COMMIT;');
  } catch (err) {
    try {
      this.db.exec('ROLLBACK;');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function touchRepoFileMtime(this: Port,
  workspacePath: string,
  relPath: string,
  mtimeMs: number,
  indexedAt: number
): void {
  this.db
    .prepare(
      `
        UPDATE repo_files
        SET mtime_ms = ?, indexed_at = ?
        WHERE workspace_path = ? AND rel_path = ?
      `
    )
    .run(mtimeMs, indexedAt, workspacePath, relPath);
}

export function deleteStaleRepoFiles(this: Port, workspacePath: string, keepRelPaths: Set<string>): number {
  const existing = this.db
    .prepare('SELECT rel_path FROM repo_files WHERE workspace_path = ?')
    .all(workspacePath) as DbRow[];
  const stalePaths = existing
    .map((row) => asString(row.rel_path))
    .filter((relPath) => relPath && !keepRelPaths.has(relPath));
  if (stalePaths.length === 0) return 0;

  this.db.exec('BEGIN IMMEDIATE;');
  try {
    const delStmt = this.db.prepare(
      'DELETE FROM repo_files WHERE workspace_path = ? AND rel_path = ?'
    );
    for (const relPath of stalePaths) {
      delStmt.run(workspacePath, relPath);
    }
    this.db.exec('COMMIT;');
  } catch (err) {
    try {
      this.db.exec('ROLLBACK;');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
  return stalePaths.length;
}

export function listRepoEdgesByWorkspace(this: Port, workspacePath: string): RepoEdgeRecord[] {
  const rows = this.db
    .prepare('SELECT * FROM repo_edges WHERE workspace_path = ?')
    .all(workspacePath) as DbRow[];
  return rows.map((row) => this.mapRepoEdgeRow(row));
}

export function updateRepoEdgesResolvedPaths(this: Port,
  workspacePath: string,
  updates: Array<{ id: string; resolvedRelPath: string | null }>
): void {
  if (updates.length === 0) return;
  this.db.exec('BEGIN IMMEDIATE;');
  try {
    const stmt = this.db.prepare(
      'UPDATE repo_edges SET resolved_rel_path = ? WHERE workspace_path = ? AND id = ?'
    );
    for (const u of updates) {
      stmt.run(u.resolvedRelPath, workspacePath, u.id);
    }
    this.db.exec('COMMIT;');
  } catch (err) {
    try {
      this.db.exec('ROLLBACK;');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function getRepoFileInDegrees(this: Port, workspacePath: string): Map<string, number> {
  const rows = this.db
    .prepare(
      `
        SELECT resolved_rel_path AS rel_path, COUNT(DISTINCT source_rel_path) AS in_degree
        FROM repo_edges
        WHERE workspace_path = ? AND resolved_rel_path IS NOT NULL
        GROUP BY resolved_rel_path
      `
    )
    .all(workspacePath) as DbRow[];
  const map = new Map<string, number>();
  for (const row of rows) {
    const rel = asString(row.rel_path);
    if (rel) {
      map.set(rel, asNumber(row.in_degree, 0));
    }
  }
  return map;
}

export function listRepoSymbolsByFiles(this: Port, workspacePath: string, relPaths: string[]): RepoSymbolRecord[] {
  if (relPaths.length === 0) return [];
  const results: RepoSymbolRecord[] = [];
  const chunkSize = 200;
  for (let i = 0; i < relPaths.length; i += chunkSize) {
    const chunk = relPaths.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `
          SELECT * FROM repo_symbols
          WHERE workspace_path = ? AND rel_path IN (${placeholders})
          ORDER BY rel_path ASC, start_line ASC
        `
      )
      .all(workspacePath, ...chunk) as DbRow[];
    for (const row of rows) {
      results.push(this.mapRepoSymbolRow(row));
    }
  }
  return results;
}

export function searchRepoSymbols(this: Port,
  workspacePath: string,
  opts: { query: string; kind?: string; filePrefix?: string; limit?: number }
): RepoSymbolRecord[] {
  const rawQuery = (opts.query || '').trim();
  if (!rawQuery) return [];
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
  const lowerQuery = rawQuery.toLowerCase();
  const tokens = Array.from(
    new Set(
      lowerQuery
        .split(/[\s./:()<>[\],;]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    )
  );
  if (tokens.length === 0) tokens.push(lowerQuery);

  const candidateMap = new Map<string, RepoSymbolRecord>();
  const addCandidate = (sym: RepoSymbolRecord) => {
    if (opts.kind && sym.kind.toLowerCase() !== opts.kind.toLowerCase()) return;
    if (opts.filePrefix && !sym.relPath.startsWith(opts.filePrefix)) return;
    candidateMap.set(sym.id, sym);
  };

  // 1. 长度 >= 3 时优先使用 FTS5 trigram 倒排索引
  const ftsTokens = tokens.filter((t) => t.length >= 3).slice(0, 6);
  if (ftsTokens.length > 0) {
    try {
      const ftsExpr = ftsTokens
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(' OR ');
      const ftsRows = this.db
        .prepare(
          `
            SELECT s.*
            FROM repo_symbols_fts f
            JOIN repo_symbols s ON s.id = f.symbol_id
            WHERE f.repo_symbols_fts MATCH ? AND s.workspace_path = ?
            LIMIT 200
          `
        )
        .all(ftsExpr, workspacePath) as DbRow[];
      for (const row of ftsRows) {
        addCandidate(this.mapRepoSymbolRow(row));
      }
    } catch {
      // FTS5 不可用或特殊语法失败时回退到 SQL LIKE
    }
  }

  // 2. SQL LIKE 兜底（覆盖 1~2 字符短查询及精确字段匹配）
  const primaryLike = `%${lowerQuery}%`;
  const whereParts: string[] = [
    'workspace_path = ?',
    '(lower(name) LIKE ? OR lower(qualified_name) LIKE ? OR lower(signature) LIKE ? OR lower(rel_path) LIKE ?)',
  ];
  const bindParams: Array<string | number> = [
    workspacePath,
    primaryLike,
    primaryLike,
    primaryLike,
    primaryLike,
  ];
  if (opts.kind) {
    whereParts.push('lower(kind) = ?');
    bindParams.push(opts.kind.toLowerCase());
  }
  if (opts.filePrefix) {
    whereParts.push('rel_path LIKE ?');
    bindParams.push(`${opts.filePrefix}%`);
  }
  const likeRows = this.db
    .prepare(
      `
        SELECT * FROM repo_symbols
        WHERE ${whereParts.join(' AND ')}
        LIMIT 200
      `
    )
    .all(...bindParams) as DbRow[];
  for (const row of likeRows) {
    addCandidate(this.mapRepoSymbolRow(row));
  }

  if (candidateMap.size === 0) return [];
  const inDegrees = this.getRepoFileInDegrees(workspacePath);

  const scored = Array.from(candidateMap.values()).map((sym) => {
    const nameLower = sym.name.toLowerCase();
    const qualLower = sym.qualifiedName.toLowerCase();
    const sigLower = sym.signature.toLowerCase();
    const pathLower = sym.relPath.toLowerCase();
    let score = 0;

    if (nameLower === lowerQuery) score += 100;
    else if (qualLower === lowerQuery) score += 90;
    else if (nameLower.startsWith(lowerQuery)) score += 65;
    else if (qualLower.endsWith(`.${lowerQuery}`)) score += 60;
    else if (nameLower.includes(lowerQuery)) score += 45;
    else if (qualLower.includes(lowerQuery)) score += 35;
    else if (sigLower.includes(lowerQuery)) score += 20;
    else if (pathLower.includes(lowerQuery)) score += 10;

    for (const tok of tokens) {
      if (nameLower.includes(tok)) score += 8;
      if (qualLower.includes(tok)) score += 5;
      if (pathLower.includes(tok)) score += 3;
    }

    if (sym.exported) score += 12;
    score += Math.min(15, (inDegrees.get(sym.relPath) ?? 0) * 2);
    return { sym, score };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.sym.relPath.localeCompare(b.sym.relPath) ||
      a.sym.startLine - b.sym.startLine
  );
  return scored.slice(0, limit).map((item) => item.sym);
}

export function findRepoSymbolInFile(this: Port,
  workspacePath: string,
  relPath: string,
  symbolName: string
): RepoSymbolRecord | null {
  const target = symbolName.trim();
  if (!target) return null;

  const exactQualified = this.db
    .prepare(
      `
        SELECT * FROM repo_symbols
        WHERE workspace_path = ? AND rel_path = ? AND qualified_name = ?
        ORDER BY start_line ASC
        LIMIT 1
      `
    )
    .get(workspacePath, relPath, target) as DbRow | undefined;
  if (exactQualified) return this.mapRepoSymbolRow(exactQualified);

  const exactName = this.db
    .prepare(
      `
        SELECT * FROM repo_symbols
        WHERE workspace_path = ? AND rel_path = ? AND lower(name) = ?
        ORDER BY exported DESC, start_line ASC
        LIMIT 1
      `
    )
    .get(workspacePath, relPath, target.toLowerCase()) as DbRow | undefined;
  if (exactName) return this.mapRepoSymbolRow(exactName);

  const suffixMatch = this.db
    .prepare(
      `
        SELECT * FROM repo_symbols
        WHERE workspace_path = ? AND rel_path = ? AND lower(qualified_name) LIKE ?
        ORDER BY exported DESC, start_line ASC
        LIMIT 1
      `
    )
    .get(workspacePath, relPath, `%.${target.toLowerCase()}`) as DbRow | undefined;
  return suffixMatch ? this.mapRepoSymbolRow(suffixMatch) : null;
}

export function findRepoEdgesForReferences(this: Port,
  workspacePath: string,
  targetFiles: string[],
  symbolName: string
): RepoEdgeRecord[] {
  const cleanSymbol = symbolName.trim();
  const edgeMap = new Map<string, RepoEdgeRecord>();

  if (targetFiles.length > 0) {
    const chunkSize = 100;
    for (let i = 0; i < targetFiles.length; i += chunkSize) {
      const chunk = targetFiles.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `
            SELECT * FROM repo_edges
            WHERE workspace_path = ? AND resolved_rel_path IN (${placeholders})
          `
        )
        .all(workspacePath, ...chunk) as DbRow[];
      for (const row of rows) {
        const edge = this.mapRepoEdgeRow(row);
        edgeMap.set(edge.id, edge);
      }
    }
  }

  if (cleanSymbol) {
    const rows = this.db
      .prepare(
        `
          SELECT * FROM repo_edges
          WHERE workspace_path = ? AND imported_names_json LIKE ?
          LIMIT 200
        `
      )
      .all(workspacePath, `%${cleanSymbol}%`) as DbRow[];
    for (const row of rows) {
      const edge = this.mapRepoEdgeRow(row);
      if (
        edge.importedNames.includes(cleanSymbol) ||
        edge.importedNames.includes('*')
      ) {
        edgeMap.set(edge.id, edge);
      }
    }
  }

  return Array.from(edgeMap.values());
}

export function getRepoIndexStats(this: Port, workspacePath: string): RepoIndexStats {
  const fileRow = this.db
    .prepare(
      `
        SELECT COUNT(*) AS file_count, MAX(indexed_at) AS last_indexed_at
        FROM repo_files
        WHERE workspace_path = ?
      `
    )
    .get(workspacePath) as DbRow | undefined;

  const symRow = this.db
    .prepare('SELECT COUNT(*) AS symbol_count FROM repo_symbols WHERE workspace_path = ?')
    .get(workspacePath) as DbRow | undefined;

  const edgeRow = this.db
    .prepare('SELECT COUNT(*) AS edge_count FROM repo_edges WHERE workspace_path = ?')
    .get(workspacePath) as DbRow | undefined;

  const lastRaw = fileRow?.last_indexed_at;
  return {
    workspacePath,
    fileCount: asNumber(fileRow?.file_count, 0),
    symbolCount: asNumber(symRow?.symbol_count, 0),
    edgeCount: asNumber(edgeRow?.edge_count, 0),
    lastIndexedAt:
      typeof lastRaw === 'number' || typeof lastRaw === 'bigint' ? Number(lastRaw) : null,
  };
}

export function queryRepoEdgesByColumn(this: Port,
  workspacePath: string,
  column: 'source_rel_path' | 'resolved_rel_path',
  relPaths: string[]
): RepoEdgeRecord[] {
  if (relPaths.length === 0) return [];
  const results: RepoEdgeRecord[] = [];
  const chunkSize = 150;
  for (let i = 0; i < relPaths.length; i += chunkSize) {
    const chunk = relPaths.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `
          SELECT * FROM repo_edges
          WHERE workspace_path = ? AND ${column} IN (${placeholders})
        `
      )
      .all(workspacePath, ...chunk) as DbRow[];
    for (const row of rows) {
      results.push(this.mapRepoEdgeRow(row));
    }
  }
  return results;
}

export function listRepoEdgesFromFiles(this: Port, workspacePath: string, sourceRelPaths: string[]): RepoEdgeRecord[] {
  return this.queryRepoEdgesByColumn(workspacePath, 'source_rel_path', sourceRelPaths);
}

export function listRepoEdgesToFiles(this: Port, workspacePath: string, targetRelPaths: string[]): RepoEdgeRecord[] {
  return this.queryRepoEdgesByColumn(workspacePath, 'resolved_rel_path', targetRelPaths);
}
