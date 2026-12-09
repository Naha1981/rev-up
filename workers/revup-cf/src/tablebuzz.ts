// Shared-number guard: WhatsApp messages that belong to the TableBuzz queue must not reach the receptionist.
// Rollback: delete the TABLEBUZZ_OWNS_TOKEN secret (guard turns off) or revert the two-line hook in receptionist.ts.
const JOIN_RE = /^\s*join\s+[a-z0-9-]+/i;
export async function isTableBuzzMessage(env: any, body: string, convId: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  if (!env.TABLEBUZZ_OWNS_TOKEN) return false; // off by default
  if (JOIN_RE.test(body)) return true;
  if (!convId) return false;
  try {
    const base = env.TABLEBUZZ_URL || "https://tablebuzz.nahalabs.workers.dev";
    const r = await fetchFn(`${base}/api/wa/owns?conv=${encodeURIComponent(convId)}`, {
      headers: { authorization: `Bearer ${env.TABLEBUZZ_OWNS_TOKEN}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return false; // fail open: RevUp behaves exactly as before
    const j: any = await r.json();
    return j.owns === true;
  } catch { return false; }
}
