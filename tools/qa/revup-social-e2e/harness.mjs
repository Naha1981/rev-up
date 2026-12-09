import http from 'node:http';
import worker from '/tmp/rv/workers/revup-cf/dist-test/index.mjs';
const PORT=8787, ORIGIN=`http://localhost:${PORT}`;
const realFetch=globalThis.fetch; const MOCK=process.env.MOCK!=='0';
export const calls=[]; globalThis.__calls=calls;
const GOOD='sk_goodkey_123';
globalThis.fetch=async(u,init={})=>{
  u=String(u);
  if(!u.startsWith('https://zernio.com/api/v1')||!MOCK||globalThis.__live) return realFetch(u,init);
  const path=u.slice('https://zernio.com/api/v1'.length); const auth=(init.headers?.authorization)||'';
  const body=init.body?JSON.parse(init.body):null; calls.push({method:init.method||'GET',path,body,headers:init.headers});
  const J=(s,o)=>new Response(JSON.stringify(o),{status:s,headers:{'content-type':'application/json'}});
  if(auth!=='Bearer '+GOOD) return J(401,{error:'Invalid API key'});
  if(path.startsWith('/accounts')) return J(200,{accounts:globalThis.__accounts||[]});
  if(path.startsWith('/profiles?')) return J(200,{profiles:[{_id:'prof_1'}]});
  if(path.startsWith('/connect/')){const m=/redirect_url=([^&]+)/.exec(path);const plat=path.split('/')[2].split('?')[0];
    return J(200,{authUrl:`${ORIGIN}/__mock_oauth?plat=${plat}&to=${m[1]}`});}
  if(path==='/posts'){ if(body.mediaItems){const r=await realFetch(body.mediaItems[0].url);calls.push({mediaFetch:r.status,type:r.headers.get('content-type')});}
    if(globalThis.__postMode==='fail') return J(200,{post:{_id:'post_f',status:'failed',platforms:[{platform:body.platforms[0].platform,status:'failed',error:'Page permission missing'}]}});
    if(globalThis.__postMode==='timeout') return J(503,{});
    return J(201,{post:{_id:'post_1',status:'published',platforms:[{platform:body.platforms[0].platform,status:'published',platformPostId:'fb_123',platformPostUrl:'https://facebook.com/demo/posts/123'}]}});}
  if(path.startsWith('/posts/')) return J(200,{post:{_id:'post_1',status:'published',platforms:[{status:'published',platformPostId:'fb_9'}]}});
  return J(404,{});
};
const env={DATABASE_URL:'postgres://postgres@/postgres?host=/tmp/pgdata',DJANGO_SECRET_KEY:'x',ENCRYPTION_KEY_SALT:'salt',PF_MERCHANT_ID:'',PF_MERCHANT_KEY:'',PF_PASSPHRASE:'',GROQ_API_KEY:'',ZERNIO_API_KEY:'',ZERNIO_WEBHOOK_SECRET:''};
http.createServer(async(req,res)=>{
  const url=new URL(req.url,ORIGIN);
  if(url.pathname==='/__mock_oauth'){const to=decodeURIComponent(url.searchParams.get('to'));const plat=url.searchParams.get('plat');
    if(globalThis.__accounts && !globalThis.__noadd) globalThis.__accounts.push({_id:'acc_'+plat,platform:plat,platformUserId:'u_'+plat,displayName:'Demo '+plat+' page',username:'demo_'+plat,isActive:true,profilePicture:''});
    res.writeHead(302,{location:to+'&connected='+plat+'&profileId=prof_1'});return res.end();}
  if(url.pathname==='/__ctl'){const d=JSON.parse(url.searchParams.get('j'));Object.assign(globalThis,d);res.writeHead(200);return res.end(JSON.stringify({calls}));}
  const chunks=[];for await(const c of req)chunks.push(c);
  const r=new Request(ORIGIN+req.url,{method:req.method,headers:req.headers,body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(chunks),duplex:'half'});
  try{const resp=await worker.fetch(r,env,{waitUntil(){},passThroughOnException(){}});
    const h={};resp.headers.forEach((v,k)=>{h[k]=v});const sc=resp.headers.getSetCookie?.();if(sc?.length)h['set-cookie']=sc.map(c=>c.replace(/;\s*Secure/i,''));
    res.writeHead(resp.status,h);res.end(Buffer.from(await resp.arrayBuffer()));}catch(e){res.writeHead(500);res.end(String(e.stack))}
}).listen(PORT,()=>console.log('up'));
globalThis.__accounts=[];
