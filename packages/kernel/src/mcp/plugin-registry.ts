import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PluginCatalog, PluginInfo, PluginReceipt, SkillItem } from '@agent-office/shared';
import { z } from 'zod';
import type { KernelRepository } from '../db/repository.js';
import type { SkillManager } from '../supervisor/skill-manager.js';

const actions = {
  match_and_load_skill: '读取本项目已授权的规范与主控前置提示',
  propose_execution_plan: '创建方案；免审批会话可能直接启动执行',
  dispatch_worker: '直接派发执行成员，可能写入工作树并消耗模型额度',
  inspect_and_verify: '读取本会话任务的改动与验收回执',
  search_conversation_history: '检索本项目会话历史和摘要',
  read_history_message: '读取本会话历史原文及邻近消息',
  get_repo_map: '索引项目代码并读取目录和签名',
  find_symbol: '查找本项目代码符号与位置',
  read_symbol_body: '读取本项目代码片段',
  find_references: '查询本项目引用位置',
  get_project_blueprint: '读取或重建本项目架构蓝图缓存',
} as const;
export type ToolName=keyof typeof actions;
const change=z.object({id:z.string().min(1).max(256),enabled:z.boolean(),revision:z.string().length(64),confirmed:z.boolean().optional()}).strict();
const hash = (value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const skillId=(s:SkillItem)=>'skill:'+s.source+':'+s.id;
const defaults=()=>({calls:0,denied:0,failures:0,elapsedMs:0,outputBytes:0});
interface RecordSet { grants:Record<string,string>; usage:Record<string,ReturnType<typeof defaults>>; receipts:PluginReceipt[] }

// The UI and the separate MCP stdio process read the same project-scoped grant on every invocation.
export class PluginRegistry {
  constructor(private db:DatabaseSync, private repo:KernelRepository,private skills:SkillManager) {
    this.skills.projectAccess=(workspace,skill)=>this.allowedSkill(workspace,skill);
  }
  private load(workspace:string):RecordSet {
    const row=this.db.prepare('SELECT value_json FROM app_settings WHERE key=?').get('plugins:v1:'+hash(workspace));
    return row ? JSON.parse(String(row.value_json)) : { grants:{},usage:{},receipts:[] };
  }
  private mutate(workspace:string, fn:(state:RecordSet)=>void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const state=this.load(workspace);
      fn(state);
      this.db.prepare('INSERT OR REPLACE INTO app_settings(key,value_json,updated_at) VALUES (?,?,?)')
        .run('plugins:v1:'+hash(workspace),JSON.stringify(state),Date.now());
      this.db.exec('COMMIT');
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  private session(id:string) {
    const session=this.repo.getSessionById(id);
    if(!session) throw new Error('请提供有效会话');
    return session;
  }
  usage(workspace:string) {
    const totals=defaults();
    for(const usage of Object.values(this.load(workspace).usage)) {
      for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key]+=usage[key];
    }
    return totals;
  }
  private skillRevision(workspace:string,s:SkillItem) {
    return hash([workspace,skillId(s),s.updatedAt,s.content,s.isPrerequisite,s.prerequisiteScope]);
  }
  private toolRevision(workspace:string,tool:ToolName) { return hash([workspace,tool,actions[tool],1]); }
  allowedSkill(workspace:string,s:SkillItem) {
    return s.enabled && this.load(workspace).grants[skillId(s)]===this.skillRevision(workspace,s);
  }
  catalog(sessionId:string):PluginCatalog {
    const {workspacePath:workspace}=this.session(sessionId);
    const state=this.load(workspace);
    const items:PluginInfo[]=[];
    for (const tool of Object.keys(actions) as ToolName[]) {
      const id='mcp:'+tool;
      const revision=this.toolRevision(workspace,tool);
      items.push({id,label:tool,kind:'mcp',source:'builtin',permission:actions[tool],revision,
        enabled:state.grants[id]===revision,...(state.usage[id]??defaults())});
    }
    for (const s of this.skills.discover(workspace)) {
      const id=skillId(s);const revision=this.skillRevision(workspace,s);
      const scope=s.prerequisiteScope==='worker'?'执行成员':s.prerequisiteScope==='supervisor'?'主控':'主控和执行成员';
      const permission=s.isPrerequisite?'前置提示：自动注入'+scope:'按关键词或点名注入提示';
      items.push({id,label:s.name,kind:'skill',source:s.source??'global',permission,revision,
        enabled:s.enabled && state.grants[id]===revision,
        blocked:!s.enabled?'源文件已关闭，须先在规范库或原文件启用':state.grants[id] && state.grants[id]!==revision?'内容或范围变化，需重新确认':undefined,
        ...(state.usage[id]??defaults())});
    }
    return {workspace,items,receipts:state.receipts};
  }
  change(sessionId:string,input:unknown) {
    const parsed=change.safeParse(input);
    if(!parsed.success)throw new Error('权限变更格式无效');
    const {id,revision,enabled,confirmed}=parsed.data;
    const {workspace,items}=this.catalog(sessionId);
    const item=items.find(i=>i.id===id);
    if(!item || item.revision!==revision)throw new Error('插件或权限已变化，请刷新');
    if(enabled && !confirmed)throw new Error('启用或扩大权限必须明确确认');
    if(enabled && item.blocked?.startsWith('源文件')) throw new Error(item.blocked);
    this.mutate(workspace,state=>{if(enabled)state.grants[id]=revision;else delete state.grants[id];});
    return this.catalog(sessionId);
  }
  private record(workspace:string,sessionId:string,pluginId:string,status:PluginReceipt['status'],start:number,outputBytes=0) {
    const elapsedMs=Math.max(0,Math.round(performance.now()-start));
    const row={id:randomUUID(),sessionId,pluginId,at:Date.now(),status,elapsedMs,outputBytes};
    this.mutate(workspace,state=>{
      const stats=state.usage[pluginId]??=defaults();
      if(status==='denied') stats.denied++;
      else { stats.calls++; if(status==='failed')stats.failures++; stats.elapsedMs+=elapsedMs;stats.outputBytes+=outputBytes; }
      state.receipts=[row,...state.receipts].slice(0,100);
    });
  }
  recordSkill(sessionId:string,s:SkillItem) {
    const start=performance.now();const workspace=this.session(sessionId).workspacePath;
    if(!this.allowedSkill(workspace,s))throw new Error('技能未在当前项目授权');
    this.record(workspace,sessionId,skillId(s),'ok',start,Buffer.byteLength(s.content));
  }
  async invoke<T>(tool:ToolName,args:{session_id:string; workspace_path?:string;thread_id?:string;message_id?:string},run:(workspace:string)=>Promise<T>):Promise<T> {
    const start=performance.now();const {id:sessionId,workspacePath:workspace}=this.session(args.session_id);
    const id='mcp:'+tool;
    if(!Object.hasOwn(actions,tool) || this.load(workspace).grants[id]!==this.toolRevision(workspace,tool) ||
      (args.workspace_path!==undefined && args.workspace_path!==workspace) ||
      (tool==='inspect_and_verify' && this.repo.getThreadById(args.thread_id??'')?.sessionId!==sessionId) ||
      (tool==='read_history_message' && this.repo.getMessageById(args.message_id??'')?.sessionId!==sessionId)) {
      this.record(workspace,sessionId,id,'denied',start);
      throw new Error('MCP 工具未获本项目授权或目标不属于当前会话');
    }
    let result:T;
    try { result=await run(workspace); }
    catch(e) {this.record(workspace,sessionId,id,'failed',start);throw e;}
    this.record(workspace,sessionId,id,'ok',start,Buffer.byteLength(JSON.stringify(result)??''));
    return result;
  }
}
