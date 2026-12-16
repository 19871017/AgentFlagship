import { BUILTIN_CLI_LIST } from '../scanner/cli-scanner.js';
import { supportsWorkspaceRole, classifyModelTier, type AgentInfo, type ProposedTask, type RecoverySuggestion, type RecoveryTask } from '@agent-office/shared';
import type { ReviewRunOptions } from './run-review.js';

export function affectedTasks(tasks: readonly ProposedTask[], targets: Iterable<string>): Set<string> {
  // 未知目标保留给返工入口校验，不能静默跳过后执行剩余子集。
  const affected = new Set(targets);
  const downstream = new Map<string, string[]>();
  for (const task of tasks) {
    for (const parent of task.dependsOn ?? []) {
      const children = downstream.get(parent) ?? [];
      children.push(task.id);
      downstream.set(parent, children);
    }
  }
  for (const id of affected) {
    for (const child of downstream.get(id) ?? []) affected.add(child);
  }
  return affected;
}

const cost = { free: 0, cheap: 1, standard: 2, flagship: 3 };
function modelCost(agent?: AgentInfo): number | undefined {
  const model = agent?.quota?.modelId?.trim() || agent?.modelId?.trim();
  return model ? cost[classifyModelTier(model).tier] : undefined;
}

export function roleMatches(task: ProposedTask, id:string) {
  const workspace = ['verify','implement','docs'].includes(task.role ?? '') || task.writeScope?.length || task.targetFiles?.length;
  return !workspace || !BUILTIN_CLI_LIST.some(tool=>tool.id===id) || supportsWorkspaceRole(id);
}

function available(agent: AgentInfo): boolean {
  return agent.installed && agent.status !== 'OFFLINE' && (agent.kind !== 'cli' || !!agent.executablePath?.trim()) &&
    (agent.quota?.remainingPercent ?? 100) > 0 && (agent.quota?.remainingTokens ?? 1) > 0;
}

function checkpointCeiling(model: string) {
  return !model || model === 'unknown' || model === 'default-model' ? cost.free : cost[classifyModelTier(model).tier];
}

export function canResumeWith(task: ProposedTask, agent: AgentInfo | undefined, previousModel: string, route?: string): boolean {
  if (!agent || !available(agent) || agent.kind !== 'cli' || agent.providerId || !roleMatches(task, agent.id)) return false;
  const model = route ?? (agent.quota?.modelId?.trim() || agent.modelId?.trim() || 'default-model');
  return model === previousModel || (model !== 'default-model' && model !== 'unknown' &&
    cost[classifyModelTier(model).tier] <= checkpointCeiling(previousModel));
}

export function alternatives(agents: AgentInfo[], lockedId: string, task: ProposedTask, previousModel?: string): RecoverySuggestion['alternatives'] {
  // 无法核对原成员费用档位时，只允许明确标记免费的候选。确认时仍要再次核对路由及授权。
  const ceiling = previousModel === undefined ? modelCost(agents.find(agent => agent.id === lockedId)) ?? cost.free
    : checkpointCeiling(previousModel);
  return agents.filter(agent => agent.id !== lockedId && roleMatches(task,agent.id) && agent.kind === 'cli' && !agent.providerId &&
    !agent.isSupervisor && agent.status === 'IDLE' && available(agent) && (modelCost(agent) ?? Infinity) <= ceiling)
    .map(agent => ({ id: agent.id, name: agent.displayName }));
}

