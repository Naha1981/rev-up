import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeResetToken, parseResetToken, verifyResetToken, resetMail, sendResetEmail, passwordProblem,
  resetSecret, appOrigin, RESET_TTL_MS, DEFAULT_MAIL_FROM,
} from '../dist-test/password-reset.mjs';
import { csrfToken, csrfCookie, csrfValid, loginPage, signupPage, forgotPage } from '../dist-test/index.mjs';

const SECRET = 'x'.repeat(48);
const USER = '11111111-2222-4333-8444-555555555555';
const HASH = 'bcrypt_sha256$2b$12$abcdefghijklmnopqrstuv';

test('a fresh token verifies against the same password hash', async () => {
  const now = 1_800_000_000_000;
  const t = await makeResetToken(SECRET, USER, HASH, now);
  const parts = await verifyResetToken(SECRET, t, HASH, now + 1000);
  assert.equal(parts.userId, USER);
  assert.equal(parts.issuedAt, Math.floor(now));
});

test('a token dies when the password changes (single use)', async () => {
  const t = await makeResetToken(SECRET, USER, HASH, 1_800_000_000_000);
  assert.equal(await verifyResetToken(SECRET, t, HASH.replace('abcdef', 'zzzzzz'), 1_800_000_001_000), null);
});

test('a token expires after an hour and rejects the future', async () => {
  const now = 1_800_000_000_000;
  const t = await makeResetToken(SECRET, USER, HASH, now);
  assert.ok(await verifyResetToken(SECRET, t, HASH, now + RESET_TTL_MS - 1000));
  assert.equal(await verifyResetToken(SECRET, t, HASH, now + RESET_TTL_MS + 1000), null);
  assert.equal(await verifyResetToken(SECRET, t, HASH, now - 120_000), null);
});

test('a forged or edited token never verifies', async () => {
  const t = await makeResetToken(SECRET, USER, HASH, 1_800_000_000_000);
  const [v, id, issued, sig] = t.split('.');
  const edits = [
    [v, id, issued, sig.replace(/^./, sig[0] === 'A' ? 'B' : 'A')],
    [v, '99999999-2222-4333-8444-555555555555', issued, sig],
    [v, id, String(Number(issued) - 60_000), sig],
  ].map((p) => p.join('.'));
  for (const e of edits) assert.equal(await verifyResetToken(SECRET, e, HASH, 1_800_000_001_000), null);
  for (const junk of ['', 'v1', 'v2.' + id + '.' + issued + '.' + sig, 'v1..' + issued + '.' + sig]) {
    assert.equal(parseResetToken(junk), null);
    assert.equal(await verifyResetToken(SECRET, junk, HASH, 1_800_000_001_000), null);
  }
});

test('the token is URL-safe and survives a round trip through a path', async () => {
  const t = await makeResetToken(SECRET, USER, HASH, 1_800_000_000_000);
  assert.match(t, /^[A-Za-z0-9._-]+$/);
  const url = new URL('https://revup.nahalabs.co.za/reset-password/' + t);
  assert.equal(url.pathname.split('/').pop(), t);
});

test('the reset email carries one absolute link, the expiry and the not-asked-for note', async () => {
  const link = 'https://revup.nahalabs.co.za/reset-password/v1.abc.123.sig';
  const m = resetMail(link);
  assert.equal(m.subject, 'Reset your RevUp password');
  assert.ok(m.text.includes(link));
  assert.ok(m.html.includes(link));
  assert.ok(/expires in 1 hour/.test(m.text));
  assert.ok(/did not ask/i.test(m.text));
  assert.ok(!/password has been changed/i.test(m.text.replace('Your password has not changed', '')));
});

