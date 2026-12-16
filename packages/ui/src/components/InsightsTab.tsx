import { useEffect, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import type { Cohort, ProjectInsights, WorkRole } from '@agent-office/shared';
import { apiClient } from '../api/client';
import { useOfficeStore } from '../store/useOfficeStore';

const roles: Record<WorkRole,string> = { design:'设计', implement:'实现', verify:'验证', docs:'文档', other:'未分类' };
const outcomes = { merged:'已合入', passed:'待合入', blocked:'受阻', rework:'待返工' };
const card = 'rounded-xl border border-ao-hairline p-3 bg-ao-surface';
const action = 'inline-flex items-center gap-1 rounded-md border border-ao-hairline px-2 py-1 text-ao-primary hover:bg-ao-hover disabled:opacity-50';
const heading = 'text-sm font-semibold text-ao-primary';
const table = 'w-full text-right whitespace-nowrap tabular-nums [&_th]:font-medium [&_tr]:border-b [&_tr]:border-ao-hairline [&_td]:py-1.5 [&_th]:py-1';
function time(r: {medianMs:number|null; timed:number}, n:number) {
  const t = r.medianMs;
  if (t === null) return '—';
  const text = t < 1000 ? t+' ms' : t < 60000 ? (t/1000).toFixed(1)+' 秒' : (t/60000).toFixed(1)+' 分';
  return text + (r.timed === n ? '' : ' ('+r.timed+'/'+n+')');
}
function save(data:ProjectInsights) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const link = document.createElement('a');
  link.href=url;
  link.download='AgentFlagship-project-observations.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}
function Comparison({single,team}:{single:Cohort;team:Cohort}) {
  return <div className="overflow-auto"><table className={table}>
    <thead><tr><th className="text-left">执行方式</th><th>批次</th><th>验收通过</th><th>已合入</th><th>含重试</th><th>执行中位时长</th></tr></thead>
    <tbody>{[single,team].map((row,i) => <tr key={i}>
      <td className="text-left text-ao-primary">{i ? '多人' : '单人'}</td><td>{row.runs}</td>
      {[row.passed,row.merged,row.retried].map((value,j) => <td key={j}>{row.runs ? value+' / '+row.runs : '—'}</td>)}
      <td>{time(row,row.runs)}</td>
    </tr>)}</tbody>
  </table></div>;
}
function Report({data}:{data:ProjectInsights}) {
  const [role,setRole] = useState('all');
  const [index,setIndex] = useState(0);
  const {single,team,excluded,matched,profiles,recent} = data;
  const n = single.runs+team.runs;
  const pair = matched[index];
  const visible = profiles.filter(m => role === 'all' || role === m.role);
  return <>
    <div className="grid grid-cols-3 gap-2">{[
      ['纳入批次',n],['验收通过',single.passed+team.passed],['已合入',single.merged+team.merged],
    ].map(([name,value]) => <div key={name} className={card}>{name}
      <div className="text-xl font-semibold tabular-nums text-ao-primary">{n ? value : '—'}</div></div>)}</div>
    <p>未纳入：未结算或不适用 {excluded.unfinished} · 证据不全 {excluded.incomplete} · 中途换人 {excluded.handoff}</p>
    {!n ? <div className={card}><h3 className={heading}>还没有可统计的交付</h3>
      <p>完成一次有执行回执的代码交付后，重新打开此页或刷新。不需要导入评测表。</p></div> : <>
      <div className={card}>
        <div className="flex items-center justify-between gap-2 flex-wrap mb-2"><h3 className={heading}>成员画像 · 按实际执行人</h3>
          <select className={action+' bg-ao-surface'} aria-label="筛选任务角色" value={role} onChange={e=>setRole(e.target.value)}>
            <option value="all">全部角色</option>{[...new Set(profiles.map(m=>m.role))].map(k=><option key={k} value={k}>{roles[k]}</option>)}
          </select></div>
        <div className="overflow-auto max-h-52"><table className={table} data-testid="member-profiles">
          <thead><tr><th className="text-left">成员 / 角色</th><th>任务</th><th>一次回传</th><th>有效回传</th><th>重试</th><th>中位时长</th></tr></thead>
          <tbody>{visible.map(m => <tr key={m.member+':'+m.role}>
            <td className="text-left"><strong className="text-ao-primary">{m.member==='other'?'其他成员合计':m.member}</strong> · {roles[m.role]}</td>
            <td>{m.tasks}</td><td>{m.first}</td><td>{m.returned}</td><td>{m.retried}</td><td>{time(m,m.tasks)}</td>
          </tr>)}</tbody>
        </table></div>
        <p className="mt-2">一次回传指无需重试且回执有效。成员回传不等于整批验收通过。</p>
      </div>
      <div className={card}>
        <div className="flex gap-2 flex-wrap justify-between items-center mb-2"><h3 className={heading}>单人和多人 · 同类任务对照</h3>
          {pair && <select aria-label="选择任务组合" value={index} onChange={e=>setIndex(Number(e.target.value))} className={action+' max-w-full bg-ao-surface'}>
            {matched.map((m,i)=><option key={i} value={i}>{m.roles.map(k=>roles[k]).join(' + ')}</option>)}
          </select>}</div>
        {pair ? <><Comparison {...pair}/><p className="mt-2 text-teal-700 dark:text-teal-300">{Math.min(pair.single.runs,pair.team.runs)<5 ? '样本不足：至少一组少于 5 批。' : '角色及数量相同，任务难度仍可能不同。'}仅作观察，不推断收益。</p></> :
          <p>尚无相同角色和任务数量的两组记录，暂不比较。</p>}
        <details className="mt-2"><summary className="cursor-pointer">全部批次 · 不区分任务难度</summary><Comparison {...data}/></details>
      </div>
      <div className={card}><h3 className={heading}>最近执行 · 按末次退出时间</h3>
        <div className="mt-2 flex flex-wrap gap-1.5">{recent.map((r,i) => <span key={i} className={'rounded px-2 py-1 '+(r.outcome==='merged'?'bg-teal-500/10 text-teal-700 dark:text-teal-300':'bg-ao-subtle')}>
          {r.mode==='team'?'多人':'单人'} · {r.tasks} 任务 · {outcomes[r.outcome]}{r.retried?' · 重试':''}</span>)}{!recent.length && '暂无完整计时'}</div></div>
    </>}
    <p>执行时长从首次启动到最后退出，含重试和间隔，不累加并行时间。括号表示有效计时数 / 总数。这里不统计费用，也不代替受控评测。</p>
  </>;
}
function SessionReport({id}:{id:string}) {
  const [data,setData] = useState<ProjectInsights>();
  const [error,setError] = useState(false);
  const [cycle,refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    apiClient.projectInsights(id,controller.signal).then(value => {
      if (controller.signal.aborted) return;
      if (value?.schema !== 'project-observations-v1') throw new Error('Unexpected schema');
      setData(value);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  },[id,cycle]);
  return <section data-testid="project-insights" className="space-y-3 text-xs leading-5 text-ao-secondary">
    <div className="flex justify-between items-center gap-2 flex-wrap"><strong>本机历史 · 只读</strong><div className="flex gap-2">
      <button className={action} disabled={!data && !error} onClick={()=>{setData(undefined);setError(false);refresh(c=>c+1);}}><RefreshCw size={13}/>刷新</button>
      <button className={action} disabled={!data || !data.profiles.length} onClick={()=>data && save(data)}><Download size={13}/>导出实绩摘要</button>
    </div></div>
    {error ? <p role="alert">无法读取当前项目，请确认内核已更新并刷新。</p> : data ? <Report data={data}/> : <p role="status">正在汇总交付回执…</p>}
  </section>;
}
export default function InsightsTab() {
  const session = useOfficeStore(s=>s.activeSession);
  return session?.workspacePath ? <SessionReport key={JSON.stringify([session.id,session.workspacePath])} id={session.id}/> : <p>请先选择项目会话。</p>;
}
