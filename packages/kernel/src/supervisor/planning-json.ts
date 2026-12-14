import type { AgentInfo, ProposedTask, PlanPayload } from '@agent-office/shared';
import { validateTaskGraph } from './task-graph.js';

export interface PlanDraftResult extends Pick<PlanPayload, 'planningInfo' | 'remainingStages'> {
  planMarkdown: string;
  proposedTasks: ProposedTask[];
  graphVersion?: 1;
  planningDiagnostics?: string[];
}

function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON 值必须为对象');
  return value as Record<string, unknown>;
}

function readText(value: unknown, field: string, maxLength = 16_000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new Error(`${field} 须为非空文本且不超过 ${maxLength} 字符`);
  }
  return value.trim();
}

function readList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())) {
    throw new Error(`${field} 须为非空文本项组成的数组`);
  }
  return (value as string[]).map((item) => item.trim());
}

export function parsePlanJson(rawText: string, workers: AgentInfo[]): PlanDraftResult {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let raw: unknown;
  try {
    raw = JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    throw new Error('JSON 不完整或无法解析');
  }
  const parsed = asObject(raw);
  const planMarkdown = readText(parsed.planMarkdown, 'planMarkdown');
  if (!Array.isArray(parsed.proposedTasks) || parsed.proposedTasks.length < 1 || parsed.proposedTasks.length > 120) {
    throw new Error('proposedTasks 须为包含 1–120 个子任务的数组');
  }
  const tasks = parsed.proposedTasks.map((value: unknown, index): ProposedTask => {
    const task = asObject(value);
    const id = readText(task.id, 'id', 64);
    const role = task.role;
    if (role !== 'design' && role !== 'implement' && role !== 'verify' && role !== 'docs') {
      throw new Error(`任务 ${id} 的 role 无效`);
    }
    const requestedId = readText(task.agentId, 'agentId', 120);
    const worker = workers.find((item) => item.installed && (item.id === requestedId || item.name === requestedId));
    if (!worker) throw new Error(`任务 ${id} 的 agentId 不在可用成员清单中`);
    const writeScope = readList(task.writeScope, 'writeScope');
    if (role === 'verify' && writeScope.length > 0) throw new Error(`验证任务 ${id} 的 writeScope 必须为空`);
    const expectedArtifacts = task.expectedArtifacts === undefined ? undefined : readList(task.expectedArtifacts, 'expectedArtifacts');
    if (expectedArtifacts?.some((item) => item.length > 1000) || (expectedArtifacts?.length ?? 0) > 12) {
      throw new Error(`任务 ${id} 的 expectedArtifacts 超出长度限制`);
    }
    return {
      id, role, agentId: worker.id, agentName: worker.displayName,
      title: readText(task.title, 'title', 200),
      executionSpec: readText(task.executionSpec, 'executionSpec'),
      targetFiles: task.targetFiles === undefined ? [] : readList(task.targetFiles, 'targetFiles'),
      writeScope,
      dependsOn: readList(task.dependsOn, 'dependsOn'),
      acceptanceCriteria: readList(task.acceptanceCriteria, 'acceptanceCriteria'),
      ...(expectedArtifacts ? { expectedArtifacts } : {}),
      estimatedOrder: index + 1,
    };
  });
  const graph = validateTaskGraph(tasks, { strict: true, fullPlan: true });
  if (graph.length <= 12) return { planMarkdown, proposedTasks: graph, graphVersion: 1 };
  // 先校验全图，再按拓扑顺序切分。保留后续阶段的跨阶段依赖以便核查。
  const ordered: ProposedTask[] = [];
  const seen = new Set<string>();
  while (ordered.length < graph.length) {
    const task = graph.find(t => !seen.has(t.id) && t.dependsOn?.every(id => seen.has(id)));
    if (!task) throw new Error('任务图无法分阶段');
    ordered.push({ ...task, estimatedOrder: ordered.length % 12 + 1 });
    seen.add(task.id);
  }
  const proposedTasks = ordered.splice(0, 12);
  const remainingStages: ProposedTask[][] = [];
  while (ordered.length) remainingStages.push(ordered.splice(0, 12));
  return { planMarkdown, proposedTasks, remainingStages, graphVersion: 1 };
}
