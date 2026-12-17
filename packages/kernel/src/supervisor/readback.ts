import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import ts from 'typescript';
import type { ProposedTask, FileDiffEntry } from '@agent-office/shared';

// Parse only. Never execute the submitted program or invoke a project plugin here.
function invalid(name: string, bytes: Buffer): string | undefined {
  if (!bytes.length) return '文件为空';
  const code = /\.[cm]?[jt]sx?$/i.test(name);
  const json = /\.json$/i.test(name) && !/(^|\/)(tsconfig[^/]*|jsconfig)\.json$/i.test(name);
  if (!code && !json && !/\.(txt|md|css|html|py|sh|xml|ya?ml|csv|sql|rs|go|java|c|cpp|vue)$/i.test(name)) return;
  let text: string;
  try { text = new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
  catch { return '不是有效的 UTF-8 文本'; }
  if (!text.trim() || text.includes('\0')) return '内容为空白或含空字符';
  if (json) {
    try { JSON.parse(text); } catch (err) {
      const at = /line (\d+) column (\d+)/.exec(String(err));
      return (at ? ':'+at[1]+':'+at[2] : '')+' JSON 语法错误';
    }
  }
  if (code) {
    const source = ts.createSourceFile(name,text,ts.ScriptTarget.Latest);
    const error = (source as ts.SourceFile & {parseDiagnostics: readonly ts.Diagnostic[]}).parseDiagnostics[0];
    if (error) {
      const {line,character}=source.getLineAndCharacterOfPosition(error.start ?? 0);
      return ':'+(line+1)+':'+(character+1)+' 语法错误 TS'+error.code+'，请核对该位置的字符、转义与括号';
    }
  }
}

export type Readback = {error: string} | {blobs: Map<string,string>};
export async function readback(root:string, task:ProposedTask, files:FileDiffEntry[], base:string, priorFiles:readonly string[]=[]):Promise<Readback> {
  const blobs=new Map<string,string>();
  const scope=task.writeScope;
  if (task.role==='verify' || task.role==='design' || scope?.length===0) return {blobs};
  const within=(file:string,dir:string)=>file===dir || file.startsWith(dir+'/');
  const targets=task.targetFiles.filter(name=>!scope || scope.some(dir=>within(name,dir)));
  const writes=files.filter(file=>file.status!=='deleted');
  const inherited=new Set<string>();
  for (const f of files) if (f.status==='deleted') blobs.set(f.path,'deleted');
  for (const target of targets) {
    if (writes.some(f=>within(f.path,target))) continue;
    const retained=priorFiles.filter(name=>within(name,target) && !files.some(f=>f.path===name));
    if (retained.length) retained.forEach(name=>inherited.add(name));
    else return {error:target+' 未落盘或与本次基线相同，请补齐指定文件'};
  }
  if (!files.length && scope?.length && (task.role==='implement'||task.role==='docs')) return {error:'未检测到本次写入，请在授权范围内提交实际文件变更'};
  const dir=await realpath(root);
  let total=0;
  for (const name of [...writes.map(f=>f.path), ...inherited]) {
    if (scope && !scope.some(s=>within(name,s))) return {error:'文件超出本次授权写入范围'};
    if (name.split('/').some(part=>!part||part==='.'||part==='..'||part==='.git') || /[\\\x00-\x1f]/.test(name)) return {error:'文件名不可核对'};
    const path=join(dir,name);
    try {
      if (await realpath(path)!==path) return {error:name+' 不是工作树内的普通文件'};
      const handle=await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat=await handle.stat();
        if (!stat.isFile() || stat.size>16*1024*1024 || (total+=stat.size)>64*1024*1024) return {error:name+' 不是可回读的常规交付或超出回读上限'};
        const bytes=Buffer.alloc(stat.size+1);
        let used=0;
        while (used<bytes.length) {
          const n=(await handle.read(bytes,used,bytes.length-used,null)).bytesRead;
          if (!n) break;
          used+=n;
        }
        if (used!==stat.size) return {error:name+' 回读期间内容已变化'};
        const data=bytes.subarray(0,used);
        const issue=invalid(name,data);
        if (issue) return {error:name+(issue.startsWith(':')?'':' ')+issue};
        if (!inherited.has(name)) blobs.set(name,createHash(base.length===64?'sha256':'sha1').update('blob '+used+'\0').update(data).digest('hex'));
      } finally { await handle.close(); }
    } catch {return {error:name+' 无法回读，请确认文件在本次工作树内且可读取'};}
  }
  return {blobs};
}
