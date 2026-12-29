// End-to-end proof for RevUp account deletion, against a real Postgres
// database with the real schema, driving the real worker bundle over HTTP.
import worker from '../dist-test/index.mjs';
import pg from 'pg';

const BASE = 'https://revup.nahalabs.co.za';
const DBURL = process.env.DATABASE_URL;
const env = {
  DATABASE_URL: DBURL,
  OPENROUTER_FREE_ONLY: 'true',
  OPENROUTER_DATA_USE_APPROVED: 'false',
  PF_MERCHANT_ID: '', PF_MERCHANT_KEY: '', PF_PASSPHRASE: '',
  GROQ_API_KEY: '', ZERNIO_API_KEY: '', ZERNIO_WEBHOOK_SECRET: '',
  VAULT_MASTER_KEY: 'local-vault-key-0123456789abcdef0123456789abcdef',
  TENANT_FIELD_KEY: 'local-tenant-key-0123456789abcdef0123456789abcdef',
  DJANGO_SECRET_KEY: 'local-test-key-1234567890',
};
const ctx = { waitUntil() {} };
const results = [];
function log(ok, label, extra = '') {
  results.push({ ok, label, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
}
async function call(path, { method = 'GET', form, cookie, origin = BASE, ip = '41.13.1.9', headers = {} } = {}) {
  const h = { ...headers };
  if (form) h['content-type'] = 'application/x-www-form-urlencoded';
  if (cookie) h.cookie = cookie;
  if (origin) h.origin = origin;
  h['cf-connecting-ip'] = ip;
  const res = await worker.fetch(new Request(BASE + path, { method, headers: h, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' }), env, ctx);
  const text = await res.text();
  return { status: res.status, location: res.headers.get('location'), setCookie: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')], text };
}
const cookieOf = (r) => (r.setCookie || []).map((c) => (c || '').split(';')[0]).filter((c) => c.startsWith('cf_session=')).join('; ');
async function sql(q, p) { const c = new pg.Client({ connectionString: DBURL }); await c.connect(); try { return await c.query(q, p); } finally { await c.end(); } }
const countOf = async (t, col, id) => Number((await sql(`SELECT count(*)::int AS n FROM ${t} WHERE ${col}=$1`, [id])).rows[0].n);

const STAMP = Date.now();
const A = { email: `delete-proof-${STAMP}@nahalabs.co.za`, password: 'ProofPass12345', name: 'Delete Proof', business: 'Delete Proof Workshop' };
const B = { email: `keep-proof-${STAMP}@nahalabs.co.za`, password: 'KeepPass12345', name: 'Keep Proof', business: 'Keep Proof Bakery' };

// 1. the signup page works
let r = await call('/signup');
log(r.status === 200 && r.text.includes('Create your RevUp account'), 'signup page loads');

// 2. account A signs up (the throwaway account)
r = await call('/signup', { method: 'POST', form: { ...A, industry: 'auto-workshop' } });
const cookieA = cookieOf(r);
log(r.status === 303 && r.location === '/onboarding' && cookieA.length > 10, 'account A signed up', `status ${r.status} -> ${r.location}`);
if (r.status !== 303) { const m = r.text.match(/Signup failed[^<]{0,300}/); console.log('SIGNUP ERROR:', m ? m[0] : r.text.slice(-800)); }
const userA = (await sql('SELECT id,email,password FROM accounts_user WHERE lower(email)=lower($1)', [A.email])).rows[0];
log(!!userA, 'account A row exists', userA ? userA.id : '');
const orgA = (await sql('SELECT o.id,o.name FROM organizations_organization o JOIN members_org_membership m ON m.organization_id=o.id WHERE m.user_id=$1', [userA.id])).rows[0];
const wsA = (await sql('SELECT id,name FROM workspaces_workspace WHERE organization_id=$1', [orgA.id])).rows[0];
log(!!orgA && !!wsA, 'account A has a business and workspace', `${orgA?.name} / ${wsA?.id}`);

// 3. account B signs up too, and stays: the deletion must not touch it
r = await call('/signup', { method: 'POST', form: { ...B, industry: 'restaurant' }, ip: '41.13.1.10' });
const cookieB = cookieOf(r);
const userB = (await sql('SELECT id,email FROM accounts_user WHERE lower(email)=lower($1)', [B.email])).rows[0];
const orgB = (await sql('SELECT o.id FROM organizations_organization o JOIN members_org_membership m ON m.organization_id=o.id WHERE m.user_id=$1', [userB.id])).rows[0];
const wsB = (await sql('SELECT id FROM workspaces_workspace WHERE organization_id=$1', [orgB.id])).rows[0];
log(r.status === 303 && !!userB && !!wsB, 'account B signed up (kept as the control)', `${userB?.id} / ${wsB?.id}`);

// 4. account A adds data through the app: business details
r = await call('/onboarding', { method: 'POST', cookie: cookieA, form: { business_name: A.business, industry: 'auto-workshop', website_url: 'https://delete-proof.example', google_review_url: 'https://g.page/r/proof', timezone: 'Africa/Johannesburg', goal_reviews: 'on' } });
if (r.status !== 303) { const m = r.text.match(/class="bad"[^>]*>([^<]{0,200})/); console.log('ONBOARDING ERROR:', m ? m[1] : r.text.slice(0,300)); }
log(r.status === 303, 'account A saved business details through the app', `status ${r.status}`);
// and through the app: a menu item
r = await call('/menu/items', { method: 'POST', cookie: cookieA, form: { name: 'Oil change', price: '650', category: 'Service' } });
// customer traffic that the WhatsApp receptionist writes
await sql(`INSERT INTO receptionist_contact(id,wa_id,name,tags,needs_human,created_at,updated_at,workspace_id,zernio_conversation_id,issue_note,opted_out,review_status,dietary_notes,is_vip,notes,total_spend,visit_count) VALUES(gen_random_uuid(),'27821112222','Thabo Customer','{}',false,now(),now(),$1,'conv-proof','',false,'','',false,'',0,1)`, [wsA.id]);
const contactA = (await sql('SELECT id FROM receptionist_contact WHERE workspace_id=$1', [wsA.id])).rows[0];
await sql(`INSERT INTO receptionist_message(id,direction,sender_type,body,zernio_message_id,is_draft,created_at,contact_id,workspace_id,media_urls) VALUES(gen_random_uuid(),'inbound','customer','Hi, can you quote a brake job?','msg-proof-1',false,now(),$1,$2,'{}')`, [contactA.id, wsA.id]);
await sql(`INSERT INTO receptionist_booking(id,service,preferred_time,status,notes,created_at,contact_id,workspace_id,duration_minutes,google_event_id) VALUES(gen_random_uuid(),'Brake job','Friday morning','requested','',now(),$1,$2,60,'')`, [contactA.id, wsA.id]);
const before = {
  contacts: await countOf('receptionist_contact', 'workspace_id', wsA.id),
  messages: await countOf('receptionist_message', 'workspace_id', wsA.id),
  bookings: await countOf('receptionist_booking', 'workspace_id', wsA.id),
  profiles: await countOf('receptionist_businessprofile', 'workspace_id', wsA.id),
  menu: await countOf('menus_item', 'workspace_id', wsA.id),
  sessions: await countOf('cf_sessions', 'user_id', userA.id),
};
log(before.contacts > 0 && before.messages > 0 && before.sessions > 0, 'account A holds real data', JSON.stringify(before));

// 5. Settings offers the delete path
r = await call('/settings', { cookie: cookieA });
log(r.status === 200 && r.text.includes('Delete account and data') && r.text.includes('/settings/delete'), 'Settings shows the delete path');

// 6. the delete page says what goes
r = await call('/settings/delete', { cookie: cookieA });
const pageOk = r.status === 200 && r.text.includes('What gets deleted') && r.text.includes('Type DELETE') && r.text.includes(A.business) && r.text.includes(A.email);
log(pageOk, 'delete page lists what will be deleted', `status ${r.status}`);

// 7. a stray click cannot do it: no confirmation
r = await call('/settings/delete', { method: 'POST', cookie: cookieA, form: { password: A.password } });
log(r.status === 400 && (await countOf('accounts_user', 'id', userA.id)) === 1, 'no typed confirmation: refused, account still there', `status ${r.status}`);

// 8. wrong word
r = await call('/settings/delete', { method: 'POST', cookie: cookieA, form: { confirm: 'delete', password: A.password } });
log(r.status === 400 && (await countOf('accounts_user', 'id', userA.id)) === 1, 'lowercase "delete": refused', `status ${r.status}`);

// 9. right word, wrong password
r = await call('/settings/delete', { method: 'POST', cookie: cookieA, form: { confirm: 'DELETE', password: 'not-my-password' } });
log(r.status === 400 && (await countOf('accounts_user', 'id', userA.id)) === 1, 'wrong password: refused', `status ${r.status}`);

// 10. a POST from another site is refused
r = await call('/settings/delete', { method: 'POST', cookie: cookieA, origin: 'https://evil.example', form: { confirm: 'DELETE', password: A.password } });
log(r.status === 403 && (await countOf('accounts_user', 'id', userA.id)) === 1, 'cross-site POST: refused', `status ${r.status}`);

// 11. the real thing
r = await call('/settings/delete', { method: 'POST', cookie: cookieA, form: { confirm: 'DELETE', password: A.password } });
log(r.status === 303 && r.location === '/account-deleted', 'DELETE + password: account deleted', `status ${r.status} -> ${r.location}`);

// 12. the row and the data are gone
const after = {
  user: await countOf('accounts_user', 'id', userA.id),
  org: await countOf('organizations_organization', 'id', orgA.id),
  workspace: await countOf('workspaces_workspace', 'id', wsA.id),
  memberships: await countOf('members_org_membership', 'organization_id', orgA.id),
  contacts: await countOf('receptionist_contact', 'workspace_id', wsA.id),
  messages: await countOf('receptionist_message', 'workspace_id', wsA.id),
  bookings: await countOf('receptionist_booking', 'workspace_id', wsA.id),
  profiles: await countOf('receptionist_businessprofile', 'workspace_id', wsA.id),
  menu: await countOf('menus_item', 'workspace_id', wsA.id),
  sessions: await countOf('cf_sessions', 'user_id', userA.id),
};
log(Object.values(after).every((v) => v === 0), 'every row of account A is gone', JSON.stringify(after));
// and a full-database sweep: nothing anywhere still points at those ids
const sweep = await sql(`
  SELECT c.table_name, c.column_name, 0 AS n FROM information_schema.columns c
  WHERE c.table_schema='public' AND c.column_name IN ('workspace_id','organization_id','user_id')`);
let leftovers = [];
for (const row of sweep.rows) {
  const ids = row.column_name === 'workspace_id' ? [wsA.id] : row.column_name === 'organization_id' ? [orgA.id] : [userA.id];
  try {
    const n = Number((await sql(`SELECT count(*)::int AS n FROM ${row.table_name} WHERE ${row.column_name} = ANY($1)`, [ids])).rows[0].n);
    if (n > 0) leftovers.push(`${row.table_name}.${row.column_name}=${n}`);
  } catch { /* table without that column shape */ }
}
log(leftovers.length === 0, `no table anywhere still holds account A (${sweep.rows.length} columns checked)`, leftovers.join(', '));

// 13. the login no longer works
r = await call('/login', { method: 'POST', form: { email: A.email, password: A.password }, ip: '41.13.1.11' });
log(r.status === 401, 'the old login is refused', `status ${r.status}`);
r = await call('/settings', { cookie: cookieA });
log(r.status === 303 && r.location === '/login', 'the old session is dead', `status ${r.status} -> ${r.location}`);

// 14. the confirmation page
r = await call('/account-deleted');
log(r.status === 200 && r.text.includes('Your account is deleted'), 'confirmation page');

// 15. the other business is untouched
const keep = {
  user: await countOf('accounts_user', 'id', userB.id),
  org: await countOf('organizations_organization', 'id', orgB.id),
  workspace: await countOf('workspaces_workspace', 'id', wsB.id),
  sessions: await countOf('cf_sessions', 'user_id', userB.id),
};
r = await call('/settings', { cookie: cookieB });
log(Object.values(keep).every((v) => v === 1) && r.status === 200, 'account B is untouched and still signed in', JSON.stringify(keep));

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
