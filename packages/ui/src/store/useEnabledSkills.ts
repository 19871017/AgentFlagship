import { useEffect, useState } from 'react';
import type { SkillItem } from '@agent-office/shared';
import { apiClient } from '../api/client';
import { useOfficeStore } from './useOfficeStore';

export const pluginEvent='af:plugin-change';
const empty:SkillItem[]=[];
export function useEnabledSkills() {
  const id=useOfficeStore(s=>s.activeSession?.id);
  const library=useOfficeStore(s=>s.skills);
  const [data,setData]=useState<{id:string;skills:SkillItem[]}>();
  useEffect(()=>{
    if(!id)return;
    let serial=0;
    const refresh=()=>{
      const request=++serial;
      setData(undefined);
      void apiClient.enabledSkills(id).then(({skills})=>{
        if(request===serial) setData({id,skills});
      }).catch(()=>{});
    };
    refresh();window.addEventListener(pluginEvent,refresh);
    return ()=>{serial++;window.removeEventListener(pluginEvent,refresh);};
  },[id,library]);
  return data && data.id===id ? data.skills : empty;
}
