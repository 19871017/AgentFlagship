/** 仅持久化核对所需元数据，回执原文仍由原线程保管。 */
export interface RunAttempt {
  id: string;
  taskId: string;
  threadId: string;
  agentId: string;
  input: string;
  dependencies: Record<string, string>;
  path: string;
  branch: string;
  startedAt: number;
  exitedAt?: number;
  exitCode?: number | null;
  before?: string;
  after?: string;
  receipt?: string;
  invalidated?: boolean;
  files?: string[];
  fileCount?: number;
  rework?: 'direct' | 'downstream';
  /** 只记录真实 CLI 退出；成本上限来自当次路由，而不是重启后的成员配置。 */
  checkpoint?: { kind: 'cli-exit'; model: string; pendingThreadId?: string };
}
export interface RunEvidence extends Pick<import('@agent-office/shared').DeliveryReceipt,'preflight'|'coverage'|'impact'|'quality'> {
  calls?: import('@agent-office/shared').CallEntry[];
  qualityRequired: boolean;
  taskThreads: Record<string, string>;
  attempts: RunAttempt[];
  creatingCandidate: boolean;
  resumed: boolean;
  review: {sha: string; checks: string[]; passed: boolean; reasons: string[]};
  publishIntent: string;
  blockReason: 'WORK_INCOMPLETE' | 'CHECK_PERMISSION' | 'REVIEW_UNAVAILABLE' | 'MISSING_DEPENDENCY' | 'INCOMPLETE_DIFF' | 'INSUFFICIENT_EVIDENCE';
  feedbackId: string;
  settled: boolean;
  dismissed: boolean;
}
