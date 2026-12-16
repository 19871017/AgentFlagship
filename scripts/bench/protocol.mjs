import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const hash=data=>createHash('sha256').update(data).digest('hex');
const dir=import.meta.dirname;
export const cases=JSON.parse(readFileSync(join(dir,'cases.json')));
const arms=['single','fixed','advice'];
const pilot=['A1','B1','C1','D1','D4'];
const judges=['judge.mjs','protocol.mjs','run.mjs',
  ...[...new Set(cases.map(c=>c.test).filter(Boolean))].map(name=>'../../packages/kernel/test/'+name+'.test.ts')];
export const protocolHash=hash(JSON.stringify(cases)+judges.map(file=>hash(readFileSync(join(dir,file)))).join(''));
export function schedule(stage){
  if(!['pilot','full'].includes(stage)) throw Error('Expected pilot or full');
  const result=[];
  for(let repeat=1;repeat<=(stage==='full'?3:1);repeat++){
    for(const [i,c] of cases.filter(c=>stage==='full'||pilot.includes(c.id)).entries()){
      for(let slot=0;slot<3;slot++){
        result.push({stage,id:c.id,repeat,slot,arm:arms[(i+repeat-1+slot)%3],taskHash:hash(JSON.stringify(c)),
          baseSha:null,candidateSha:null,targetSha:null,models:null,environment:null,checks:null,
          status:'not-run',firstPass:null,finalPass:null,humanMinutes:null,elapsedSeconds:null,usageSource:null,
          calls:null,cost:null,currency:null,unknownCost:'未执行',stopReason:null,reviewer:null,evidence:null,
          lostChanges:null,duplicateCard:null,unneededDispatch:null,criticalMiss:null});
      }
    }
  }
  return {protocolHash,stage,approved:false,limits:null,records:result};
}
const median=items=>{
  if(!items.length)return null;
  const a=[...items].sort((x,y)=>x-y);
  return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
};
const valid=x=>Number.isFinite(x) && x>=0;
const nonempty=x=>typeof x==='string' && !!x.trim();
const hazards=['lostChanges','duplicateCard','unneededDispatch','criticalMiss'];
function stats(rows){
  const n=rows.length;
  const attempted=rows.filter(r=>r.status!=='not-run');
  const pass=attempted.filter(r=>r.status==='completed'&&r.finalPass===true).length;
  const priced=n>0 && rows.every(r=>valid(r.cost)&&nonempty(r.currency)&&r.currency===rows[0].currency);
  return {expected:n,attempted:attempted.length,firstPass:attempted.filter(r=>r.firstPass===true).length,
    pass,failed:attempted.length-pass,rate:attempted.length?pass/attempted.length:null,
    minutes:n && rows.every(r=>valid(r.humanMinutes)) ? median(rows.map(r=>r.humanMinutes)) : null,
    costPerPass:priced&&pass ? rows.reduce((n,r)=>n+r.cost,0)/pass : null,
    currency:priced?rows[0].currency:null};
}
export function report(doc){
  const original=schedule(doc.stage);
  const rows=doc.records;
  if(doc.protocolHash!==protocolHash || rows.length!==original.records.length ||
    rows.some((r,i)=>['stage','slot','repeat','arm','id','taskHash'].some(k=>r[k]!==original.records[i][k])))
    throw Error('协议、题目、顺序或配对不一致');
  const groups={};
  for(const group of ['A','B','C','D','ABC']) groups[group]=Object.fromEntries(arms.map(arm=>
    [arm,stats(rows.filter(r=>r.arm===arm && group.includes(r.id[0])))]));
  const result=(decision,reason)=>({decision,reason,groups,autoRouting:false});
  if(rows.some(r=>hazards.some(k=>r[k]===true))) return result('stop','出现硬性回归');
  if(doc.approved!==true || doc.stage!=='full')return result('hold','未批准或仅为试跑，不能更改默认策略');
  if(rows.some(r=>!['completed','failed','aborted'].includes(r.status) ||
    ![r.models,r.environment,r.evidence,r.reviewer,r.usageSource].every(nonempty) ||
    ![r.baseSha,r.candidateSha,r.targetSha].every(s=>/^[0-9a-f]{40,64}$/.test(s)) ||
    !Array.isArray(r.checks)||!r.checks.length||!r.checks.every(Number.isInteger) ||
    (r.status!=='completed' && !nonempty(r.stopReason)) || typeof r.firstPass!=='boolean' ||
    typeof r.finalPass!=='boolean' || (r.finalPass && (r.status!=='completed'||r.checks.some(n=>n!==0))) ||
    !valid(r.humanMinutes)||!valid(r.elapsedSeconds)||!Number.isSafeInteger(r.calls)||r.calls<0 ||
    hazards.some(k=>r[k]!==false)))return result('hold','记录或复核证据缺失');
  if(new Set(rows.map(r=>r.environment)).size!==1 || arms.some(a=>new Set(rows.filter(r=>r.arm===a).map(r=>r.models)).size!==1) ||
    cases.some(c=>new Set(rows.filter(r=>r.id===c.id).map(r=>r.baseSha)).size!==1))return result('hold','版本、环境或基线漂移');
  for(const a of arms){
    const max=doc.limits?.[a], group=rows.filter(r=>r.arm===a);
    if(!max || ![max.calls,max.seconds,max.cost].every(v=>valid(v)&&v>0))return result('hold','缺少预算上限');
    if(group.some(r=>!valid(r.cost)||!nonempty(r.currency)||r.currency!==max.currency))return result('hold','金额未知或币种不一致');
    for(const [field,key] of [['calls','calls'],['elapsedSeconds','seconds'],['cost','cost']])
      if(group.reduce((s,r)=>s+r[field],0)>max[key])return result('stop','超出核准上限');
  }
  const {advice,fixed,single}=groups.ABC;
  if(new Set([advice.currency,fixed.currency,single.currency]).size!==1)return result('hold','不同币种不可直接比较');
  if(advice.pass<Math.max(fixed.pass,single.pass) || groups.D.advice.pass<Math.max(groups.D.fixed.pass,groups.D.single.pass))
    return result('hold','最终通过数回退');
  for(const ref of [fixed,single]){
    if(!ref.minutes||!ref.costPerPass||!advice.pass)return result('hold','缺少可比指标');
    const time=advice.minutes/ref.minutes,cost=advice.costPerPass/ref.costPerPass;
    if(Math.min(time,cost)>0.85 || Math.max(time,cost)>1.05)return result('hold','未满足 15% 改善与 5% 退化上限');
  }
  return result('manual-review','达到人工评审门槛；不自动改派');
}

