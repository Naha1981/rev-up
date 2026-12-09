// Social channels for RevUp customers: connect through the customer's own messaging
// account key, keep the connected accounts, and publish an approved post.
// Customer-facing text never names the partner service.
import { decryptTenantKey, type TenantCryptoEnv } from "./tenant-crypto";

const ZBASE = "https://zernio.com/api/v1";

export interface Channel { slug: string; label: string; needsMedia: boolean }
// Provider slug, customer label, and whether a post must carry an image or video.
export const CHANNELS: Channel[] = [
  { slug: "facebook", label: "Facebook", needsMedia: false },
  { slug: "instagram", label: "Instagram", needsMedia: true },
  { slug: "tiktok", label: "TikTok", needsMedia: true },
  { slug: "linkedin", label: "LinkedIn", needsMedia: false },
  { slug: "youtube", label: "YouTube", needsMedia: true },
];
const BY_SLUG = new Map(CHANNELS.map((c) => [c.slug, c]));
export const channelLabel = (platform: string) => {
  const slug = platform.replace(/^linkedin_.*/, "linkedin");
  return BY_SLUG.get(slug)?.label || platform;
};
// Our stored platform value -> provider slug.
export const slugForPlatform = (platform: string) => (platform.startsWith("linkedin") ? "linkedin" : platform);

export class ZError extends Error { status: number; body: any; constructor(status: number, body: any) { super("provider " + status); this.status = status; this.body = body; } }

