import type { MemberProfile } from './insights.js';

export interface DispatchHint {
  taskId: string;
  candidates: string[];
  samples: MemberProfile[];
  suggested?: string;
  reason: string;
}
export interface DispatchPreview { stamp: string; hints: DispatchHint[] }
export interface DispatchChoice {
  taskId: string;
  action: 'accept' | 'decline' | 'change';
  member?: string;
}
export interface DispatchSelection { stamp: string; choices: DispatchChoice[] }
export interface DispatchDecision extends DispatchChoice {
  suggested: string;
  first: number;
  tasks: number;
}
