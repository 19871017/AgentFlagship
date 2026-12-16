/** Aggregate-only contract. No workspace, free text, model, session or task identifiers. */
export type WorkRole = 'design' | 'implement' | 'verify' | 'docs' | 'other';
export interface MemberProfile {
  member: string;
  quality?: { accepted:number; reworked:number; downstream:number; priced:number; amounts:Partial<Record<'USD'|'CNY',number>> };
  role: WorkRole;
  tasks: number;
  first: number;
  returned: number;
  retried: number;
  medianMs: number | null;
  timed: number;
}
export interface Cohort {
  runs: number;
  passed: number;
  merged: number;
  retried: number;
  medianMs: number | null;
  timed: number;
}
export interface ProjectInsights {
  schema: 'project-observations-v1';
  excluded: { unfinished: number; incomplete: number; handoff: number };
  decisions: { accepted:number; declined:number; changed:number; followed:number; diverged:number; pending:number };
  profiles: MemberProfile[];
  single: Cohort;
  team: Cohort;
  matched: { roles: WorkRole[]; single: Cohort; team: Cohort }[];
  recent: { mode: 'single'|'team'; tasks: number; retried: boolean; outcome: 'merged'|'passed'|'blocked'|'rework' }[];
}
