// Production entry exposes the Worker handler. The one-time
// /internal/prospect-links-migrate switch below is temporary: it creates the
// cf_prospect_link table (schema: migrations/014_prospect_links.sql) in whatever
// database DATABASE_URL already points at, and is removed in the follow-up commit.
import index from "./index";
import { pool, json, timingSafeEq } from "./index";

const MIGRATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS cf_prospect_link (id uuid PRIMARY KEY, workspace_id uuid NOT NULL, slug text NOT NULL, prospect_name text NOT NULL, target_url text NOT NULL, click_count integer NOT NULL DEFAULT 0, first_clicked_at timestamptz, last_clicked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cf_prospect_link_slug_key ON cf_prospect_link (lower(slug))`,
  `CREATE INDEX IF NOT EXISTS cf_prospect_link_workspace_created_idx ON cf_prospect_link (workspace_id, created_at DESC)`,
];

export default {
  ...index,
  async fetch(req: Request, env: any, ctx?: any): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/internal/prospect-links-migrate" && req.method === "POST") {
      const expected = String(env?.PROSPECT_LINK_MIGRATE_SECRET || "");
      if (!expected) return json({ ok: false, error: "switch not armed" }, 503);
      if (!timingSafeEq(req.headers.get("x-migrate-secret") || "", expected)) return json({ ok: false, error: "unauthorized" }, 401);
      const slug = (url.searchParams.get("slug") || "").replace(/[^a-z0-9]/gi, "").slice(0, 24);
      const db = pool(env);
      try {
        for (const statement of MIGRATE_STATEMENTS) await db.query(statement);
        const total = await db.query(`SELECT count(*)::int AS n FROM cf_prospect_link`);
        const row = slug
          ? ((await db.query(`SELECT slug, click_count, first_clicked_at, last_clicked_at, created_at FROM cf_prospect_link WHERE lower(slug)=lower($1) LIMIT 1`, [slug])).rows[0] || null)
          : null;
        await db.end().catch(() => {});
        return json({ ok: true, table: "cf_prospect_link", statements_run: MIGRATE_STATEMENTS.length, rows_in_table: total.rows[0]?.n ?? null, row });
      } catch (e: any) {
        await db.end().catch(() => {});
        return json({ ok: false, error: String(e?.message || e).slice(0, 300) }, 500);
      }
    }
    return index.fetch(req, env, ctx);
  },
};
