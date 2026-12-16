import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const page = readFileSync(new URL('index.html',import.meta.url));
export function createDemo() {
  let owner = null;
  return createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    const send = (status, state) => {
      res.writeHead(status,{'Content-Type':'application/json'});
      res.end(JSON.stringify({state, remaining:owner===null ? 1 : 0}));
    };
    if (req.method==='GET' && req.url==='/') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
      return res.end(page);
    }
    if (req.method==='GET' && req.url==='/stock') return send(200,'stock');
    if (req.method!=='POST' || req.headers['x-demo']!=='seat') return send(400,'invalid');
    if (req.url==='/reset') { owner=null; return send(200,'ready'); }
    if (req.url==='/outage') return send(503,'retry');
    const key=req.headers['idempotency-key'];
    if (req.url!=='/book' || !key || !/^[a-z0-9-]{1,64}$/i.test(key)) return send(400,'invalid');
    // Synthetic, single process only: never yield between reading and writing the seat.
    if (owner===key) return send(200,'replayed');
    if (owner!==null) return send(409,'sold-out');
    owner=key;
    return send(201,'reserved');
  });
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const server=createDemo();
  server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port));
}
