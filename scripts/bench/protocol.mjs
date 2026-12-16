import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createProtocol } from './analysis.mjs';
import { join, dirname } from 'node:path';

const hash=data=>createHash('sha256').update(data).digest('hex');
const dir=dirname(fileURLToPath(import.meta.url));
export const cases=JSON.parse(readFileSync(join(dir,'cases.json')));
const judges=['judge.mjs','protocol.mjs','analysis.mjs','run.mjs',
  ...[...new Set(cases.map(c=>c.test).filter(Boolean))].map(name=>'../../packages/kernel/test/'+name+'.test.ts')];
export const protocolHash=hash(JSON.stringify(cases)+judges.map(file=>hash(readFileSync(join(dir,file)))).join(''));

// Send only public problem titles and fingerprints to the browser. No judges or solutions.
export const manifest={protocolHash,cases:cases.map(c=>({id:c.id,name:c.name,taskHash:hash(JSON.stringify(c))}))};
export const {schedule,report,nextTrial,inspect}=createProtocol(manifest);
