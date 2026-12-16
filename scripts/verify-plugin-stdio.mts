// Run with Node + the kernel's tsx loader. Real MCP SDK and an isolated stdio subprocess.
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,mkdirSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '../packages/kernel/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../packages/kernel/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { initDatabase } from '../packages/kernel/src/db/database.ts';
import { KernelRepository } from '../packages/kernel/src/db/repository.ts';
import { PluginRegistry } from '../packages/kernel/src/mcp/plugin-registry.ts';
import { SkillManager } from '../packages/kernel/src/supervisor/skill-manager.ts';
const home=mkdtempSync(join(tmpdir(),'af-plugins-'));
const hub=join(home,'.agenthub');mkdirSync(hub);
const db=initDatabase(join(hub,'history.db'));
const repo=new KernelRepository(db);
const session=repo.createSession({},home,'claude');
const plugins=new PluginRegistry(db,repo,new SkillManager(join(hub,'skills')));
const transport=new StdioClientTransport({command:process.execPath,
  args:['--import',resolve('packages/kernel/node_modules/tsx/dist/loader.mjs'),resolve('packages/kernel/src/index.ts'),'--mcp-stdio'],
  cwd:home,env:{HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},stderr:'pipe'});
const client=new Client({name:'af-local-smoke',version:'1.0.0'});
const read=()=>plugins.catalog(session.id);
const name='search_conversation_history';
const grant=(enabled:boolean)=>{
  const {id,revision}=read().items.find(p=>p.id==='mcp:'+name)!;
  plugins.change(session.id,{id,revision,enabled,confirmed:enabled});
};
const call=()=>client.callTool({name,arguments:{session_id:session.id,query:'sample-only'}});
try {
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length,11);
  assert.equal((await call()).isError,true);
  grant(true);
  const result=await call();assert.ok(!result.isError);assert.match(JSON.stringify(result),/results/);
  grant(false);assert.equal((await call()).isError,true);
  assert.deepEqual(read().receipts.map(r=>r.status),['denied','ok','denied']);
  assert.ok(!JSON.stringify(read()).includes('sample-only'));
  console.log('PASS: real MCP stdio, 11 tools, separate SQLite connection, denied → allowed → revoked; redacted receipts');
} finally { await client.close();db.close();rmSync(home,{recursive:true,force:true}); }
