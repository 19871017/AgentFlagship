/** 交接单允许离线保存。禁止添加工作区、目标原文、命令输出或模型消息。 */
export type DeliveryReason = 'ACTIVE' | 'RETURNED' | 'WORK_INCOMPLETE' | 'CHECK_PERMISSION'
  | 'REVIEW_UNAVAILABLE' | 'MISSING_DEPENDENCY' | 'INCOMPLETE_DIFF' | 'INSUFFICIENT_EVIDENCE'
  | 'REWORK' | 'AWAITING_MERGE' | 'MERGED' | 'NO_CODE' | 'INTERRUPTED' | 'CANCELLED';
export interface DeliveryReceipt {
  usage?: import('./accounting.js').CallSummary;
  preflight?: VerificationPlan;
  coverage?: DiffCoverage;
  impact?: ReviewImpact[];
  sessionId: string;
  runId: string;
  revision: number;
  reason: DeliveryReason;
  execution: 'working' | 'returned' | 'incomplete' | 'unknown';
  review: 'waiting' | 'passed' | 'rework' | 'blocked' | 'none';
  integration: 'pending' | 'merged' | 'none';
  completed: number;
  total: number;
  baseline?: string;
  candidate?: string;
  branch?: string;
  target?: string;
  authorized: string[];
  verified: string[];
  canCheck: boolean;
  attention: boolean;
}

export interface VerificationPlan {
  sha: string;
  manager: string;
  locks: string[];
  scripts: string[];
  lockHash?: string;
  eligible: boolean;
  note: string;
  results?: { name: string; status: 'passed'|'failed'|'missing'|'unknown'; exitCode: number|null }[];
}
export interface DiffBlock { sha: string; index: number; bytes: number; digest: string; files?: number[] }
export interface DiffCoverage {
  sha: string;
  bytes?: number;
  files: { name: string; from?: string; bytes?: number; binary: boolean; removed: boolean }[];
  inventoryComplete: boolean;
  readable: boolean;
  blocks: DiffBlock[];
  expected: number;
  constraints: string[];
}
export interface ReviewImpact {
  sha: string;
  criterion: string;
  label?: string;
  direct: string[];
  downstream: string[];
  threads: string[];
}
