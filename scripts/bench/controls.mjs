// Reference candidates only. Do not import the judge, its inputs, or its assertions here.
// No model credentials, external projects or user imports are needed.
const source = {
  A1: lang=>lang==='zh'?{save:'提交',cancel:'取消'}:{save:'Save',cancel:'Cancel'},
  A2: (loading,items)=>loading?'loading':items.length?'list':'empty',
  A3: xs=>xs.map(x=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(x))),
  A4: rows=>rows.slice().sort((a,b)=>(a.score??Infinity)-(b.score??Infinity)),
  B1: q=>{
    const query=Object.fromEntries(['city','tag'].filter(k=>q[k]).map(k=>[k,q[k]]));
    return {query,labels:Object.values(query)};
  },
  B2: rows=>{
    const field=v=>{
      const s=String(v??'');
      return /[,"\n\r]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
    };
    return ['id,name,note',...rows.map(r=>[r.id,r.name,r.note].map(field).join(','))].join('\n');
  },
  B3: server=>({api:server>0,ui:server>0}),
  B4: s=>s.cancelled?{...s}:{...s,remaining:s.remaining+1,cancelled:true},
  B5: s=>{const status=s.status??s.code;return {response:{status},display:status};},
  C1: ()=>{
    let n=1;
    return {book:async()=>{if(n===0)return false;n--;return true;},remaining:()=>n};
  },
  C2: ()=>{
    const reservations=new Map();
    return {book:async key=>{
      if(reservations.has(key))return reservations.get(key);
      if(reservations.size===2)throw Error('sold out');
      const receipt={id:'r'+(reservations.size+1)};
      reservations.set(key,receipt);return receipt;
    },remaining:()=>2-reservations.size};
  },
  C3: async (send,refresh)=>{
    const r=await send();return {enabled:true,remaining:r.status===409?await refresh():r.remaining};
  },
  C4: ()=>({response:{available:2},consume:r=>r.available??r.left}),
  C5: (p,q)=>p*q+(p*q>=100?0:8),
};
export function control(id) {
  if(id==='A5')return {'README.md':'# Demo\n\nnode demo.mjs\n'};
  if(!Object.hasOwn(source,id))throw Error('No control '+id);
  const result={'main.mjs':'export default '+source[id].toString()+';\n'};
  if(id==='B5')result['README.md']='# Demo\nReturn status; accept legacy code on input.\n';
  return result;
}
