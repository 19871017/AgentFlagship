/** 交接单允许离线保存。禁止添加工作区、目标原文、命令输出或模型消息。 */
export type DeliveryReason = 'ACTIVE' | 'RETURNED' | 'WORK_INCOMPLETE' | 'CHECK_PERMISSION'
  | 'REVIEW_UNAVAILABLE' | 'MISSING_DEPENDENCY' | 'INCOMPLETE_DIFF' | 'INSUFFICIENT_EVIDENCE'
  | 'REWORK' | 'AWAITING_MERGE' | 'MERGED' | 'NO_CODE' | 'INTERRUPTED' | 'CANCELLED';
export interface DeliveryReceipt {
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
