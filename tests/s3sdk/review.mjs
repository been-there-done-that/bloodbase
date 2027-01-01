// One check for each finding of the storage review. Copy to a folder with @aws-sdk/client-s3 and run: node review.mjs 8145
// Server as for tests/storage_s3.mjs (POSTGRES_DB=storage_b, devkey/devsecret).
import {S3Client,ListObjectsV2Command,ListObjectsCommand,CreateMultipartUploadCommand,UploadPartCommand,ListMultipartUploadsCommand,AbortMultipartUploadCommand} from '@aws-sdk/client-s3';
import {createHmac} from 'node:crypto';import {execFileSync} from 'node:child_process';
const P=process.argv[2]||8145,U=`http://127.0.0.1:${P}/storage/v1`,SECRET='reallyreallyreallyreallyverysafe';
const b=o=>Buffer.from(JSON.stringify(o)).toString('base64url');const jwt=p=>{const h=b({alg:'HS256',typ:'JWT'})+'.'+b({iss:'supabase',iat:1700000000,exp:4102444800,...p});return h+'.'+createHmac('sha256',SECRET).update(h).digest('base64url')};
const SVC=jwt({role:'service_role'}),ANON=process.env.ANON_KEY;
const sql=q=>execFileSync('docker',['exec','-i','bloodbase-dev-db','psql','-U','supabase_admin','-d',process.env.DB||'storage_b','-v','ON_ERROR_STOP=1','-qtA'],{input:q,encoding:'utf8'}).trim();
let n=0,bad=0;const ok=(t,c,d)=>{n++;if(!c){bad++;console.log('FAIL',t,JSON.stringify(d)?.slice(0,300))}};
const s3=new S3Client({endpoint:U+'/s3',region:'local',forcePathStyle:true,maxAttempts:1,credentials:{accessKeyId:'devkey',secretAccessKey:'devsecret'}});
const F=(p,o={})=>fetch(U+p,{...o,headers:{authorization:'Bearer '+SVC,...o.headers}});
const B='zz-review',L='zz-review-small';
const clean=()=>sql(`set session_replication_role=replica; delete from storage.objects where bucket_id in ('${B}','${L}'); delete from storage.buckets where id in ('${B}','${L}'); drop policy if exists zz_review on storage.objects;`);
clean();
try{
  for(const[id,l]of[[B,null],[L,1024]])ok('bucket '+id,(await F('/bucket',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,name:id,public:false,file_size_limit:l})})).ok);
  // 14: folders beyond one page and beyond 5000 rows
  sql(`insert into storage.objects(bucket_id,name,version,metadata) select '${B}','a/'||lpad(g::text,5,'0'),gen_random_uuid()::text,'{"size":1,"eTag":"x"}' from generate_series(1,6000) g;
       insert into storage.objects(bucket_id,name,version,metadata) select '${B}','d'||lpad(g::text,4,'0')||'/f',gen_random_uuid()::text,'{"size":1,"eTag":"x"}' from generate_series(1,1205) g;
       insert into storage.objects(bucket_id,name,version,metadata) values('${B}','z.txt',gen_random_uuid()::text,'{"size":1,"eTag":"x"}')`);
  const all=async(make,next)=>{const pre=[],keys=[];let t,i=0;do{const r=await s3.send(make(t));pre.push(...(r.CommonPrefixes||[]).map(x=>x.Prefix));keys.push(...(r.Contents||[]).map(x=>x.Key));t=r.IsTruncated?next(r):undefined;if(r.IsTruncated&&!t)return{pre,keys,lost:true}}while(t&&++i<40);return{pre,keys,i}};
  let r=await all(t=>new ListObjectsV2Command({Bucket:B,Delimiter:'/',ContinuationToken:t}),x=>x.NextContinuationToken);
  ok('v2: every folder once',!r.lost&&r.pre.length===1206&&new Set(r.pre).size===1206&&r.keys.join()==='z.txt',{lost:r.lost,n:r.pre.length,k:r.keys.slice(0,3)});
  r=await all(t=>new ListObjectsCommand({Bucket:B,Delimiter:'/',Marker:t}),x=>x.NextMarker);ok('v1: every folder once',!r.lost&&r.pre.length===1206&&r.keys.length===1,{lost:r.lost,n:r.pre.length});
  r=await all(t=>new ListObjectsV2Command({Bucket:B,ContinuationToken:t}),x=>x.NextContinuationToken);ok('v2 without folders: every file once',r.keys.length===7206&&new Set(r.keys).size===7206,r.keys.length);
  r=await all(t=>new ListObjectsV2Command({Bucket:B,Prefix:'a/',StartAfter:'a/05000',MaxKeys:300,ContinuationToken:t}),x=>x.NextContinuationToken);ok('start-after with pages',r.keys.length===1000&&r.keys[0]==='a/05001',[r.keys.length,r.i]);
  r=await s3.send(new ListObjectsV2Command({Bucket:B,Delimiter:'/',MaxKeys:1206}));ok('never more than 1000',r.KeyCount===1000&&r.IsTruncated,r.KeyCount);
  // 4: TUS without a length keeps to the bucket's limit
  const meta=(bk,nm)=>`bucketName ${btoa(bk)},objectName ${btoa(nm)},contentType ${btoa('text/plain')}`;
  let x=await F('/upload/resumable',{method:'POST',headers:{'tus-resumable':'1.0.0','upload-defer-length':'1','upload-metadata':meta(L,'t')}});let loc=x.headers.get('location');const at=u=>u.startsWith('http')?u.replace(/^https?:\/\/[^/]+/,`http://127.0.0.1:${P}`):`http://127.0.0.1:${P}${u}`;
  ok('tus created',x.status===201,x.status);
  const patch=(o,body,h={})=>fetch(at(loc),{method:'PATCH',headers:{authorization:'Bearer '+SVC,'tus-resumable':'1.0.0','upload-offset':String(o),'content-type':'application/offset+octet-stream',...h},body});
  x=await patch(0,'x'.repeat(1000));ok('tus: within the limit',x.status===204,x.status);x=await patch(1000,'x'.repeat(1000));ok('tus: over the limit refused',x.status===413,x.status);
  // 6: a signed address for a new file does not replace one
  await F(`/object/${B}/keep.txt`,{method:'POST',headers:{'content-type':'text/plain'},body:'original'});
  const sg=await (await F(`/object/upload/sign/${B}/keep2.txt`,{method:'POST'})).json();const tok=new URL('http://x'+sg.url).searchParams.get('token');
  await F(`/object/${B}/keep2.txt`,{method:'POST',headers:{'content-type':'text/plain'},body:'original'});
  x=await fetch(U+'/upload/resumable/sign',{method:'POST',headers:{'tus-resumable':'1.0.0','x-signature':tok,'x-upsert':'true','upload-length':'4','upload-metadata':meta(B,'keep2.txt')}});
  if(x.status===201){loc=x.headers.get('location');x=await fetch(at(loc),{method:'PATCH',headers:{'tus-resumable':'1.0.0','x-signature':tok,'x-upsert':'true','upload-offset':'0','content-type':'application/offset+octet-stream'},body:'evil'})}
  ok('signed address does not replace a file',(await (await F(`/object/${B}/keep2.txt`)).text())==='original',x.status);
  // 11: parts keep to the limit together
  const mp=await s3.send(new CreateMultipartUploadCommand({Bucket:L,Key:'m'}));const part=(i,s)=>s3.send(new UploadPartCommand({Bucket:L,Key:'m',UploadId:mp.UploadId,PartNumber:i,Body:'x'.repeat(s)})).then(()=>200,e=>e.$metadata?.httpStatusCode??String(e));
  ok('first part',await part(1,800)===200);{const c=await part(2,800);ok('parts over the limit together refused',c===413,c)};ok('a part may be sent again',await part(1,900)===200);
  await s3.send(new AbortMultipartUploadCommand({Bucket:L,Key:'m',UploadId:mp.UploadId}));
  // 15: strangers do not see each other's uploads
  sql(`create policy zz_review on storage.objects for all to anon using (bucket_id='${B}') with check (bucket_id='${B}')`);
  const an=new S3Client({endpoint:U+'/s3',region:'local',forcePathStyle:true,maxAttempts:1,credentials:{accessKeyId:'stub',secretAccessKey:ANON,sessionToken:ANON}});
  let u;try{u=await an.send(new CreateMultipartUploadCommand({Bucket:B,Key:'anon'}));const l=await an.send(new ListMultipartUploadsCommand({Bucket:B}));ok('anonymous uploads are not listed',!(l.Uploads||[]).length,l.Uploads);await an.send(new AbortMultipartUploadCommand({Bucket:B,Key:'anon',UploadId:u.UploadId}))}catch(e){ok('anonymous multipart',false,String(e))}
  // 7: an upload during a move is never lost
  let lost=0,both=0;for(let i=0;i<40;i++){const s=`r/${i}`,d=`q/${i}`;await F(`/object/${B}/${s}`,{method:'POST',body:'old'.repeat(20000)});
    const[mv,up]=await Promise.all([F('/object/move',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({bucketId:B,sourceKey:s,destinationKey:d})}),new Promise(f=>setTimeout(f,i%8)).then(()=>F(`/object/${B}/${s}`,{method:'PUT',headers:{'x-upsert':'true'},body:'new'.repeat(20000)}))]);
    const g=async k=>{const z=await F(`/object/${B}/${k}`);return z.ok?(await z.text()).slice(0,3):z.status};const[a,c]=[await g(s),await g(d)];if(mv.ok&&up.ok)both++;if(up.ok&&a!=='new'&&c!=='new')lost++;if([a,c].every(v=>typeof v==='number'))lost++}
  ok('no upload lost in 40 races with a move',lost===0,{lost,both});
}finally{clean()}
console.log(`${n-bad}/${n} ok`);process.exit(bad?1:0);
