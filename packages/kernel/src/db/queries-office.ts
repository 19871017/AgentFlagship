import { randomUUID } from 'node:crypto';
import {
  DEFAULT_OFFICE3D_DIY_CONFIG,
  type Office3DDiyAnimation,
  type Office3DDiyConfig,
  type Office3DDiyItem,
  type Office3DDiyMaterial,
  type Office3DDiyShape,
  type Office3DLightingMode,
} from '@agent-office/shared';
import { type DbRow, asNumber, safeParseJson, OFFICE3D_DIY_CONFIG_KEY } from './repository-records.js';

import type { RepositoryPorts } from './repository.js';

type Port = Pick<RepositoryPorts,
  'db' |
  'getOffice3DDiyConfig' |
  'sanitizeOffice3DDiyItems'
>;

export function sanitizeOffice3DDiyItems(this: Port, raw: unknown): Office3DDiyItem[] {
  if (!Array.isArray(raw)) return [];
  const validShapes = new Set<Office3DDiyShape>([
    'box',
    'cylinder',
    'sphere',
    'cone',
    'torus',
    'pyramid',
    'server_rack',
    'big_screen',
    'cat_bed',
    'trophy',
    'floor_lamp',
    'glb',
  ]);
  const validMaterials = new Set<Office3DDiyMaterial>(['matte', 'metal', 'glass', 'neon']);
  const validAnimations = new Set<Office3DDiyAnimation>(['none', 'spin', 'float']);
  const clampNum = (v: unknown, min: number, max: number, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };

  const clean: Office3DDiyItem[] = [];
  for (const entry of raw.slice(0, 60)) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const shape = validShapes.has(obj.shape as Office3DDiyShape)
      ? (obj.shape as Office3DDiyShape)
      : 'box';
    const material = validMaterials.has(obj.material as Office3DDiyMaterial)
      ? (obj.material as Office3DDiyMaterial)
      : 'matte';
    const animation = validAnimations.has(obj.animation as Office3DDiyAnimation)
      ? (obj.animation as Office3DDiyAnimation)
      : 'none';
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 48)
        : `diy_${randomUUID().slice(0, 8)}`;
    const name =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim().slice(0, 48)
        : shape;
    const color =
      typeof obj.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(obj.color.trim())
        ? obj.color.trim()
        : '#38bdf8';

    clean.push({
      id,
      name,
      shape,
      x: clampNum(obj.x, 0.2, 15.8, 8),
      y: clampNum(obj.y, 0, 4, 0),
      z: clampNum(obj.z, 0.2, 11.8, 6),
      sx: clampNum(obj.sx, 0.2, 5, 1),
      sy: clampNum(obj.sy, 0.2, 5, 1),
      sz: clampNum(obj.sz, 0.2, 5, 1),
      rotationY: clampNum(obj.rotationY, -360, 360, 0),
      color,
      material,
      animation,
      ...(typeof obj.glbUrl === 'string' && obj.glbUrl.trim()
        ? { glbUrl: obj.glbUrl.trim().slice(0, 500) }
        : {}),
      visible: obj.visible !== false,
    });
  }
  return clean;
}

export function getOffice3DDiyConfig(this: Port): Office3DDiyConfig {
  try {
    const stmt = this.db.prepare('SELECT value_json, updated_at FROM app_settings WHERE key = ?');
    const row = stmt.get(OFFICE3D_DIY_CONFIG_KEY) as DbRow | undefined;
    if (!row) {
      return { ...DEFAULT_OFFICE3D_DIY_CONFIG, items: [] };
    }
    const parsed = safeParseJson<Partial<Office3DDiyConfig>>(row.value_json, {});
    const lightingMode: Office3DLightingMode =
      parsed.lightingMode === 'on' || parsed.lightingMode === 'off' ? parsed.lightingMode : 'auto';
    const avatarGlbUrl =
      typeof parsed.avatarGlbUrl === 'string' && parsed.avatarGlbUrl.trim()
        ? parsed.avatarGlbUrl.trim().slice(0, 500)
        : undefined;
    return {
      lightingMode,
      items: this.sanitizeOffice3DDiyItems(parsed.items),
      ...(avatarGlbUrl ? { avatarGlbUrl } : {}),
      updatedAt: asNumber(row.updated_at),
    };
  } catch {
    return { ...DEFAULT_OFFICE3D_DIY_CONFIG, items: [] };
  }
}

export function saveOffice3DDiyConfig(this: Port, input: Partial<Office3DDiyConfig>): Office3DDiyConfig {
  const current = this.getOffice3DDiyConfig();
  const lightingMode: Office3DLightingMode =
    input.lightingMode === 'auto' || input.lightingMode === 'on' || input.lightingMode === 'off'
      ? input.lightingMode
      : current.lightingMode;
  const items =
    input.items !== undefined ? this.sanitizeOffice3DDiyItems(input.items) : current.items;
  const avatarGlbUrl =
    input.avatarGlbUrl !== undefined
      ? typeof input.avatarGlbUrl === 'string' && input.avatarGlbUrl.trim()
        ? input.avatarGlbUrl.trim().slice(0, 500)
        : undefined
      : current.avatarGlbUrl;
  const now = Date.now();
  const next: Office3DDiyConfig = {
    lightingMode,
    items,
    ...(avatarGlbUrl ? { avatarGlbUrl } : {}),
    updatedAt: now,
  };

  this.db
    .prepare(
      `
      INSERT OR REPLACE INTO app_settings (key, value_json, updated_at)
      VALUES (?, ?, ?)
    `
    )
    .run(OFFICE3D_DIY_CONFIG_KEY, JSON.stringify(next), now);

  return next;
}
