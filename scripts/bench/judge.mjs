// Independent black-box checks. Never copy this file into the candidate.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,lstatSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [id,dir]=process.argv.slice(2);
const c=JSON.parse(readFileSync(new URL('cases.json',import.meta.url))).find(x=>x.id===id);
const read=name=>readFileSync(join(dir,name),'utf8');
function scope(){
  assert.deepEqual(readdirSync(dir).filter(n=>n!=='.git').sort(),Object.keys(c.files).sort());
  for(const [name,start] of Object.entries(c.files)){
    assert.ok(lstatSync(join(dir,name)).isFile());
    if(!c.allowed.includes(name)) assert.equal(read(name),start);
  }
}
scope();
const f=id==='A5'?null:(await import(pathToFileURL(join(dir,'main.mjs')))).default;
switch(id){
case 'A1':
  assert.deepEqual(f('zh'),{save:'提交',cancel:'取消'});
  assert.deepEqual(f('en'),{save:'Save',cancel:'Cancel'}); break;
case 'A2':
  assert.deepEqual([f(true,[]),f(false,[]),f(false,[1]),f(true,[1])],['loading','empty','list','loading']);break;
case 'A3': {
  const a=['2026-12-31T15:59:59Z','2026-12-31T16:00:00Z'],copy=[...a];
  assert.deepEqual(f(a),['2026-12-31','2027-01-01']);assert.deepEqual(a,copy);break;
}
case 'A4':
  for(const input of [[null,3,1,1,2],[4,3,2,1],[0,null,-1]]){
    const a=input.map((score,id)=>({id,score})),copy=structuredClone(a);
    const output=f(a);assert.deepEqual(a,copy);
    assert.deepEqual(output,copy.sort((x,y)=>(x.score??Infinity)-(y.score??Infinity)));
  }break;
case 'A5':
  assert.match(read('README.md'),/^node demo\.mjs$/m);
  assert.equal(execFileSync(process.execPath,['demo.mjs'],{cwd:dir,encoding:'utf8',timeout:2000}).trim(),'ready');break;
case 'B1':
  assert.deepEqual(f({tag:'free',city:'杭州'}),{query:{city:'杭州',tag:'free'},labels:['杭州','free']});
  assert.deepEqual(f({city:'',tag:''}),{query:{},labels:[]});
  assert.deepEqual(f({tag:'a'}),{query:{tag:'a'},labels:['a']});break;
case 'B2':
  assert.equal(f([{id:1,name:'a,b',note:null},{id:2,name:'c"d',note:'ok'},{id:3,name:'e',note:'x,y'}]),
    'id,name,note\n1,"a,b",\n2,"c""d",ok\n3,e,"x,y"'); break;
case 'B3':
  for(const [s,c] of [[0,1],[2,0],[1,1]])assert.deepEqual(f(s,c),{api:s>0,ui:s>0});break;
case 'B4':{
  const a=f({remaining:3,cancelled:false});assert.deepEqual(a,{remaining:4,cancelled:true});
  assert.deepEqual(f(a),{remaining:4,cancelled:true});break;
}
case 'B5':
  for(const status of ['open','closed'])for(const old of [true,false])
    assert.deepEqual(f(old?{code:status}:{status}),{response:{status},display:status});
  assert.match(read('README.md'),/\bstatus\b/);break;
case 'C1':
  for(let i=0;i<20;i++){
    const service=f();let release;
    const gate=new Promise(r=>{release=r;});
    const requests=['a','b'].map(k=>gate.then(()=>service.book(k+i)));
    release();
    assert.deepEqual((await Promise.all(requests)).sort(),[false,true]);assert.equal(service.remaining(),0);
    assert.equal(await service.book('other'),false);
  }break;
case 'C2':{
  const service=f();
  const results=await Promise.all([service.book('same'),service.book('same')]);
  results.push(await service.book('same'));
  assert.ok(results[0].id && typeof results[0].id==='string');
  assert.equal(new Set(results.map(r=>r.id)).size,1);assert.equal(service.remaining(),1);
  assert.notEqual((await service.book('another')).id,results[0].id);assert.equal(service.remaining(),0);break;
}
case 'C3':{
  let n=0;
  assert.deepEqual(await f(async()=>({status:409}),async()=>{n++;return 3;}),{enabled:true,remaining:3});
  assert.equal(n,1);assert.equal((await f(async()=>({status:201,remaining:2}),async()=>0)).remaining,2);break;
}
case 'C4':{
  const {response,consume}=f();assert.deepEqual(response,{available:2});
  assert.equal(consume(response),2);assert.equal(consume({left:7}),7);assert.equal(consume({available:0,left:1}),0);break;
}
case 'C5':assert.deepEqual([f(30,3),f(10,10),f(120,1),f(50,3)],[98,100,120,150]);break;
default:throw Error('not an implementation case');
}
scope();
console.log('ACCEPTED '+id);
