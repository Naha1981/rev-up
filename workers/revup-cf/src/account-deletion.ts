// Account deletion for RevUp (POPIA right to erasure).
//
// The worker talks to the shared Postgres database directly, so a Django
// ``org.delete()`` cascade is not available here. Instead of a hand-written
// list of tables — which would silently rot the day a new model lands — this
// walks the schema at delete time:
//
//   1. every table that carries workspace_id / organization_id / user_id is a
//      root, and its rows for the doomed tenant are deleted;
//   2. every table that references a doomed row through a foreign key is a
//      child, and is deleted through the same predicate, level by level;
//   3. deepest level first, so an immediate (non-deferrable) constraint is
//      never violated on the way down;
//   4. after the deletes, the roots are counted again inside the same
//      transaction. Anything still there rolls the whole thing back.
//
// Every predicate is anchored to the tenant's own ids. There is no wildcard
// delete anywhere in here.

import type { Client } from "pg";

// Anything that can run a query: a pool for the read-only page, a single
// connection for the transactional delete.
type Queryable = { query: (sql: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export type TenantScope = {
  orgId: string;
  workspaceIds: string[];
  userIds: string[];
};

type RootColumn = "workspace_id" | "organization_id" | "user_id";

type Step = { table: string; predicate: string; params: string[]; depth: number };

const IDENT = /^[a-z_][a-z0-9_]*$/;

// A tenant's own ids, keyed by the column that carries them.
function rootParams(scope: TenantScope): Record<RootColumn, string[]> {
  return {
    workspace_id: scope.workspaceIds.filter(Boolean),
    organization_id: scope.orgId ? [scope.orgId] : [],
    user_id: scope.userIds.filter(Boolean),
  };
}

function placeholder(col: RootColumn): string {
  return col === "workspace_id" ? "$1" : col === "organization_id" ? "$2" : "$3";
}

// Tables carrying one of the three tenant columns, and which ones.
export async function tenantTables(client: Queryable): Promise<{ table: string; columns: RootColumn[] }[]> {
  const r = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema='public' AND column_name IN ('workspace_id','organization_id','user_id')
     ORDER BY table_name`,
  );
  const byTable = new Map<string, RootColumn[]>();
  for (const row of r.rows as { table_name: string; column_name: RootColumn }[]) {
    if (!IDENT.test(row.table_name)) continue;
    const list = byTable.get(row.table_name) || [];
    if (!list.includes(row.column_name)) list.push(row.column_name);
    byTable.set(row.table_name, list);
  }
  return [...byTable.entries()].map(([table, columns]) => ({ table, columns }));
}

type Edge = { child: string; childCol: string; parent: string; parentCol: string };

// Single-column foreign keys inside the public schema.
export async function foreignKeys(client: Queryable): Promise<Edge[]> {
  const r = await client.query(
    `SELECT con.conrelid::regclass::text AS child,
            (SELECT a.attname FROM pg_attribute a WHERE a.attrelid=con.conrelid AND a.attnum=con.conkey[1]) AS child_col,
            con.confrelid::regclass::text AS parent,
            (SELECT a.attname FROM pg_attribute a WHERE a.attrelid=con.confrelid AND a.attnum=con.confkey[1]) AS parent_col
     FROM pg_constraint con
     JOIN pg_class c ON c.oid=con.conrelid
     JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE con.contype='f' AND array_length(con.conkey,1)=1 AND n.nspname='public'`,
  );
  return (r.rows as { child: string; child_col: string; parent: string; parent_col: string }[])
    .map((x) => ({ child: x.child, childCol: x.child_col, parent: x.parent, parentCol: x.parent_col }))
    .filter((e) => IDENT.test(e.child) && IDENT.test(e.parent));
}

// How much the tenant still holds, for the "what will be deleted" page.
export async function tenantCounts(client: Queryable, workspaceIds: string[], orgId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const count = async (key: string, sql: string, arg: string) => {
    try {
      const r = await client.query(sql, [arg]);
      out[key] = Number(r.rows[0]?.n || 0);
    } catch {
      out[key] = 0; // a table this deployment does not have yet
    }
  };
  await count("contacts", `SELECT count(*)::int AS n FROM receptionist_contact WHERE workspace_id=$1`, workspaceIds[0]);
  await count("messages", `SELECT count(*)::int AS n FROM receptionist_message WHERE workspace_id=$1`, workspaceIds[0]);
  await count("bookings", `SELECT count(*)::int AS n FROM receptionist_booking WHERE workspace_id=$1`, workspaceIds[0]);
  await count("posts", `SELECT count(*)::int AS n FROM composer_post WHERE workspace_id=$1`, workspaceIds[0]);
  await count("pages", `SELECT count(*)::int AS n FROM cf_page WHERE workspace_id=$1`, workspaceIds[0]);
  await count("media", `SELECT count(*)::int AS n FROM media_library_media_asset WHERE workspace_id=$1`, workspaceIds[0]);
  await count("channels", `SELECT count(*)::int AS n FROM social_accounts_social_account WHERE workspace_id=$1`, workspaceIds[0]);
  await count("teammates", `SELECT count(*)::int AS n FROM members_org_membership WHERE organization_id=$1`, orgId);
  return out;
}

// Single-column primary keys, so every delete can be a plain id list.
export async function primaryKeys(client: Queryable): Promise<Map<string, string>> {
  const r = await client.query(
    `SELECT c.relname AS table_name, a.attname AS column
     FROM pg_index i
     JOIN pg_class c ON c.oid=i.indrelid
     JOIN pg_namespace n ON n.oid=c.relnamespace
     JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=i.indkey[0]
     WHERE i.indisprimary AND n.nspname='public' AND array_length(i.indkey,1)=1`,
  );
  const out = new Map<string, string>();
  for (const row of r.rows as { table_name: string; column: string }[]) {
    if (IDENT.test(row.table_name) && IDENT.test(row.column)) out.set(row.table_name, row.column);
  }
  return out;
}

// Column types, so an id array can be cast to what the column actually is
// (uuid, integer, text). Without this, "= ANY($1)" is ambiguous to Postgres.
export async function columnTypes(client: Queryable): Promise<Map<string, string>> {
  const r = await client.query(
    `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public'`,
  );
  const out = new Map<string, string>();
  for (const row of r.rows as { table_name: string; column_name: string; data_type: string }[]) {
    const t = row.data_type;
    const cast = t === "uuid" ? "uuid" : t === "integer" ? "integer" : t === "bigint" ? "bigint" : "text";
    out.set(`${row.table_name}.${row.column_name}`, cast);
  }
  return out;
}

// Every table that can hold a row of this tenant: the tenant columns first,
// then anything reachable through a foreign key from a doomed table.
export function reachableTables(
  tables: { table: string; columns: RootColumn[] }[],
  edges: Edge[],
  scope: TenantScope,
): string[] {
  const params = rootParams(scope);
  const reachable = new Set<string>();
  for (const { table, columns } of tables) if (columns.some((c) => params[c].length)) reachable.add(table);
  reachable.add("workspaces_workspace");
  reachable.add("organizations_organization");
  reachable.add("accounts_user");
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of edges) {
      if (e.parent === e.child || !reachable.has(e.parent) || reachable.has(e.child)) continue;
      reachable.add(e.child);
      changed = true;
    }
  }
  return [...reachable].sort();
}

