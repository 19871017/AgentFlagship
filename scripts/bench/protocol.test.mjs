import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cases, schedule, report } from './protocol.mjs';

// Fabricated records only test the decision function. They are not experimental observations.
function control(){
  const doc=schedule('full');
  doc.approved=true;
  doc.limits={};
  for(const row of doc.records){
    doc.limits[row.arm]={cost:100,calls:100,seconds:1000,currency:'USD'};
    Object.assign(row,{baseSha:'a'.repeat(40),candidateSha:'b'.repeat(40),targetSha:'b'.repeat(40),models:'test',environment:'test',
      status:'completed',firstPass:true,finalPass:true,checks:[0],evidence:'simulated',reviewer:'fixture',usageSource:'fixture',
      humanMinutes:row.arm==='advice'?8:10,calls:1,cost:1,currency:'USD',elapsedSeconds:5,
      lostChanges:false,duplicateCard:false,unneededDispatch:false,criticalMiss:false});
  }
  return doc;
}
test('AF20–22: fixed 20 cases, 15 pilot and 180 rotated runs; empty is never success',()=>{
  assert.equal(new Set(cases.map(c=>c.id)).size,20);
  const pilot=schedule('pilot');
  assert.equal(pilot.records.length,15);
  assert.deepEqual([...new Set(pilot.records.map(r=>r.id))],['A1','B1','C1','D1','D4']);
  const full=schedule('full');
  assert.equal(full.records.length,180);
  for(const c of cases)for(const arm of ['single','fixed','advice']){
    const runs=full.records.filter(r=>r.id===c.id&&r.arm===arm);
    assert.equal(new Set(runs.map(r=>r.slot)).size,3);
  }
  const output=report(full);
  assert.equal(output.decision,'hold');
  assert.equal(output.groups.ABC.fixed.rate,null);
  assert.equal(output.groups.ABC.fixed.expected,45);
  assert.equal(output.groups.D.advice.expected,15);
  full.records[1]=full.records[0];
  assert.throws(()=>report(full),/配对/);
});
test('AF23: no automatic switch even after threshold; stop on irreversible regressions',()=>{
  const doc=control();
  assert.equal(report(doc).decision,'manual-review');
  assert.equal(report(doc).autoRouting,false);
  const r=doc.records.find(r=>r.arm==='advice');
  r.lostChanges=true;
  assert.equal(report(doc).decision,'stop');
  r.lostChanges=false;
  r.cost=null;
  assert.equal(report(doc).decision,'hold');
  r.cost=1;
  r.finalPass=false;
  r.firstPass=false;
  assert.equal(report(doc).decision,'hold');
  r.finalPass=true;
  doc.limits.advice.calls=2;
  assert.equal(report(doc).decision,'stop');
});
test('AF23: neither unmatched versions nor an expensive failed arm may disappear',()=>{
  const doc=control();
  doc.records[0].environment='new';
  assert.equal(report(doc).decision,'hold');
  doc.records[0].environment='test';
  for(const row of doc.records.filter(r=>r.arm==='advice'))row.cost=1.06;
  assert.equal(report(doc).decision,'hold');
  Object.assign(doc.records[0],{status:'aborted',firstPass:false,finalPass:false,stopReason:'limit',cost:4});
  const stats=report(doc).groups.A.single;
  assert.equal(stats.failed,1);
  assert.equal(stats.costPerPass,18/14);
});

import {nextTrial} from './protocol.mjs';
test('AF22: refuse to advance with no budget, incomplete cost, abort or an exhausted arm',()=>{
  const p=schedule('pilot');
  assert.equal(nextTrial(p).hold,true);
  p.approved=true;
  assert.equal(nextTrial(p).hold,true);
  const c=control();
  p.limits=c.limits;
  assert.equal(nextTrial(p).id,'A1');
  Object.assign(p.records[0],{cost:null,calls:1,status:'completed',elapsedSeconds:10,
    currency:'USD',lostChanges:false,duplicateCard:false,criticalMiss:false,unneededDispatch:false});
  assert.equal(nextTrial(p).hold,true);
  p.records[0].cost=1;
  assert.equal(nextTrial(p).arm,'fixed');
  p.records[0].status='aborted';
  assert.equal(nextTrial(p).hold,true);
  p.records[0].status='completed';
  p.limits.single.calls=1;
  assert.equal(nextTrial(p).hold,true);
});
