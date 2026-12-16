import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initDatabase } from '../src/db/database.js';
import { KernelRepository } from '../src/db/repository.js';
import { PluginRegistry } from '../src/mcp/plugin-registry.js';
import { AgentOfficeMcpServer, type SupervisorToolHandlers } from '../src/mcp/mcp-server.js';
import { SkillManager } from '../src/supervisor/skill-manager.js';
import { Orchestrator, type OrchestratorDeps } from '../src/supervisor/orchestrator.js';

function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'plugins-'));
  const file=join(root,'db.sqlite');
  const db=initDatabase(file),repo=new KernelRepository(db);
  const a=repo.createSession({},join(root,'A'),'claude'),b=repo.createSession({},join(root,'B'),'claude');
  const skills=new SkillManager(join(root,'global'));
  const plugins=new PluginRegistry(db,repo,skills);
  const service=new Orchestrator({repo,skillManager:skills,plugins} as unknown as OrchestratorDeps);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const item=(id:string,session=a.id)=>plugins.catalog(session).items.find(p=>p.id===id)!;
  const grant=(id:string,enabled=true)=>plugins.change(a.id,{id,enabled,confirmed:enabled,revision:item(id).revision});
  return {root,file,db,repo,a,b,skills,plugins,service,item,grant};
}

test('all MCP and global/workspace Skill capabilities start closed; approval binds exact project and content',async t=>{
  const {a,b,plugins,skills,service,grant,item}=fixture(t);
  const skill=skills.importSkill({filename:'example.md',content:'---\nname: Example\nenabled: true\n---\nprivate body'});
  const id='skill:global:'+skill.id;
  const lookup=()=>service.matchAndLoadSkill({workspacePath:a.workspacePath,sessionId:a.id,taskDescription:'Example',explicitSkillName:skill.name});
  assert.ok(plugins.catalog(a.id).items.every(p=>!p.enabled));
  assert.equal(await lookup(),null);
  assert.equal(service.listPrerequisiteSkills('worker',a.workspacePath).length,0);
  const old=item(id).revision;
  assert.throws(()=>plugins.change(a.id,{id,enabled:true,revision:old}),/明确确认/);
  grant(id);assert.ok((await lookup())?.content.includes('private body'));
  assert.equal(skills.matchAndLoadSkill('Example',skill.name,b.workspacePath),null);
  assert.equal(item(id).calls,1);assert.ok(item(id).outputBytes>0);
  assert.doesNotMatch(JSON.stringify(plugins.catalog(a.id)),/private body/);
  skills.upsertSkill({...skill,isPrerequisite:true,prerequisiteScope:'both'});
  assert.equal(item(id).enabled,false); assert.equal(await lookup(),null);
  assert.throws(()=>plugins.change(a.id,{id,enabled:true,revision:old,confirmed:true}),/变化/);
  grant(id);assert.ok(service.listPrerequisiteSkills('worker',a.workspacePath,a.id).some(s=>s.id===skill.id));
  grant(id,false);assert.equal(await lookup(),null);
  assert.equal(service.listPrerequisiteSkills('worker',a.workspacePath).length,0);
  assert.throws(()=>skills.importSkill({filename:'example.md',content:'replace'}),/已存在/);
});

test('project override cannot reuse a global grant and explicit calls cannot load disabled files',t=>{
  const {skills,grant,a,item}=fixture(t);
  const s=skills.upsertSkill({name:'First',filename:'first.md',content:'example',enabled:true});
  grant('skill:global:'+s.id);
  const dir=join(a.workspacePath,'.agenthub','skills');mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,s.filename),'---\nname: First\nenabled: false\n---\nother');
  assert.equal(skills.matchAndLoadSkill('First','First',a.workspacePath),null);
  assert.equal(item('skill:workspace:'+s.id).enabled,false);
  assert.throws(()=>grant('skill:workspace:'+s.id),/源文件已关闭/);
  writeFileSync(join(dir,s.filename),'---\nname: First\nenabled: true\n---\nother');
  assert.equal(skills.matchAndLoadSkill('First','First',a.workspacePath),null);
  grant('skill:workspace:'+s.id);
  assert.equal(skills.matchAndLoadSkill('First','First',a.workspacePath)?.source,'workspace');
  const standalone=new SkillManager(join(a.workspacePath,'other'));
  standalone.upsertSkill({name:'Never',content:'secret',enabled:false});
  assert.equal(standalone.matchAndLoadSkill('Never','Never'),null);
});

