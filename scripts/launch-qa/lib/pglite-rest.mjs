/**
 * A local stand-in for Supabase's PostgREST, for tests only: the real chat_leads migration runs
 * in PGlite (Postgres compiled to WebAssembly, in this process), and `POST /rest/v1/rpc/<name>`
 * calls are answered the way PostgREST answers them. Nothing leaves this machine.
 *
 * PGlite is a devDependency (npm install).
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const MIGRATION = path.join(ROOT, "supabase/migrations/20261208120000_chat_leads.sql");

/** How PostgREST shapes each function's result: a set (array), one composite row (object or null), or a scalar. */
const SHAPES = {
  chat_lead_record: "set",
  chat_lead_claim: "set",
  chat_lead_take_alerts: "set",
  chat_lead_take_delivery_alerts: "set",
  chat_lead_reconcile: "set",
  chat_lead_finish: "row",
  chat_lead_delivery: "scalar",
  chat_lead_alert_failed: "scalar",
};

/** JSON the way PostgREST writes it: timestamps as ISO strings. */
function jsonValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonValue(v)]));
  return value;
}

export async function createDatabase() {
  let PGlite;
  try {
    ({ PGlite } = await import("@electric-sql/pglite"));
  } catch {
    throw new Error("PGlite is not installed. Run: npm install (it is a devDependency)");
  }
  const db = new PGlite();
  // What Supabase provides and PGlite does not: its roles and pg_cron's schedule()
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema cron;
    create function cron.schedule(name text, spec text, command text) returns bigint language sql as 'select 1::bigint';
  `);
  await db.exec(fs.readFileSync(MIGRATION, "utf8"));

  // PGlite runs one statement at a time; PostgREST runs each request in its own transaction.
  // Serialising requests keeps that, and row locks are still exercised within each function.
  let queue = Promise.resolve();
  const serial = (work) => {
    const run = queue.then(work, work);
    queue = run.catch(() => {});
    return run;
  };

  async function rpc(name, args) {
    const shape = SHAPES[name];
    if (!shape) throw new Error(`unknown rpc ${name}`);
    const keys = Object.keys(args);
    const params = keys.map((key) => {
      const value = args[key];
      return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
    });
    const named = keys.map((key, i) => `${key} => $${i + 1}`).join(", ");
    return serial(async () => {
      if (shape === "scalar") {
        const { rows } = await db.query(`select public.${name}(${named}) as value`, params);
        return rows[0].value;
      }
      const { rows } = await db.query(`select * from public.${name}(${named})`, params);
      if (shape === "row") return rows[0] && rows[0].id !== null ? jsonValue(rows[0]) : null;
      return rows.map(jsonValue);
    });
  }

  /** Handles a PostgREST request; returns [status, body]. */
  async function handle(method, pathname, bodyText, apikey, expectedKey) {
    if (apikey !== expectedKey) return [401, { message: "bad key" }];
    const match = pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (!match || method !== "POST") return [404, { message: "not found" }];
    try {
      return [200, await rpc(match[1], bodyText ? JSON.parse(bodyText) : {})];
    } catch (error) {
      return [400, { code: error.code || "P0001", message: error.message }];
    }
  }

  const query = (sql, params) => serial(() => db.query(sql, params)).then((r) => r.rows.map(jsonValue));
  return { db, rpc, handle, query, close: () => db.close() };
}