// An offline stop signal, never a provider invocation or a payment authorization.
export function nextTrial(doc){
  const summary=report(doc);
  if(!doc.approved||summary.decision==='stop')return {hold:true,reason:summary.reason};
  const next=doc.records.find(r=>r.status==='not-run');
  if(!next)return {hold:true,reason:'没有待运行题目'};
  const completed=doc.records.filter(r=>r.status!=='not-run');
  if(completed.length!==doc.records.indexOf(next))return {hold:true,reason:'执行顺序不一致'};
  for(const arm of arms){
    const cap=doc.limits?.[arm];
    if(!cap||![cap.cost,cap.calls,cap.seconds].every(n=>valid(n)&&n>0)||!nonempty(cap.currency))
      return {hold:true,reason:'未设置三组上限'};
    const rows=completed.filter(r=>r.arm===arm);
    if(rows.some(r=>r.currency!==cap.currency||![r.calls,r.cost,r.elapsedSeconds].every(valid)||
      !['completed','aborted','failed'].includes(r.status)||hazards.some(k=>r[k]!==false)))
      return {hold:true,reason:'计量或安全结果不完整'};
    if(rows.some(r=>r.status==='aborted'))return {hold:true,reason:'存在中止，需先确认'};
    for(const [field,key] of [['cost','cost'],['calls','calls'],['elapsedSeconds','seconds']]){
      if(rows.reduce((s,r)=>s+r[field],0)>=cap[key])return {hold:true,reason:arm+' 已触达 '+key+' 上限'};
    }
  }
  return {hold:false,manualOnly:true,id:next.id,arm:next.arm,repeat:next.repeat};
}
