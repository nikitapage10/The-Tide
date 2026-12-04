import "server-only";
/**
 * Azure Database for PostgreSQL backend.
 *
 * A small stand-in for the parts of the supabase-js client that the app uses
 * (from/select/insert/update/delete with eq/order/limit/range, rpc, auth.getUser),
 * running on node-postgres. Row-level security still decides what each request
 * may see: every query runs in its own transaction with SET LOCAL ROLE and the
 * same request.jwt.claims setting that Supabase uses, so the policies, RPCs
 * and auth.uid()/auth.jwt() in supabase/migrations work unchanged.
 *
 * The database is reached with Microsoft Entra tokens from the App Service
 * managed identity; there is no database password anywhere.
 * Sign-in comes from App Service authentication (Easy Auth), which verifies the
 * Microsoft sign-in and passes the user to the app in x-ms-client-principal-* headers.
 */
import { DefaultAzureCredential, type AccessToken } from "@azure/identity";
import { headers } from "next/headers";
import pg from "pg";

type Row = Record<string, unknown>;
// Rows are untyped here, as with supabase-js without generated types; the store maps them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRows = any;
type DbError = { message: string; code?: string };
type Result<T> = { data: T; error: DbError | null };
type Role = "anon" | "authenticated" | "service";
export interface DbUser {
  id: string;
  email: string | null;
}

// ------------------------------------------------------------------ connection

// timestamptz/timestamp → ISO strings (as PostgREST returns them); int8/numeric → numbers; date stays "YYYY-MM-DD".
const iso = (v: string) => {
  // Postgres sends "2026-12-04 09:19:55.12+00"; JavaScript needs "T" and a "+00:00" offset.
  let t = v.replace(" ", "T");
  if (/[+-]\d\d$/.test(t)) t += ":00";
  else if (!/([zZ]|[+-]\d\d:?\d\d)$/.test(t)) t += "Z";
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? v : d.toISOString();
};
pg.types.setTypeParser(1184, iso);
pg.types.setTypeParser(1114, iso);
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

const SCOPE = "https://ossrdbms-aad.database.windows.net/.default";
let credential: DefaultAzureCredential | null = null;
let token: AccessToken | null = null;

async function entraToken(): Promise<string> {
  if (token && token.expiresOnTimestamp - Date.now() > 5 * 60_000) return token.token;
  credential ??= new DefaultAzureCredential({ managedIdentityClientId: process.env.AZURE_CLIENT_ID || undefined });
  token = await credential.getToken(SCOPE);
  if (!token) throw new Error("Could not get a Microsoft Entra token for the database.");
  return token.token;
}

let pool: pg.Pool | null = null;
function getPool(): pg.Pool {
  pool ??= new pg.Pool({
    host: process.env.TIDE_PG_HOST,
    port: Number(process.env.TIDE_PG_PORT || 5432),
    database: process.env.TIDE_PG_DATABASE || "postgres",
    user: process.env.TIDE_PG_USER,
    // TIDE_PG_TEST_PASSWORD / TIDE_PG_SSL=disable exist only for the CI database test (scripts/test-azure-pg.ts).
    password: process.env.TIDE_PG_TEST_PASSWORD || entraToken,
    ssl: process.env.TIDE_PG_SSL === "disable" ? false : { rejectUnauthorized: true },
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 20_000,
  });
  return pool;
}

export function isAzurePg(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TIDE_PG_HOST?.trim());
}

function toError(e: unknown): DbError {
  const err = e as { message?: string; code?: string };
  return { message: err?.message ?? "Database error", code: err?.code };
}

