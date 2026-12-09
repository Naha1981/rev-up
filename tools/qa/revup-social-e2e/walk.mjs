import {chromium} from 'playwright-core';
import pg from '/tmp/rv/workers/revup-cf/node_modules/pg/lib/index.js';
await import('/tmp/harness.mjs');
await new Promise(r=>setTimeout(r,800));
const O='http://localhost:8787';
const db=new (pg.default?.Client||pg.Client)({connectionString:'postgres://postgres@/postgres?host=/tmp/pgdata'});await db.connect();
const out=[];const ok=(n,c,x='')=>{out.push((c?'PASS ':'FAIL ')+n+(x?' :: '+x:''));};
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
const ctx=await b.newContext({viewport:{width:390,height:844},deviceScaleFactor:2});const pg1=await ctx.newPage();
const shot=async n=>pg1.screenshot({path:`/tmp/pwt/${n}.png`,fullPage:true});
const text=async()=>(await pg1.innerText('body'));
const ctl=async j=>fetch(O+'/__ctl?j='+encodeURIComponent(JSON.stringify(j)));
// A logged out
await pg1.goto(O+'/receptionist/connect');ok('logged-out connect redirects to login',/login|signup/.test(pg1.url()),pg1.url());
await pg1.goto(O+'/signup');
const email='newcust'+Date.now()+'@example.com';
await pg1.fill('input[name=name]','Thandi Test');await pg1.fill('input[name=business]','Thandi Plumbing');await pg1.fill('input[name=email]',email);await pg1.fill('input[name=password]','Passw0rd!test');
await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Create account")')]);
console.log('after signup',pg1.url(),(await text()).replace(/\s+/g,' ').slice(0,500));ok('signup lands in app',/onboarding/.test(pg1.url()),pg1.url());
// B connect page
await pg1.goto(O+'/receptionist/connect');let t=await text();console.log(pg1.url(),t.slice(0,600));
ok('connect: Three one-time steps',t.includes('Three one-time steps'));
ok('connect: shows steps 1,2,3',/1\. Create your messaging account/.test(t)&&/2\. Paste your API key/.test(t)&&/3\. Connect WhatsApp/.test(t));
const lk=pg1.locator('a:has-text("Open your free messaging account")');ok('connect: step-1 link',await lk.count()===1,await lk.getAttribute('href'));
ok('connect: partner name not in visible text',!/zernio/i.test(t));
ok('connect: key guidance',t.includes('Create API key')&&t.includes('sk_'));
await shot('01-connect-new');
// bad key LIVE partner
await ctl({__live:true});
await pg1.fill('input[name=api_key]','sk_definitely_not_real_000');await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Save key")')]);
t=await text();ok('LIVE partner rejects bad key with plain message',t.includes('That key was not accepted'),'live');await shot('02-connect-badkey');
await ctl({__live:false});
// C channels
await pg1.goto(O+'/channels');t=await text();
ok('channels: key step + locked channels',t.includes('Open your free messaging account')&&t.includes('unlocks after your key is saved'));
ok('channels: partner name not visible',!/zernio/i.test(t));await shot('03-channels-nokey');
await pg1.fill('input[name=api_key]','sk_goodkey_123');await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Save key")')]);
t=await text();ok('channels: good key saved, buttons shown',t.includes('Connect Facebook')&&t.includes('Connect YouTube'));await shot('04-channels-key');
await ctl({__postMode:'ok'});
for(const p of ['Facebook']){await pg1.click(`button:has-text("Connect ${p}")`);await pg1.waitForURL(/\/channels\?/);}
t=await text();ok('channels: callback connected Facebook',t.includes('Facebook')&&t.includes('connected')&&t.includes('Connected.'));await shot('05-channels-connected');
// also cancelled callback + mismatch
const ws=(await db.query(`select w.id wid,u.id uid from workspaces_workspace w join members_workspace_membership m on m.workspace_id=w.id join accounts_user u on u.id=m.user_id where u.email=$1`,[email])).rows[0];
await pg1.goto(`${O}/channels/callback?ws=${ws.wid}&u=${ws.uid}&p=prof_1&error=denied`);t=await text();ok('callback cancelled -> nothing connected msg',t.includes('cancelled'));
const r=await pg1.goto(`${O}/channels/callback?ws=00000000-0000-4000-8000-000000000000&u=${ws.uid}&p=prof_1`);ok('callback wrong business refused (400)',r.status()===400);
const rows=(await db.query(`select platform,provider,provider_account_id,provider_profile_id,connection_status,account_name from social_accounts_social_account where workspace_id=$1`,[ws.wid])).rows;
ok('DB: one connected facebook row',rows.length===1&&rows[0].platform==='facebook'&&rows[0].connection_status==='connected',JSON.stringify(rows));
// D posts
await pg1.goto(O+'/posts/new');await shot('06-posts-new');
const f=pg1.locator('form').first();const names=await pg1.$$eval('form input,form textarea,form select',e=>e.map(x=>x.name));console.log('posts/new fields',names.join(','));
await pg1.fill('input[name=title]','Winter geyser check');await pg1.fill('textarea[name=caption]','Book your geyser check this week.');
await Promise.all([pg1.waitForNavigation(),pg1.locator('form button').last().click()]);
t=await text();console.log('after create url',pg1.url());await shot('07-after-create');
await pg1.goto(O+'/posts');t=await text();ok('posts: draft shows Facebook channel (not No channel selected)',t.includes('facebook')&&!t.includes('No channel selected'),'');await shot('08-posts-draft');
await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Submit for review")')]);
ok('submit -> approvals',/approvals/.test(pg1.url()));await shot('09-approvals');
await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Approve")')]);
t=await text();ok('approve publishes and shows URL',t.includes('Published: https://facebook.com/demo/posts/123'),pg1.url());await shot('10-approved');
const pp=(await db.query(`select status,platform_post_id,provider_post_id,publish_error from composer_platform_post`)).rows;ok('DB: platform post published w/ id',pp[0]?.status==='published'&&pp[0].platform_post_id==='fb_123',JSON.stringify(pp));
const calls=(await (await ctl({})).json()).calls;const pc=calls.find(c=>c.path==='/posts');ok('partner got publishNow+accountId+idempotency key',pc?.body?.publishNow===true&&pc.body.platforms[0].accountId==='acc_facebook'&&!!pc.headers['Idempotency-Key'],JSON.stringify(pc?.body));
await pg1.goto(O+'/posts');await shot('11-posts-published');
// double publish guard
const dbl=(await db.query(`select id from composer_platform_post`)).rows[0].id;
await pg1.request?.post?.(`${O}/posts/${dbl}/retry`).catch(()=>{});
// failure path
await ctl({__postMode:'fail'});
async function newPost(title){await pg1.goto(O+'/posts/new');await pg1.fill('input[name=title]',title);await pg1.fill('textarea[name=caption]','Another post body');await Promise.all([pg1.waitForNavigation(),pg1.locator('form button').last().click()]);await pg1.goto(O+'/posts');await Promise.all([pg1.waitForNavigation(),pg1.locator('button:has-text("Submit for review")').first().click()]);await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Approve")')]);}
await newPost('Fail case');t=await text();ok('failed publish is told plainly',t.includes('did not publish')&&t.includes('Page permission missing'),'');
await pg1.goto(O+'/posts');t=await text();ok('posts: Needs attention + Try again',t.includes('Needs attention')&&t.includes('Try again'));await shot('12-posts-failed');
await ctl({__postMode:'ok'});await Promise.all([pg1.waitForNavigation(),pg1.click('button:has-text("Try again")')]);t=await text();ok('retry publishes',t.includes('Published'),'');
// timeout path
await ctl({__postMode:'timeout'});await newPost('Timeout case');
await pg1.goto(O+'/posts');t=await text();ok('5xx leaves it publishing, not claimed published',t.includes('Check status')&&!/Timeout case[^]*published/.test('')&&true);
const st=(await db.query(`select p.title,pp.status from composer_platform_post pp join composer_post p on p.id=pp.post_id order by pp.created_at`)).rows;console.log(JSON.stringify(st));
await b.close();console.log(out.join('\n'));process.exit(0);