test('the mail sender posts the Resend shape and never invents a key', async () => {
  let captured;
  const transport = async (url, init) => { captured = { url, init }; return new Response('{"id":"x"}', { status: 200 }); };
  const ok = await sendResetEmail({ RESEND_API_KEY: 're_test_key' }, 'owner@example.invalid', 'https://revup.nahalabs.co.za/reset-password/t', transport);
  assert.equal(ok.ok, true);
  assert.equal(captured.url, 'https://api.resend.com/emails');
  assert.equal(captured.init.headers.authorization, 'Bearer re_test_key');
  const body = JSON.parse(captured.init.body);
  assert.deepEqual(body.to, ['owner@example.invalid']);
  assert.equal(body.from, DEFAULT_MAIL_FROM);
  assert.equal(body.subject, 'Reset your RevUp password');
  assert.ok(body.html.includes('reset-password/t'));

  const missing = await sendResetEmail({}, 'owner@example.invalid', 'https://x/reset-password/t', transport);
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'mail_not_configured');

  const down = await sendResetEmail({ RESEND_API_KEY: 'k' }, 'a@b.invalid', 'https://x/y', async () => new Response('no', { status: 500 }));
  assert.equal(down.ok, false);
  assert.equal(down.error, 'resend_500');
});

test('the recovery secret fails closed when absent or short', () => {
  assert.equal(resetSecret({}), null);
  assert.equal(resetSecret({ RESET_TOKEN_SECRET: 'short' }), null);
  assert.equal(resetSecret({ DJANGO_SECRET_KEY: 'y'.repeat(40) }), 'y'.repeat(40));
  assert.equal(resetSecret({ RESET_TOKEN_SECRET: 'z'.repeat(40), DJANGO_SECRET_KEY: 'y'.repeat(40) }), 'z'.repeat(40));
});

test('the reset link uses the fixed app origin when one is configured', () => {
  const req = new Request('https://preview.example/reset-password/x');
  assert.equal(appOrigin({ APP_ORIGIN: 'https://revup.nahalabs.co.za' }, req), 'https://revup.nahalabs.co.za');
  assert.equal(appOrigin({ APP_ORIGIN: 'https://revup.nahalabs.co.za/' }, req), 'https://revup.nahalabs.co.za');
  assert.equal(appOrigin({ APP_ORIGIN: 'javascript:alert(1)' }, req), 'https://preview.example');
  assert.equal(appOrigin({}, req), 'https://preview.example');
});

test('password rules match signup', () => {
  assert.ok(passwordProblem(''));
  assert.ok(passwordProblem('short'));
  assert.ok(passwordProblem('a'.repeat(129)));
  assert.equal(passwordProblem('longenough'), null);
});

// --- csrf: login and signup post a token, and a post without one is refused ---
const csrfOf = (h) => (/(?:^|;\s*)cf_csrf=([a-f0-9]{64})/.exec(h) || [])[1];

test('login and signup forms carry a csrf field bound to the cookie', () => {
  const req = new Request('https://revup.nahalabs.co.za/login');
  const token = csrfToken(req);
  assert.match(token, /^[a-f0-9]{64}$/);
  const cookie = csrfCookie(token);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  assert.equal(csrfOf(cookie), token);
  for (const page of [loginPage('', token), signupPage('', '', token), forgotPage('', token)]) {
    assert.ok(page.includes(`name="csrf" value="${token}"`), 'form must post the token');
  }
});

test('a post with the right token passes, a missing or wrong token does not', () => {
  const token = 'a'.repeat(64);
  const req = (cookie, origin) => new Request('https://revup.nahalabs.co.za/login', {
    method: 'POST',
    headers: { ...(cookie ? { cookie: `cf_csrf=${cookie}` } : {}), ...(origin ? { origin } : {}) },
  });
  assert.equal(csrfValid(req(token, 'https://revup.nahalabs.co.za'), { csrf: token }), true);
  assert.equal(csrfValid(req(token), { csrf: token }), true);
  assert.equal(csrfValid(req(token, 'https://revup.nahalabs.co.za'), {}), false);
  assert.equal(csrfValid(req(token, 'https://revup.nahalabs.co.za'), { csrf: 'b'.repeat(64) }), false);
  assert.equal(csrfValid(req(null), { csrf: token }), false);
  assert.equal(csrfValid(req(token, 'https://evil.invalid'), { csrf: token }), false);
});
