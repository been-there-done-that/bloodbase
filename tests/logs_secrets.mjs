// Sends a marker through every way a key or token can come and looks for it in the logs (port 8148).
const U='http://127.0.0.1:8148',M='SEKRET'+Date.now();
const g=(p,o={})=>fetch(U+p,{redirect:'manual',...o}).then(r=>r.text()).catch(()=>'');
const J={'content-type':'application/json'};
await g('/rest/v1/x?apikey='+M);await g('/rest/v1/x?ap%69key='+M);await g('/rest/v1/x?APIKEY='+M);await g('/auth/v1/verify?type=signup&token='+M);await g('/auth/v1/verify?token_hash='+M);await g('/auth/v1/callback?code='+M+'&state='+M);
await g('/storage/v1/object/sign/b/a.txt?token='+M);await g('/storage/v1/object/upload/sign/b/a?token='+M);await g('/realtime/v1/websocket?apikey='+M);await g('/storage/v1/s3/b/k?X-Amz-Signature='+M+'&X-Amz-Credential='+M+'&X-Amz-Security-Token='+M);
await g('/rest/v1/x',{headers:{authorization:'Bearer '+M,apikey:M,cookie:'bb_session='+M}});await g('/auth/v1/token?grant_type=password',{method:'POST',headers:J,body:JSON.stringify({email:'a@b.c',password:M})});await g('/auth/v1/token?grant_type=refresh_token&refresh_token='+M,{method:'POST'});await g('/auth/v1/verify?access_token='+M+'&provider_token='+M+'&code_verifier='+M+'&password='+M+'&secret='+M+'&id_token='+M);
await g('/rest/v1/x?x=1;apikey='+M);await g('/graphql/v1?query='+encodeURIComponent('{a}')+'&jwt='+M);
const l=await fetch(U+'/api/login',{method:'POST',headers:{...J,'x-bloodbase':'1',origin:U},body:JSON.stringify({username:'owner',password:'correct-horse-battery'})});const ck=(l.headers.get('set-cookie')||'').split(';')[0];console.log('login',l.status);
for(const p of ['/api/logs/list?limit=500','/metrics']){const r=await fetch(U+p,{headers:{cookie:ck,'x-bloodbase':'1'}});const t=await r.text();console.log(p,r.status,t.length,'secrets found:',t.split(M).length-1);for(const m of t.matchAll(new RegExp('.{60}'+M,'g')))console.log('  ',m[0])}
const no=await fetch(U+'/metrics');console.log('metrics without key',no.status,'logs without session',(await fetch(U+'/api/logs')).status);
