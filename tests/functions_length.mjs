// A function's answer that lies about its length must not leak into the next answer on the same connection.
// sh tools/dev.sh 8156 POSTGRES_DB=meta_b FUNCTIONS_URL=http://127.0.0.1:8157 FUNCTIONS_NO_VERIFY_JWT=pub && node tests/functions_length.mjs
import net from 'node:net';
const A={both:'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n28\r\nhelloHTTP/1.1 200 OK\r\nX-Evil: 1\r\n\r\nevil\r\n0\r\n\r\n',
 two:'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 9\r\n\r\nhelloevil',long:'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhelloHTTP/1.1 200 OK\r\nX-Evil: 1\r\nContent-Length: 0\r\n\r\n',
 short:'HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhello',plus:'HTTP/1.1 200 OK\r\nContent-Length: +5\r\n\r\nhello',good:'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello',chunked:'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n',none:'HTTP/1.1 204 No Content\r\n\r\n'};
const srv=net.createServer(c=>{c.once('data',d=>{const k=/\/pub\/(\w+)/.exec(d)[1];c.write(A[k]);setTimeout(()=>c.destroy(),150)});c.on('error',()=>{})}).listen(Number(process.env.RUNTIME_PORT||8157));await new Promise(f=>srv.once('listening',f));
let bad=0;for(const k of Object.keys(A)){const r=await new Promise(f=>{let b='';const c=net.connect(Number(process.env.PORT||8156),'127.0.0.1',()=>c.write(`GET /functions/v1/pub/${k} HTTP/1.1\r\nHost: x\r\n\r\n`));let sent=false;c.on('data',d=>{b+=d;});setTimeout(()=>{if(!c.destroyed&&!sent){sent=true;c.write('GET /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')}},500);c.on('error',()=>{});c.on('close',()=>f(b));setTimeout(()=>{c.destroy();f(b)},2500)});
  const heads=r.split(/(?=HTTP\/1\.1 \d)/);const evil=heads.slice(1).some(h=>/^HTTP[^]*X-Evil/i.test(h));const first=heads[0]||'';const ok=/^HTTP\/1\.1 \d/.test(first)&&!evil&&(k!=='good'||first.includes('hello'))&&(k!=='none'||/ 204 /.test(first));if(!ok)bad++;
  console.log(ok?'ok  ':'FAIL',k.padEnd(8),heads.map(h=>h.split('\r\n')[0].slice(9)+(/content-length/i.test(h)?' CL':'')+(/transfer-encoding/i.test(h)?' TE':'')).join(' | '))}
process.exit(bad?1:0);
