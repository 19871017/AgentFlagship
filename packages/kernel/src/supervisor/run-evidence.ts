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
}
export interface RunEvidence {
  taskThreads: Record<string, string>;
  attempts: RunAttempt[];
  creatingCandidate: boolean;
  resumed: boolean;
  review: {sha: string; checks: string[]; passed: boolean; reasons: string[]};
  publishIntent: string;
  feedbackId: string;
  settled: boolean;
  dismissed: boolean;
}
