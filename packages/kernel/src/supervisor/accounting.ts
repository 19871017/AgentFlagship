import type { CallEntry, UnitRate } from '@agent-office/shared';

const count=(n:unknown):n is number=>typeof n==='number' && Number.isSafeInteger(n) && n>=0;

export function snapshotRate(provider:string|undefined,model:string):UnitRate|undefined {
  if(!provider || !process.env.AF_UNIT_PRICES) return;
  try {
    const r=JSON.parse(process.env.AF_UNIT_PRICES)?.[provider]?.[model];
    if(!r || typeof r.asOf!=='string' || !/^\d{4}-\d\d-\d\d$/.test(r.asOf) ||
      new Date(r.asOf).toISOString().slice(0,10)!==r.asOf || Date.parse(r.asOf)>Date.now() ||
      !['USD','CNY'].includes(r.currency) ||
      ![r.inputPerMillion,r.outputPerMillion].every(n=>Number.isFinite(n) && n>=0 && n<1e9)) return;
    return {asOf:r.asOf,currency:r.currency,inputPerMillion:r.inputPerMillion,outputPerMillion:r.outputPerMillion};
  } catch { return; }
}

export interface Counts {
  promptTokens?:number;
  completionTokens?:number;
  measurement?:'api'|'mixed'|'estimated';
}
export function measure(row:CallEntry,counts:Counts,source:CallEntry['source']) {
  if(count(counts.promptTokens)) row.input=counts.promptTokens;
  if(count(counts.completionTokens)) row.output=counts.completionTokens;
  row.source=counts.measurement ?? source;
}
export function classifyUsage(usage?:{promptTokens?:number;completionTokens?:number}|null) {
  const fields=[usage?.promptTokens,usage?.completionTokens].filter(n=>count(n) && n>0);
  return fields.length===2?'api':fields.length?'mixed':'estimated';
}