async function zcall(apiKey: string, method: string, path: string, body?: any, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  const resp = await fetch(ZBASE + path, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  let data: any = {};
  try { data = await resp.json(); } catch { /* empty body */ }
  if (!resp.ok) throw new ZError(resp.status, data);
  return { status: resp.status, data };
}

export async function channelConnectUrl(apiKey: string, profileId: string, slug: string, redirectUrl: string): Promise<string> {
  if (!BY_SLUG.has(slug)) throw new ZError(400, {});
  const { data } = await zcall(apiKey, "GET", `/connect/${slug}?profileId=${encodeURIComponent(profileId)}&redirect_url=${encodeURIComponent(redirectUrl)}`);
  const url = data.authUrl || data.data?.authUrl;
  if (!url) throw new ZError(502, {});
  return String(url);
}

const mapPlatform = (a: any): string | null => {
  const p = String(a.platform || "");
  if (!BY_SLUG.has(p)) return null;
  if (p === "linkedin") return a.metadata?.organizationInfo ? "linkedin_company" : "linkedin_personal";
  return p;
};

// Server-side confirm: what the customer sees is what the provider actually holds.
export async function syncChannels(db: any, apiKey: string, workspaceId: string, profileId: string): Promise<number> {
  const { data } = await zcall(apiKey, "GET", `/accounts?profileId=${encodeURIComponent(profileId)}`);
  const list: any[] = data.accounts || [];
  const kept: string[] = [];
  let n = 0;
  for (const a of list) {
    const platform = mapPlatform(a);
    const accountId = String(a._id || a.id || "");
    if (!platform || !accountId || a.isActive === false) continue;
    const native = String(a.platformUserId || accountId).slice(0, 255);
    await db.query(
      `INSERT INTO social_accounts_social_account
        (id, platform, account_platform_id, account_name, account_handle, avatar_url, follower_count, oauth_access_token, oauth_refresh_token,
         instance_url, connection_status, last_error, connected_at, created_at, updated_at, workspace_id, analytics_needs_reconnect,
         webhook_target_id, webhook_error, webhook_error_detail, webhook_needs_reconnect, webhook_retry_count, missing_scopes,
         inbox_initial_backfill_cursor, inbox_deep_sweep_cursor, analytics_credentials_version, analytics_error_reason, analytics_status,
         oauth_facebook_user_access_token, instagram_dm_poll_state, youtube_data_generation, youtube_verification_started_at,
         provider, provider_account_id, provider_profile_id)
       VALUES ($1,$2,$3,$4,$5,$6,0,'','','','connected','',now(),now(),now(),$7,false,'','','',false,0,'[]'::jsonb,'','',0,'','unknown','','{}'::jsonb,0,now(),'zernio',$8,$9)
       ON CONFLICT (workspace_id, platform, account_platform_id) DO UPDATE SET
         account_name=EXCLUDED.account_name, account_handle=EXCLUDED.account_handle, avatar_url=EXCLUDED.avatar_url,
         connection_status='connected', last_error='', provider='zernio', provider_account_id=EXCLUDED.provider_account_id,
         provider_profile_id=EXCLUDED.provider_profile_id, updated_at=now()`,
      [crypto.randomUUID(), platform, native, String(a.displayName || a.username || "Connected account").slice(0, 255),
       String(a.username || "").slice(0, 255), String(a.profilePicture || "").slice(0, 2000), workspaceId, accountId.slice(0, 64), profileId.slice(0, 64)]);
    kept.push(accountId.slice(0, 64));
    n++;
  }
  // An account the customer removed on the provider side must stop being a publish target.
  await db.query(
    `UPDATE social_accounts_social_account SET connection_status='disconnected', updated_at=now()
     WHERE workspace_id=$1 AND provider='zernio' AND provider_profile_id=$2 AND connection_status='connected' AND NOT (provider_account_id = ANY($3::text[]))`,
    [workspaceId, profileId.slice(0, 64), kept]);
  return n;
}

// ---- public media links so the provider can fetch an attached image (unguessable, signed) ----
async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const mediaSecret = (env: TenantCryptoEnv) => (env.TENANT_FIELD_KEY || env.DJANGO_SECRET_KEY || "") + ":public-media";
export async function signMedia(env: TenantCryptoEnv, mediaId: string, workspaceId: string): Promise<string> {
  const secret = mediaSecret(env);
  if (secret === ":public-media") throw new Error("media signing key missing");
  return (await hmacHex(secret, `${mediaId}.${workspaceId}`)).slice(0, 48);
}
export async function verifyMedia(env: TenantCryptoEnv, mediaId: string, workspaceId: string, sig: string): Promise<boolean> {
  try { const ok = await signMedia(env, mediaId, workspaceId); return sig.length === ok.length && sig === ok; } catch { return false; }
}

// ---- publish ----
const CAUSE: Record<number, string> = {
  401: "The messaging key stopped working. Open Channels and paste a fresh key.",
  402: "The messaging plan is full. Check the plan on your messaging account.",
  403: "The channel refused the post. Reconnect the channel from the Channels page.",
  429: "Too many posts too quickly. Try again in a few minutes.",
};
export const humanFailure = (e: any): string => {
  if (e instanceof ZError) {
    const raw = String(e.body?.error || e.body?.message || "").replace(/\s+/g, " ").slice(0, 200);
    return CAUSE[e.status] || (raw ? `The channel said: ${raw}` : `The channel could not publish (code ${e.status}).`);
  }
  return "The post could not be sent. Try again in a minute.";
};

export interface PublishResult { status: "published" | "failed" | "publishing" | "skipped"; message: string }

/** Publish one approved (or failed) platform post. Claims the row atomically, so two clicks send once. */
export async function publishPlatformPost(db: any, env: TenantCryptoEnv, workspaceId: string, ppId: string, base: string): Promise<PublishResult> {
  const claim = await db.query(
    `UPDATE composer_platform_post pp SET status='publishing', publish_error='', retry_count=pp.retry_count+(CASE WHEN pp.status='failed' THEN 1 ELSE 0 END), updated_at=now()
     FROM composer_post p, social_accounts_social_account sa
     WHERE pp.id=$1 AND p.id=pp.post_id AND p.workspace_id=$2 AND sa.id=pp.social_account_id AND pp.status IN ('approved','failed')
     RETURNING pp.id, pp.retry_count, pp.platform_specific_caption, p.caption, p.media_id, sa.platform, sa.provider_account_id`, [ppId, workspaceId]);
  const row = claim.rows[0];
  if (!row) return { status: "skipped", message: "Nothing to publish." };
  const fail = async (msg: string, hard = true): Promise<PublishResult> => {
    await db.query(`UPDATE composer_platform_post SET status=$2, publish_error=$3, updated_at=now() WHERE id=$1`, [ppId, hard ? "failed" : "publishing", msg]);
    return { status: hard ? "failed" : "publishing", message: msg };
  };
  const slug = slugForPlatform(row.platform);
  const channel = BY_SLUG.get(slug);
  const content = String(row.platform_specific_caption || row.caption || "").trim();
  if (!channel || !row.provider_account_id) return fail("This channel is not connected any more. Reconnect it on the Channels page.");
  if (channel.needsMedia && !row.media_id) return fail(`${channel.label} needs an image or video. Add one to the post and send it again.`);
  if (!content && !row.media_id) return fail("The post has no text or image.");
  const conn = (await db.query(`SELECT api_key, status FROM receptionist_tenantmessagingconnection WHERE workspace_id=$1 LIMIT 1`, [workspaceId])).rows[0];
  if (!conn || conn.status === "needs_attention") return fail(CAUSE[401]);
  let apiKey: string;
  try { apiKey = await decryptTenantKey(conn.api_key, env); } catch { return fail(CAUSE[401]); }
  const payload: any = { content, platforms: [{ platform: slug, accountId: row.provider_account_id }], publishNow: true };
  if (row.media_id) {
    const m = (await db.query(`SELECT mime FROM cf_media WHERE id=$1 AND workspace_id=$2`, [row.media_id, workspaceId])).rows[0];
    if (!m || !/^(image|video)\//.test(m.mime)) return fail("The attached file could not be found. Attach it again.");
    const sig = await signMedia(env, row.media_id, workspaceId);
    payload.mediaItems = [{ type: m.mime.startsWith("video/") ? "video" : "image", url: `${base}/pub-media/${row.media_id}?w=${workspaceId}&s=${sig}` }];
  }
  try {
    const { data } = await zcall(apiKey, "POST", "/posts", payload, { "Idempotency-Key": `revup-${ppId}-${row.retry_count}` });
    const post = data.post || data;
    const entry = (post.platforms || [])[0] || {};
    const state = String(entry.status || post.status || "");
    if (state === "published") {
      await db.query(
        `UPDATE composer_platform_post SET status='published', published_at=now(), platform_post_id=$2, provider_post_id=$3, publish_error='', last_provider_status='published', updated_at=now() WHERE id=$1`,
        [ppId, String(entry.platformPostId || entry.platformPostUrl || "").slice(0, 255), String(post._id || "").slice(0, 64)]);
      return { status: "published", message: entry.platformPostUrl ? `Published: ${entry.platformPostUrl}` : "Published." };
    }
    if (state === "failed" || state === "partial") {
      const why = String(entry.error || entry.errorMessage || post.error || "").replace(/\s+/g, " ").slice(0, 200);
      await db.query(`UPDATE composer_platform_post SET provider_post_id=$2, last_provider_status=$3 WHERE id=$1`, [ppId, String(post._id || "").slice(0, 64), state]);
      return fail(why ? `The channel said: ${why}` : "The channel did not accept the post.");
    }
    // Accepted but not confirmed yet. It stays "publishing" until a status check confirms it.
    await db.query(`UPDATE composer_platform_post SET provider_post_id=$2, last_provider_status=$3 WHERE id=$1`, [ppId, String(post._id || "").slice(0, 64), state.slice(0, 30)]);
    return { status: "publishing", message: "Sent. Waiting for the channel to confirm." };
  } catch (e) {
    const code = e instanceof ZError ? e.status : 0;
    if (code === 401 || code === 403) await db.query(`UPDATE receptionist_tenantmessagingconnection SET status='needs_attention', last_error=$2, updated_at=now() WHERE workspace_id=$1`, [workspaceId, CAUSE[401]]);
    // A timeout or 5xx may still have published. Leave it "publishing" so a status check decides.
    if (!code || code >= 500) return fail("No answer from the channel. Press Check status in a minute before sending again.", false);
    return fail(humanFailure(e));
  }
}

/** Ask the provider what happened to a post that is still "publishing". */
export async function checkPublishStatus(db: any, env: TenantCryptoEnv, workspaceId: string, ppId: string): Promise<PublishResult> {
  const row = (await db.query(
    `SELECT pp.status, pp.provider_post_id FROM composer_platform_post pp JOIN composer_post p ON p.id=pp.post_id WHERE pp.id=$1 AND p.workspace_id=$2`, [ppId, workspaceId])).rows[0];
  if (!row || row.status !== "publishing") return { status: "skipped", message: "Nothing to check." };
  if (!row.provider_post_id) {
    await db.query(`UPDATE composer_platform_post SET status='failed', publish_error='The post was not sent. Send it again.', updated_at=now() WHERE id=$1`, [ppId]);
    return { status: "failed", message: "The post was not sent. Send it again." };
  }
  const conn = (await db.query(`SELECT api_key FROM receptionist_tenantmessagingconnection WHERE workspace_id=$1 LIMIT 1`, [workspaceId])).rows[0];
  if (!conn) return { status: "publishing", message: CAUSE[401] };
  try {
    const apiKey = await decryptTenantKey(conn.api_key, env);
    const { data } = await zcall(apiKey, "GET", `/posts/${encodeURIComponent(row.provider_post_id)}`);
    const post = data.post || data;
    const entry = (post.platforms || [])[0] || {};
    const state = String(entry.status || post.status || "");
    if (state === "published") {
      await db.query(`UPDATE composer_platform_post SET status='published', published_at=now(), platform_post_id=$2, publish_error='', last_provider_status='published', updated_at=now() WHERE id=$1`, [ppId, String(entry.platformPostId || entry.platformPostUrl || "").slice(0, 255)]);
      return { status: "published", message: "Published." };
    }
    if (state === "failed") {
      const why = String(entry.error || entry.errorMessage || "").replace(/\s+/g, " ").slice(0, 200);
      const msg = why ? `The channel said: ${why}` : "The channel did not accept the post.";
      await db.query(`UPDATE composer_platform_post SET status='failed', publish_error=$2, last_provider_status='failed', updated_at=now() WHERE id=$1`, [ppId, msg]);
      return { status: "failed", message: msg };
    }
    return { status: "publishing", message: "Still waiting for the channel to confirm." };
  } catch (e) { return { status: "publishing", message: humanFailure(e) }; }
}
