import { createHash } from 'node:crypto';
import { supportsWorkspaceRole, type AgentInfo, type DispatchDecision, type DispatchHint,
  type DispatchPreview, type DispatchSelection, type MemberProfile, type ProposedTask } from '@agent-office/shared';

/** The ranking uses same-role worker returns, not whole-run acceptance or model cost. */
export function previewDispatch(context: string[], tasks: ProposedTask[], agents: AgentInfo[], profiles: MemberProfile[]): DispatchPreview {
  const ready = agents.filter(a => !a.isSupervisor && a.installed && a.kind === 'cli' && a.status === 'IDLE' &&
    a.executablePath && supportsWorkspaceRole(a.id) && (a.quota?.remainingTokens ?? 1) > 0 && (a.quota?.remainingPercent ?? 1) > 0);
  const candidates = [...new Set(ready.map(a => a.id))].sort();
  const hints = tasks.map((task): DispatchHint => {
    const samples = profiles.filter(p => p.role === task.role && candidates.includes(p.member))
      .sort((a,b) => b.first/b.tasks-a.first/a.tasks || b.tasks-a.tasks || a.member.localeCompare(b.member));
    const row = {taskId:task.id, candidates, samples};
    if (!task.role) return {...row,reason:'任务未标注角色，不跨角色推断。'};
    if (!candidates.length) return {...row,reason:'没有空闲且额度可用的工作区 CLI。'};
    const [best,second] = samples.filter(p => p.tasks >= 5);
    if (!best) return {...row,reason:'样本不足：没有可用成员达到同角色 5 项任务。'};
    if (best.first*5 < best.tasks*4) return {...row,reason:'一次回传率未达到 80%，不推荐。'};
    if (second && 10*(best.first*second.tasks-second.first*best.tasks) < best.tasks*second.tasks)
      return {...row,reason:'前两名一次回传率差距不足 10 个百分点，不区分优先级。'};
    return {...row,suggested:best.member,reason:second ? '一次回传率领先至少 10 个百分点。' : '只有该成员达到样本门槛，不能据此认定最优。'};
  });
  // Bind decisions to the exact card and the evidence shown. Never persist client-provided scores.
  const stamp = createHash('sha256').update(JSON.stringify([context,tasks,hints])).digest('hex');
  return {stamp,hints};
}

export function resolveDispatch(preview: DispatchPreview, request: DispatchSelection): DispatchDecision[] {
  if (!request || request.stamp !== preview.stamp || !Array.isArray(request.choices) ||
      !request.choices.length || request.choices.length > preview.hints.length)
    throw new Error('派工建议已变化或选择无效，请刷新建议后再确认。');
  const seen = new Set<string>();
  return request.choices.map(choice => {
    const row = preview.hints.find(h => h.taskId === choice?.taskId);
    if (!row?.suggested || seen.has(row.taskId)) throw new Error('任务重复或没有可采纳的建议。');
    seen.add(row.taskId);
    const {action,member} = choice;
    const valid = (action === 'change' && !!member && row.candidates.includes(member) && member !== row.suggested) ||
      (action === 'accept' && member === row.suggested) || (action === 'decline' && member === undefined);
    if (!valid)
      throw new Error('派工选择无效，请重新选择成员。');
    const {first,tasks} = row.samples.find(s => s.member === row.suggested)!;
    return {taskId:row.taskId,action,suggested:row.suggested,first,tasks,
      member:action === 'accept' ? row.suggested : member};
  });
}