export function suggestAdjustment(input: {
  tasks: ProposedTask[]; rows: RecoveryTask[]; locks: Record<string, string>;
  agents: AgentInfo[]; invalidated: string[]; failure?: string;
  exitModels?: Map<string, string>;
}): RecoverySuggestion | undefined {
  const { tasks, rows, locks, agents, invalidated, failure } = input;
  const byId = new Map(rows.map(row => [row.id, row]));
  const offline = tasks.find(task => {
    const {id} = task;
    const row = byId.get(id);
    if (!row || !['pending', 'retry', 'waiting'].includes(row.status) || !Object.hasOwn(locks, id) || !locks[id]) return false;
    const model = input.exitModels?.get(id);
    if (model !== undefined) return !canResumeWith(task, agents.find(a => a.id === locks[id]), model);
    return !agents.some(agent => agent.id === locks[id] && roleMatches(task,agent.id) && available(agent));
  });
  const exits = rows.filter(r => r.status === 'retry' && r.checkpoint);
  const retry = tasks.find(t => exits.some(r => r.id === t.id && r.checkpoint?.agentId === locks[t.id]));
  if (!failure && !offline && !retry && !invalidated.length) return undefined;

  const roots = [...invalidated, ...exits.map(row => row.id)];
  if (offline && !failure) roots.push(offline.id);
  const scope = affectedTasks(tasks, roots);
  const affected = tasks.filter(task => scope.has(task.id)).map(task => task.id);
  const preserved = tasks.filter(task => !scope.has(task.id) && byId.get(task.id)?.status === 'reuse').map(task => task.id);
  const evidence = (reason: string): RecoverySuggestion => ({ kind: 'evidence', reason, affected, preserved, alternatives: [] });
  if (failure) return evidence('检查未通过，缺少失败检查与具体任务的对应记录。请核对检查输出和候选提交，暂不重跑。');
  if (affected.some(id => {
    const row = byId.get(id);
    return row && (row.attempts >= 3 || row.remaining <= 0);
  })) return evidence('受影响的任务已用尽尝试次数。请保留已有成果，人工核对。');
  if (scope.size !== affected.length || affected.some(id => {
    const row = byId.get(id);
    return !row || row.status === 'blocked' || row.status === 'running';
  })) return evidence('受影响任务的执行情况尚未核实，请先核对任务记录和执行器状态。');

  if (offline) {
    const choices = alternatives(agents, locks[offline.id], offline, input.exitModels?.get(offline.id));
    const reason = input.exitModels?.has(offline.id)
      ? '接手成员不可用或模型费用档已升高，请核对配置或选择符合条件的成员。'
      : choices.length ? '锁定成员当前不可用，可等待恢复或单独确认改派。' : '锁定成员当前不可用，暂无符合条件的替代成员，请等待恢复。';
    return { kind: 'offline', taskId: offline.id, affected, preserved, alternatives: choices, reason };
  }
  if (retry) {
    const choices = alternatives(agents, locks[retry.id], retry, input.exitModels?.get(retry.id));
    return {kind:'exit', taskId:retry.id, affected, preserved, alternatives:choices,
      reason: choices.length ? '可由原成员重试，或先确认改派给不升费用档的成员。' : '可确认由原成员重试，暂无合适的替代成员。'};
  }
  return { kind: 'dependency', affected, preserved, alternatives: [],
    reason: '交付或验收输入已变化，请确认后只重新处理失效任务及其下游。' };
}

// 只允许选择对应阻塞类型的说明，避免自由文本伪造授权、费用或执行结果。
const explanations = {
  exit: ['成员进程已退出。', '未交付的修改不会自动带入。'],
  offline: ['指定成员暂时不可用。', '系统会保留原有的成员限制。'],
  dependency: ['依赖旧交付的结论需要重新核对。', '独立任务不受这次输入变化影响。'],
  evidence: ['现有记录不足以支持自动重试。', '请先核对现场再决定下一步。'],
};

export async function explainAdjustment(suggestion: RecoverySuggestion, callModel?: ReviewRunOptions['callModel']): Promise<RecoverySuggestion> {
  if (!callModel) return suggestion;
  const choices = explanations[suggestion.kind];
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 5_000);
    });
    const reply = await Promise.race([timeout, callModel({
      signal: controller.signal,
      system: '从 choices 中原样选择一句最符合当前阻塞情况的中文说明。只返回 JSON 对象 {"reason":"所选句子"}，不得添加其他内容或执行操作。',
      prompt: JSON.stringify({ kind: suggestion.kind, affected: suggestion.affected.length, preserved: suggestion.preserved.length,
        alternatives: suggestion.alternatives.length, choices }),
    })]);
    if (controller.signal.aborted || typeof reply !== 'string' || reply.length > 256) return suggestion;
    const parsed = JSON.parse(reply);
    if (!parsed || Object.keys(parsed).length !== 1 || !choices.includes(parsed.reason)) return suggestion;
    return { ...suggestion, reason: `${parsed.reason}${suggestion.reason}` };
  } catch {
    return suggestion;
  } finally {
    clearTimeout(timer);
  }
}