/** Column types per table, so json/jsonb values are sent as JSON and arrays as Postgres arrays. */
const columnTypes = new Map<string, Promise<Map<string, string>>>();
function typesFor(client: pg.PoolClient, table: string): Promise<Map<string, string>> {
  let p = columnTypes.get(table);
  if (!p) {
    p = client
      .query<{ column_name: string; data_type: string }>(
        "select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = $1",
        [table],
      )
      .then((r) => new Map(r.rows.map((c) => [c.column_name, c.data_type])));
    p.catch(() => columnTypes.delete(table));
    columnTypes.set(table, p);
  }
  return p;
}

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Invalid identifier: ${name}`);
  return `"${name}"`;
};

// ------------------------------------------------------------------ client

export class PgClient {
  constructor(
    private readonly role: Role,
    private readonly user: DbUser | null,
  ) {}

  private claims(): string {
    if (this.role === "service") return JSON.stringify({ role: "service_role" });
    if (this.role === "authenticated" && this.user) return JSON.stringify({ role: "authenticated", sub: this.user.id, email: this.user.email ?? undefined });
    return JSON.stringify({ role: "anon" });
  }

  /** Runs fn in a transaction as this request's role, with this request's claims. */
  async run<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await getPool().connect();
    try {
      // The service role runs as the connecting identity (the table owner), which RLS does not restrict.
      await client.query(this.role === "service" ? "begin" : `begin; set local role ${this.role === "authenticated" ? "authenticated" : "anon"}`);
      await client.query("select set_config('request.jwt.claims', $1, true), set_config('TimeZone', 'UTC', true)", [this.claims()]);
      const out = await fn(client);
      await client.query("commit");
      return out;
    } catch (e) {
      await client.query("rollback").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  from(table: string) {
    return new Query(this, table);
  }

  async rpc(name: string, args: Record<string, unknown>): Promise<Result<unknown>> {
    try {
      const keys = Object.keys(args);
      const params = keys.map((k) => {
        const v = args[k];
        return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
      });
      const sql = `select public.${ident(name)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(", ")}) as result`;
      const rows = await this.run((c) => c.query(sql, params));
      return { data: rows.rows[0]?.result ?? null, error: null };
    } catch (e) {
      return { data: null, error: toError(e) };
    }
  }

  readonly auth = {
    getUser: async (): Promise<{ data: { user: DbUser | null }; error: DbError | null }> =>
      this.user ? { data: { user: this.user }, error: null } : { data: { user: null }, error: { message: "Not signed in" } },
    signOut: async () => ({ error: null }),
  };

  readonly storage = {
    from: () => ({
      createSignedUrl: async (): Promise<Result<{ signedUrl: string } | null>> => ({
        data: null,
        error: { message: "Private asset storage is not configured on Azure." },
      }),
    }),
  };
}

type Filter = { col: string; value: unknown };

class Query implements PromiseLike<Result<AnyRows>> {
  private op: "select" | "insert" | "update" | "delete" = "select";
  private cols = "*";
  private returning: string | null = null;
  private values: Row | null = null;
  private filters: Filter[] = [];
  private orders: { col: string; ascending: boolean }[] = [];
  private limitN: number | null = null;
  private offsetN: number | null = null;
  private mode: "many" | "single" | "maybeSingle" = "many";

  constructor(
    private readonly db: PgClient,
    private readonly table: string,
  ) {}

  select(cols = "*") {
    if (this.op === "select") this.cols = cols;
    else this.returning = cols;
    return this;
  }
  insert(values: Row) {
    this.op = "insert";
    this.values = values;
    return this;
  }
  update(values: Row) {
    this.op = "update";
    this.values = values;
    return this;
  }
  delete() {
    this.op = "delete";
    return this;
  }
  eq(col: string, value: unknown) {
    this.filters.push({ col, value });
    return this;
  }
  order(col: string, opts: { ascending?: boolean } = {}) {
    this.orders.push({ col, ascending: opts.ascending ?? true });
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  range(from: number, to: number) {
    this.offsetN = from;
    this.limitN = to - from + 1;
    return this;
  }
  single() {
    this.mode = "single";
    return this;
  }
  maybeSingle() {
    this.mode = "maybeSingle";
    return this;
  }

  private columnList(cols: string): string {
    const trimmed = cols.trim();
    if (trimmed === "*") return "*";
    return trimmed.split(",").map((c) => ident(c.trim())).join(", ");
  }

  private async execute(client: pg.PoolClient): Promise<Row[]> {
    const params: unknown[] = [];
    const types = this.values ? await typesFor(client, this.table) : null;
    const param = (col: string | null, v: unknown) => {
      const t = col ? types?.get(col) : undefined;
      params.push((t === "jsonb" || t === "json") && v !== null && v !== undefined ? JSON.stringify(v) : v);
      return `$${params.length}`;
    };
    const where = () => (this.filters.length ? ` where ${this.filters.map((f) => `${ident(f.col)} = ${param(null, f.value)}`).join(" and ")}` : "");
    const table = `public.${ident(this.table)}`;
    const ret = this.returning ? ` returning ${this.columnList(this.returning)}` : "";
    let sql: string;
    if (this.op === "select") {
      const order = this.orders.length ? ` order by ${this.orders.map((o) => `${ident(o.col)} ${o.ascending ? "asc" : "desc"}`).join(", ")}` : "";
      const limit = this.limitN !== null ? ` limit ${Math.max(0, Math.floor(this.limitN))}` : "";
      const offset = this.offsetN !== null ? ` offset ${Math.max(0, Math.floor(this.offsetN))}` : "";
      sql = `select ${this.columnList(this.cols)} from ${table}${where()}${order}${limit}${offset}`;
    } else if (this.op === "insert") {
      const entries = Object.entries(this.values!).filter(([, v]) => v !== undefined);
      sql = `insert into ${table} (${entries.map(([k]) => ident(k)).join(", ")}) values (${entries.map(([k, v]) => param(k, v)).join(", ")})${ret}`;
    } else if (this.op === "update") {
      const entries = Object.entries(this.values!).filter(([, v]) => v !== undefined);
      const set = entries.map(([k, v]) => `${ident(k)} = ${param(k, v)}`).join(", ");
      sql = `update ${table} set ${set}${where()}${ret}`;
    } else {
      sql = `delete from ${table}${where()}${ret}`;
    }
    const res = await client.query(sql, params);
    return res.rows as Row[];
  }

  async run(): Promise<Result<AnyRows>> {
    try {
      const rows = await this.db.run((c) => this.execute(c));
      if (this.mode === "many") return { data: this.op === "select" || this.returning ? rows : null, error: null };
      if (rows.length > 1) return { data: null, error: { message: "More than one row returned", code: "PGRST116" } };
      if (rows.length === 0) return this.mode === "single" ? { data: null, error: { message: "No rows returned", code: "PGRST116" } } : { data: null, error: null };
      return { data: rows[0], error: null };
    } catch (e) {
      return { data: null, error: toError(e) };
    }
  }

  then<A = Result<AnyRows>, B = never>(onfulfilled?: ((value: Result<AnyRows>) => A | PromiseLike<A>) | null, onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return this.run().then(onfulfilled, onrejected);
  }
}

// ------------------------------------------------------------------ sign-in

/**
 * The signed-in Microsoft account, from App Service authentication.
 * Trusted only when App Service authentication is on (WEBSITE_AUTH_ENABLED),
 * because then App Service strips these headers from incoming requests and sets them itself.
 */
export async function easyAuthUser(): Promise<DbUser | null> {
  if (process.env.WEBSITE_AUTH_ENABLED?.toLowerCase() !== "true") return null;
  const h = await headers();
  const id = h.get("x-ms-client-principal-id")?.trim().toLowerCase();
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null;
  const name = h.get("x-ms-client-principal-name")?.trim().toLowerCase() || null;
  const email = name && name.includes("@") ? name : null;
  await ensureUserRow({ id, email });
  return { id, email };
}

/** Keeps auth.users in step with Microsoft sign-ins; inserting a row applies any GM invite for that email. */
const known = new Map<string, string | null>();
async function ensureUserRow(user: DbUser): Promise<void> {
  if (known.has(user.id) && known.get(user.id) === user.email) return;
  await new PgClient("service", null).run((c) =>
    c.query(
      "insert into auth.users (id, email) values ($1, $2) on conflict (id) do update set email = excluded.email where auth.users.email is distinct from excluded.email",
      [user.id, user.email],
    ),
  );
  known.set(user.id, user.email);
}

export async function createPgUserClient(): Promise<PgClient> {
  const user = await easyAuthUser();
  return new PgClient(user ? "authenticated" : "anon", user);
}

export function createPgServiceClient(): PgClient {
  return new PgClient("service", null);
}