test('real MCP SDK handshake: 11 tools, no call before consent, same connected client blocked after revocation',async t=>{
  const {plugins,a,b,grant,item}=fixture(t);
  let calls=0;
  const handlers={getRepoMap:async({workspacePath}:{workspacePath:string})=>{
    calls++; assert.equal(workspacePath,a.workspacePath);return {map:'synthetic-output'};
  }} as unknown as SupervisorToolHandlers;
  const server=new AgentOfficeMcpServer(handlers,plugins);
  const [c,s]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'local-test',version:'1.0.0'});
  t.after(async()=>{await client.close();await server.mcp.close();});
  await server.mcp.connect(s);await client.connect(c);
  const names=(await client.listTools()).tools.map(i=>'mcp:'+i.name).sort();
  assert.equal(names.length,11);assert.deepEqual(names,plugins.catalog(a.id).items.filter(p=>p.kind==='mcp').map(p=>p.id).sort());
  const call=(session_id:string,workspace_path?:string)=>client.callTool({name:'get_repo_map',arguments:{session_id,workspace_path,query:'private-query'}});
  assert.equal((await call(a.id)).isError,true);assert.equal(calls,0);
  const id='mcp:get_repo_map';grant(id);
  assert.equal((await call(b.id)).isError,true);
  assert.equal((await call(a.id,b.workspacePath)).isError,true);
  assert.match(JSON.stringify(await call(a.id)),/synthetic-output/);
  grant(id,false);assert.equal((await call(a.id)).isError,true);
  assert.equal(calls,1);assert.equal(item(id).calls,1);assert.equal(item(id).denied,3);
  assert.equal(item(id,b.id).denied,1);
  assert.equal(plugins.usage(a.workspacePath).calls,1);
  assert.equal(plugins.usage(a.workspacePath).denied,3);
  assert.equal(plugins.usage(b.workspacePath).calls,0);
  assert.doesNotMatch(JSON.stringify(plugins.catalog(a.id)),/private-query|synthetic-output/);
});

test('two database connections see grants and revocations immediately; receipts survive restart and stay bounded',async t=>{
  const {file,a,skills,grant,item,plugins,repo,b}=fixture(t);
  const db=initDatabase(file); const other=new PluginRegistry(db,new KernelRepository(db),new SkillManager(skills.getSkillsDir()));
  const tool='read_history_message',id='mcp:'+tool;
  const message=(sessionId:string)=>repo.addMessage({sessionId,type:'SYSTEM_EVENT',senderId:'s',content:'not in receipt',attachments:[]}).id;
  const left=message(a.id),right=message(b.id);
  const invoke=(message_id:string,fail=false)=>other.invoke(tool,{session_id:a.id,message_id},async()=>{
    if(fail) throw new Error('local test failure');return 'private result';
  });
  grant(id);await assert.rejects(invoke(right),/不属于/);
  await assert.rejects(invoke(left,true),/local test failure/);
  for(let i=0;i<102;i++)await invoke(left);
  grant(id,false);await assert.rejects(invoke(left),/未获/);
  db.close();
  const reopened=initDatabase(file);
  const view=new PluginRegistry(reopened,new KernelRepository(reopened),new SkillManager(skills.getSkillsDir()));
  assert.deepEqual(view.catalog(a.id),plugins.catalog(a.id));reopened.close();
  assert.equal(item(id).enabled,false);assert.equal(item(id).calls,103);assert.equal(item(id).failures,1);
  const rows=plugins.catalog(a.id).receipts;assert.equal(rows.length,100);assert.equal(rows[0].status,'denied');
  assert.equal(plugins.catalog(b.id).receipts.length,0);assert.equal(new Set(rows.map(r=>r.id)).size,100);
});
