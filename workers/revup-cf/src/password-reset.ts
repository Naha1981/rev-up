// Password recovery for RevUp accounts, served by the Worker itself.
//
// No second token store and no schema change: a link carries the user id and
// the issue time, signed with an HMAC keyed by the account's current password
// hash. That gives three properties for free: the link expires, it dies the
// moment the password changes (so it cannot be replayed), and it cannot be
// forged without the secret. Passwords are stored exactly as signup stores
// them (bcrypt_sha256 via pgcrypto), so the Django back office keeps working.

export const RESET_TTL_MS = 60 * 60 * 1000; // one hour
export const RESET_PATH = "/reset-password/";
export const DEFAULT_MAIL_FROM = "RevUp <ai-solutions@nahalabs.co.za>";
const RESEND_API_URL = "https://api.resend.com/emails";

export interface ResetEnv {
  RESET_TOKEN_SECRET?: string;
  DJANGO_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  APP_ORIGIN?: string;
}

// Prefer the dedicated secret; fall back to the app secret already on the
// Worker so a deploy cannot silently leave recovery unsigned. Absent both,
// recovery fails closed instead of issuing forgeable links.
export function resetSecret(env: ResetEnv): string | null {
  const s = (env.RESET_TOKEN_SECRET || env.DJANGO_SECRET_KEY || "").trim();
  return s.length >= 32 ? s : null;
}

export function appOrigin(env: ResetEnv, req: Request): string {
  const fixed = (env.APP_ORIGIN || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(fixed)) return fixed;
  return new URL(req.url).origin;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return b64url(new Uint8Array(sig));
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function makeResetToken(secret: string, userId: string, passwordHash: string, now = Date.now()): Promise<string> {
  const issued = String(Math.floor(now));
  const sig = await hmac(secret, `v1.${userId}.${issued}.${passwordHash}`);
  return `v1.${userId}.${issued}.${sig}`;
}

export interface ResetTokenParts { userId: string; issuedAt: number; }

// Shape check only; the signature check needs the stored password hash.
export function parseResetToken(token: string): ResetTokenParts | null {
  const parts = String(token || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  if (!UUID.test(parts[1])) return null;
  if (!/^[0-9]{10,16}$/.test(parts[2])) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(parts[3])) return null;
  return { userId: parts[1], issuedAt: Number(parts[2]) };
}

export async function verifyResetToken(
  secret: string, token: string, passwordHash: string, now = Date.now(),
): Promise<ResetTokenParts | null> {
  const parts = parseResetToken(token);
  if (!parts) return null;
  if (parts.issuedAt > now + 60_000) return null; // clock skew guard
  if (now - parts.issuedAt > RESET_TTL_MS) return null;
  const expected = await hmac(secret, `v1.${parts.userId}.${parts.issuedAt}.${passwordHash}`);
  const given = String(token).split(".")[3];
  return sameString(expected, given) ? parts : null;
}

export function resetMail(link: string): { subject: string; text: string; html: string } {
  const subject = "Reset your RevUp password";
  const text = [
    "Someone asked to reset the password for your RevUp account.",
    "",
    "Set a new password here (the link works once and expires in 1 hour):",
    link,
    "",
    "If you did not ask for this, ignore this email. Your password has not changed.",
    "",
    "RevUp by NahaLabs",
  ].join("\n");
  const html = `<div style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1C1917;line-height:1.6;max-width:520px">
<p>Someone asked to reset the password for your RevUp account.</p>
<p><a href="${link.replace(/"/g, "&quot;")}" style="display:inline-block;background:#F97316;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:500">Set a new password</a></p>
<p style="color:#57534E;font-size:14px">The link works once and expires in 1 hour. If the button does not open, paste this address into your browser:<br><span style="word-break:break-all">${link.replace(/</g, "&lt;")}</span></p>
<p style="color:#57534E;font-size:14px">If you did not ask for this, ignore this email. Your password has not changed.</p>
<p style="color:#78716C;font-size:13px">RevUp by NahaLabs</p></div>`;
  return { subject, text, html };
}

export interface MailResult { ok: boolean; error?: string; }

// Resend over HTTPS: the same provider and sender the app already uses.
export async function sendResetEmail(env: ResetEnv, to: string, link: string, transport: typeof fetch = fetch): Promise<MailResult> {
  const key = (env.RESEND_API_KEY || "").trim();
  if (!key) return { ok: false, error: "mail_not_configured" };
  const mail = resetMail(link);
  try {
    const r = await transport(RESEND_API_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        // Resend's edge rejects the default fetch user agent.
        "user-agent": "RevUp/1.0 (+https://nahalabs.co.za)",
      },
      body: JSON.stringify({
        from: (env.MAIL_FROM || DEFAULT_MAIL_FROM).trim(),
        to: [to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
    });
    if (!r.ok) return { ok: false, error: `resend_${r.status}` };
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: "resend_unreachable" };
  }
}

// Password rule shared with signup so a reset cannot set something signup would refuse.
export function passwordProblem(pw: string): string | null {
  if (!pw || pw.length < 8) return "Use at least 8 characters.";
  if (pw.length > 128) return "Use 128 characters or fewer.";
  return null;
}