// Delete the tenant, in one transaction, and prove inside that transaction
// that nothing of theirs is left before it is committed.
export async function deleteTenant(client: Client, scope: TenantScope): Promise<{ tables: number; rows: number }> {
  const params = rootParams(scope);
  if (!params.workspace_id.length || !params.organization_id.length || !params.user_id.length) {
    throw new Error("deletion scope is incomplete");
  }
  // One connection: these three reads must not overlap.
  const tables = await tenantTables(client);
  const edges = await foreignKeys(client);
  const pks = await primaryKeys(client);
  const types = await columnTypes(client);
  const castOf = (table: string, column: string) => types.get(`${table}.${column}`) || "text";
  const values = [params.workspace_id, params.organization_id, params.user_id];
  const ids = new Map<string, string[]>();
  const depth = new Map<string, number>();

  const add = (table: string, list: string[], d: number) => {
    if (!list.length) return false;
    const set = new Set(ids.get(table) || []);
    const before = set.size;
    for (const id of list) set.add(id);
    ids.set(table, [...set]);
    depth.set(table, Math.max(depth.get(table) ?? -1, d));
    return set.size !== before;
  };

  await client.query("BEGIN");
  try {
    // 1. Roots: every row carrying this tenant's ids in a tenant column.
    for (const { table, columns } of tables) {
      const usable = columns.filter((c) => params[c].length);
      const pk = pks.get(table);
      if (!usable.length || !pk) continue;
      const r = await client.query(
        `SELECT ${pk} AS id FROM ${table} WHERE ${usable
          .map((c, i) => `${c} = ANY($${i + 1}::${castOf(table, c)}[])`)
          .join(" OR ")}`,
        usable.map((c) => params[c]),
      );
      add(table, r.rows.map((x: any) => String(x.id)), 0);
    }
    add("workspaces_workspace", params.workspace_id, 0);
    add("organizations_organization", params.organization_id, 0);
    add("accounts_user", params.user_id, 0);

    // 2. Children of doomed rows, one foreign key at a time.
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of edges) {
        const parentIds = ids.get(e.parent);
        const pk = pks.get(e.child);
        if (!parentIds?.length || !pk || e.parent === e.child) continue;
        const r = await client.query(`SELECT ${pk} AS id FROM ${e.child} WHERE ${e.childCol} = ANY($1::${castOf(e.child, e.childCol)}[])`, [parentIds]);
        if (add(e.child, r.rows.map((x: any) => String(x.id)), (depth.get(e.parent) ?? 0) + 1)) changed = true;
      }
    }

    // 3. Deepest first, so an immediate constraint is never in the way.
    let rows = 0;
    const ordered = [...ids.keys()].sort((a, b) => (depth.get(b) ?? 0) - (depth.get(a) ?? 0) || a.localeCompare(b));
    for (const table of ordered) {
      const pk = pks.get(table);
      const list = ids.get(table) || [];
      if (!pk || !list.length) continue;
      const r = await client.query(`DELETE FROM ${table} WHERE ${pk} = ANY($1::${castOf(table, pk)}[])`, [list]);
      rows += r.rowCount || 0;
    }

    // 4. Nothing of the tenant may survive the transaction.
    const leftovers: string[] = [];
    for (const { table, columns } of tables) {
      for (const col of columns) {
        if (!params[col].length) continue;
        const r = await client.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE ${col} = ANY($1::${castOf(table, col)}[])`,
          [params[col]],
        );
        if (Number(r.rows[0]?.n || 0) > 0) leftovers.push(`${table}.${col}`);
      }
    }
    if (leftovers.length) throw new Error("rows left behind: " + leftovers.slice(0, 8).join(", "));

    await client.query("COMMIT");
    return { tables: ordered.length, rows };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}
