import { createHash } from 'node:crypto';
import { z } from 'zod';
import { supportsWorkspaceRole, type CheckName, type DispatchPreview, type ProposedTask,
  type TeamCatalog, type TeamTemplate, type TeamPreview, type WorkRole } from '@agent-office/shared';

const member = z.object({ id:z.string().min(1).max(48),
  roles:z.array(z.enum(['design','implement','verify','docs','other'])).min(1).max(5) }).strict();
const schema = z.object({
  schema:z.literal('agentflagship-team-v1'),name:z.string().trim().min(1).max(48).regex(/^[\p{L}\p{N} _.·-]+$/u),
  mode:z.enum(['solo','pair','parallel']),members:z.array(member).min(1).max(6),routing:z.enum(['by-role','balanced']),
  acceptance:z.object({independent:z.literal(true),checks:z.array(z.enum(['test','typecheck','build'])).min(1).max(3)}).strict(),
}).strict();
const unique = (items: string[]) => new Set(items).size === items.length;
export function parseTeam(value: unknown): TeamTemplate {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error('模板无效：' + (issue.path.join('.') || '根对象') + ' 格式、版本或字段不受支持。仅接受 v1、固定角色和独立验收规则。');
  }
  const team = result.data;
  if (!unique(team.members.map(m=>m.id))) throw new Error('模板成员不能重复');
  if (team.members.some(m=>!supportsWorkspaceRole(m.id))) throw new Error('存在没有工作区适配的成员');
  if (!unique(team.acceptance.checks) || team.members.some(m=>!unique(m.roles))) throw new Error('验收检查或角色重复');
  if ((team.mode==='parallel') !== (team.members.length>=2)) throw new Error('单人/双成员模式需一名执行成员，多成员并行需至少两名执行成员');
  return team;
}

export interface TeamContext {
  dispatch: DispatchPreview;
  tasks: ProposedTask[];
  checks: CheckName[];
  reviewer: string;
  reviewReady: boolean;
  concurrency: number;
}
const roles: WorkRole[] = ['implement','docs','design','verify','other'];
export function teamCatalog(ctx: TeamContext): TeamCatalog {
  const candidates = ctx.dispatch.hints[0]?.candidates ?? [];
  const builtins = (['solo','pair','parallel'] as const).map((mode,i)=>{
    const name=['单人快速修复','双成员评审','多成员并行开发'][i];
    const size=mode==='parallel'?Math.min(3, candidates.length):1;
    if (!candidates.length || (mode==='parallel' && candidates.length<2)) return {name,reason:mode==='parallel'?'至少需要两名空闲执行成员':'缺少空闲执行成员'};
    const checks: CheckName[] = mode==='solo' ? ['test'] : mode==='pair' ? ['test','typecheck'] : ['test','build'];
    // Fixed order is configuration, not an evidence-based recommendation.
    const template: TeamTemplate = {schema:'agentflagship-team-v1',name,mode,
      members:candidates.slice(0,size).map(id=>({id,roles:[...roles]})),routing:mode==='parallel'?'balanced':'by-role',
      acceptance:{independent:true,checks}};
    return {name,template};
  });
  return {builtins,candidates,checks:ctx.checks,reviewer:ctx.reviewer};
}

export function previewTeam(ctx: TeamContext, value: unknown): TeamPreview {
  const template = parseTeam(value);
  const { checks, reviewer, dispatch, tasks } = ctx;
  if (template.members.some(m=>m.id===reviewer)) throw new Error('复核人不得参与交付');
  if (!ctx.reviewReady) throw new Error('独立主控复核不可用，请核对当前主控及项目授权。模板不会自动授权。');
  const missing = template.acceptance.checks.filter(c=>!checks.includes(c));
  if (missing.length) throw new Error('本项目尚未授权验收检查：'+missing.join('、')+'。请先在路由设置核对，模板不会自动授权。');
  const unavailable = template.members.filter(m=>!dispatch.hints.every(h=>h.candidates.includes(m.id)));
  if (unavailable.length) throw new Error('成员未就绪或额度不足：'+unavailable.map(m=>m.id).join('、'));
  const warnings: string[]=[];
  const used = new Map<string, number>();
  const assignments = tasks.map(task=>{
    const hint = dispatch.hints.find(h=>h.taskId===task.id);
    const role:WorkRole=task.role ?? 'other';
    const matching = template.members.filter(m=>m.roles.includes(role));
    if (!matching.length || !hint) throw new Error('任务 '+task.id+' 缺少匹配角色：'+role);
    if (template.routing==='balanced') matching.sort((a,b)=>(used.get(a.id)??0)-(used.get(b.id)??0));
    const member=matching[0].id;
    used.set(member,(used.get(member)??0)+1);
    const sample=hint.samples.find(s=>s.member===member && s.role===role);
    return {taskId:task.id,member,role,first:sample?.first??0,tasks:sample?.tasks??0,
      recommended:!!sample && sample.tasks>=5 && hint.suggested===member};
  });
  if (template.mode==='parallel') {
    if (ctx.concurrency<2) warnings.push('项目并发上限为 1，实际串行。');
    if (new Set(assignments.filter((_,i)=>!tasks[i].dependsOn?.length).map(a=>a.member)).size<2)
      warnings.push('当前依赖和角色不足以同时起跑两名成员，按任务图排队。');
  }
  const required=[...checks]; // Template checks are a minimum; never weaken existing checks.
  const stamp=createHash('sha256').update(JSON.stringify([dispatch.stamp,reviewer,template,assignments,required,ctx.concurrency])).digest('hex');
  return { template, stamp, reviewer, assignments, required, warnings };
}

export function confirmTeam(ctx:TeamContext, value:unknown) {
  const result=z.object({template:z.unknown(),stamp:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(value);
  if (!result.success) throw new Error('团队模板确认缺少有效预览');
  const preview=previewTeam(ctx,result.data.template);
  if (result.data.stamp!==preview.stamp) throw new Error('方案、成员、项目历史或验收规则已变化，请重新预览模板');
  return preview;
}
