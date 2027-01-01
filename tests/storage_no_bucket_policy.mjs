// A policy on storage.objects alone is enough: prints each answer, to compare the official server with ours.
// node tests/storage_no_bucket_policy.mjs <storage url> <db> <jwt secret>
import crypto from 'node:crypto'; import { execFileSync } from 'node:child_process';
const [U,db,secret]=process.argv.slice(2);const b=x=>Buffer.from(JSON.stringify(x)).toString('base64url');const jwt=p=>{const h=b({alg:'HS256',typ:'JWT'})+'.'+b({...p,exp:Math.floor(Date.now()/1000)+600});return h+'.'+crypto.createHmac('sha256',secret).update(h).digest('base64url')};
const sql=q=>execFileSync('docker',['exec','bloodbase-dev-db','psql','-U','supabase_admin','-d',db,'-v','ON_ERROR_STOP=1','-tAc',q],{encoding:'utf8'});
const sub='11111111-1111-4111-8111-111111111111',T=jwt({role:'authenticated',sub,aud:'authenticated'});
sql(`insert into storage.buckets(id,name,public) values('zz-pics','zz-pics',false) on conflict do nothing; drop policy if exists zz_mine on storage.objects; create policy zz_mine on storage.objects for all to authenticated using (bucket_id='zz-pics' and owner_id=(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')) with check (bucket_id='zz-pics')`);
console.log('bucket policies:',sql("select count(*) from pg_policy where polrelid='storage.buckets'::regclass").trim());
const H={authorization:'Bearer '+T,apikey:T};const go=async(m,p,o={})=>{const r=await fetch(U+p,{method:m,headers:{...H,...o.h},body:o.b});console.log(m,p,r.status,(await r.text()).slice(0,140))};
await go('POST','/object/zz-pics/a.txt',{h:{'content-type':'text/plain'},b:'x'});
await go('PUT','/object/zz-pics/a.txt',{h:{'content-type':'text/plain'},b:'y'});
await go('POST','/object/sign/zz-pics/a.txt',{h:{'content-type':'application/json'},b:'{"expiresIn":60}'});
await go('POST','/object/copy',{h:{'content-type':'application/json'},b:JSON.stringify({bucketId:'zz-pics',sourceKey:'a.txt',destinationKey:'b.txt'})});
await go('POST','/object/move',{h:{'content-type':'application/json'},b:JSON.stringify({bucketId:'zz-pics',sourceKey:'b.txt',destinationKey:'c.txt'})});
await go('POST','/object/upload/sign/zz-pics/d.txt',{h:{'content-type':'application/json'},b:'{}'});
await go('POST','/object/list/zz-pics',{h:{'content-type':'application/json'},b:'{"prefix":""}'});
await go('GET','/object/authenticated/zz-pics/a.txt');await go('GET','/bucket/zz-pics');
await go('DELETE','/object/zz-pics/a.txt');await go('DELETE','/object/zz-pics/c.txt');
await go('POST','/object/zz-nobucket/a.txt',{h:{'content-type':'text/plain'},b:'x'});
sql(`drop policy zz_mine on storage.objects`);
