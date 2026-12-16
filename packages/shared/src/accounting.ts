import type { AgentInfo } from './store-types.js';
import type { ProposedTask } from './protocol.js';
import { supportsWorkspaceRole } from './store-types.js';

export interface UnitRate {
  asOf:string;
  currency:'USD'|'CNY';
  inputPerMillion:number;
  outputPerMillion:number;
}
export interface CallEntry {
  id:string;
  role:'planning'|'worker'|'review';
  attempt:number;
  task?:string;
  model:string;
  channel:'api'|'cli';
  source:'api'|'cli'|'mixed'|'estimated'|'unknown';
  status:'pending'|'completed'|'failed'|'interrupted';
  input?:number;
  output?:number;
  rate?:UnitRate;
  elapsedMs?:number;
}
export function tally(entries:readonly CallEntry[]) {
  // Each logical attempt owns one slot. Stream updates replace, never add.
  const unique = new Map(entries.map(e=>[e.id,e]));
  const amounts:Partial<Record<UnitRate['currency'],number>>={};
  let input=0, output=0, unpriced=0, missing=0, estimated=0;
  const rows = [...unique.values()].map(e=>{
    input+=e.input ?? 0;
    output+=e.output ?? 0;
    if (e.input===undefined || e.output===undefined) missing++;
    if (e.source==='estimated' || e.source==='mixed') estimated++;
    const r=e.rate;
    let amount:number|null=null;
    if (r && e.channel==='api' && e.source==='api' && e.input!==undefined && e.output!==undefined) {
      amount=(r.inputPerMillion*e.input+r.outputPerMillion*e.output)/1e6;
      amounts[r.currency]=(amounts[r.currency] ?? 0)+amount;
    } else unpriced++;
    return {...e,amount};
  });
  return {rows,input,output,amounts,unpriced,missing,estimated};
}
export type CallSummary=ReturnType<typeof tally>;

export function advisePlan(tasks:ProposedTask[],agents:AgentInfo[],limit:number,
  locks:Record<string,string>={},callBudget?:number) {
  const reasons:string[]=[];
  const declined:string[]=[];
  const members=agents.filter(a=>{
    const why=a.isSupervisor?'主控保留':!a.installed || a.status!=='IDLE'?'未就绪':
      a.kind!=='cli'||!a.executablePath||!supportsWorkspaceRole(a.id)?'无工作区适配':
      (a.quota?.remainingTokens ?? 1)<=0 || (a.quota?.remainingPercent ?? 1)<=0?'额度不足':null;
    if(why) declined.push(a.displayName+'：'+why);
    return !why;
  });
  const ready=tasks.filter(t=>!t.dependsOn?.length);
  const locked=Object.values(locks);
  const waiting=locked.some(id=>!members.some(m=>m.id===id));
  // Budget is a user-supplied *preview* of worker starts, never a billing promise.
  if (callBudget!==undefined && (!Number.isInteger(callBudget) || callBudget<tasks.length))
    reasons.push('首次派工至少需要 '+tasks.length+' 次，请先调整预算或拆分方案');
  if(waiting) reasons.push('指定成员不可用，不替换');
  if(!members.length) reasons.push('没有可用的工作区成员');
  if(!ready.length) reasons.push('无可独立开始的任务');
  if(reasons.length || limit<1) return {mode:'ask' as const,reasons:reasons.length?reasons:['并发额度不足'],declined,ids:[]};
  const allowed=(t:ProposedTask)=>members.filter(m=>!locks[t.id] || locks[t.id]===m.id)
    .sort((a,b)=>Number(b.id===t.agentId)-Number(a.id===t.agentId));
  const overlap=(x:string,y:string)=>{
    const a=x.toLowerCase().normalize(),b=y.toLowerCase().normalize();
    return a===b||a.startsWith(b+'/')||b.startsWith(a+'/');
  };
  for(const [i,left] of ready.entries()) for(const right of ready.slice(i+1)) {
    if(limit<2 || !left.writeScope || !right.writeScope ||
       left.writeScope.some(a=>right.writeScope!.some(b=>overlap(a,b)))) continue;
    for(const a of allowed(left)) {
      const b=allowed(right).find(x=>x.id!==a.id && (!x.providerId || x.providerId!==a.providerId));
      if(b) return {mode:'pair' as const,ids:[a.id,b.id],declined,
        reasons:[left.id+' 与 '+right.id+' 均已就绪，写入范围不重叠']};
    }
  }
  return {mode:'single' as const,ids:[allowed(ready[0])[0].id],declined,
    reasons:[limit<2?'并发上限为 1':ready.length<2?'只有一个可开始的任务':'写入范围或可用成员不满足并行条件']};
}

/** Tally already de-duplicates streaming updates. Do not price or infer missing CLI usage. */
export function usageBreakdown(rows: readonly CallEntry[]) {
  const stages = {planning:0, worker:0, rework:0, review:0};
  const sources = {reported:0, estimated:0, mixed:0, unknown:0};
  let missing=0;
  let input:number|null=null, output:number|null=null;
  for (const row of rows) {
    stages[usageStage(row)]++;
    sources[row.source==='cli' || row.source==='api' ? 'reported' : row.source]++;
    if (row.input===undefined || row.output===undefined) missing++;
    if (row.input!==undefined) input=(input??0)+row.input;
    if (row.output!==undefined) output=(output??0)+row.output;
  }
  return {stages,sources,missing,input,output};
}
export function usageStage(row: Pick<CallEntry,'role'|'attempt'>) {
  return row.role==='worker' && row.attempt>1 ? 'rework' : row.role;
}
