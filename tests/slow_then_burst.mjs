// One slow query on a quiet server must not turn healthy requests away.
// pid=$(sh tools/dev.sh 8153 POSTGRES_DB=meta_b PGRST_DB_SCHEMAS=public PGRST_DB_PRE_REQUEST= PGRST_DB_ANON_ROLE=anon); node tests/slow_then_burst.mjs; kill $pid
import {execFileSync} from 'node:child_process';
const U=process.env.URL_BASE||'http://127.0.0.1:8153',DB=process.env.POSTGRES_DB||'meta_b';
const sql=q=>execFileSync('psql',['-h','127.0.0.1','-p','5455','-U','postgres','-d',DB,'-tAc',q],{encoding:'utf8',env:{...process.env,PGPASSWORD:'spec'}});
sql("create or replace function public.bb_slow(s float) returns int language sql volatile as $$select 1 from pg_sleep(s)$$; grant execute on function public.bb_slow to anon; notify pgrst, 'reload schema'");
const rpc=s=>fetch(U+'/rest/v1/rpc/bb_slow',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({s})}).then(async r=>{await r.text();return r.status});
let bad=0;const count=a=>JSON.stringify(a.reduce((m,x)=>(m[x]=(m[x]||0)+1,m),{}));
try{
  await new Promise(f=>setTimeout(f,1500));console.log('warm',await rpc(0));
  for(const round of [1,2,3]){
    const slow=rpc(9);await new Promise(f=>setTimeout(f,7000));
    const burst=await Promise.all(Array.from({length:24},()=>rpc(0)));const s=await slow;
    const ok=burst.every(x=>x===200)&&s===200;if(!ok)bad++;console.log(ok?'ok  ':'FAIL','round',round,'burst',count(burst),'slow',s);
  }
}finally{sql('drop function if exists public.bb_slow(float)')}
process.exit(bad?1:0);
