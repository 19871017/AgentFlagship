import type { WorkRole } from './insights.js';
export type CheckName = 'test' | 'typecheck' | 'build';
export interface TeamTemplate {
  schema: 'agentflagship-team-v1';
  name: string;
  mode: 'solo' | 'pair' | 'parallel';
  // Slot order is explicit; a missing member is never silently replaced.
  members: Array<{ id: string; roles: WorkRole[] }>;
  routing: 'by-role' | 'balanced';
  acceptance: { independent: true; checks: CheckName[] };
}
export interface TeamChoice { template: TeamTemplate; stamp: string }
export interface TeamPreview extends TeamChoice {
  assignments: Array<{ taskId: string; member: string; role: WorkRole; first: number; tasks: number; recommended: boolean }>;
  reviewer: string;
  required: CheckName[];
  warnings: string[];
}
export interface TeamCatalog {
  candidates: string[];
  checks: CheckName[];
  reviewer: string;
  builtins: Array<{ name: string; template?: TeamTemplate; reason?: string }>;
}
