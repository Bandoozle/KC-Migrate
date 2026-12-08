/**
 * Real concurrency for the chat_leads functions: many requests at the same moment, each on its own
 * database connection, as Vercel functions and the retry job would hit Supabase. (The unit tests
 * run PGlite, which executes one statement at a time, so they cannot show this.)
 *
 * Two targets:
 *
 *   npm run test:chat-leads-concurrency
 *       A real PostgreSQL 17 server (embedded-postgres) started in a temporary folder on this
 *       machine, with Supabase's roles and the migration applied. Nothing leaves
 *       the machine. Each request uses its own connection from a pool of 40.
 *
 *   CHAT_LEADS_CONCURRENCY_TARGET=supabase \
 *   CHAT_LEADS_CONCURRENCY_CONFIRM=isolated \
 *   SUPABASE_URL=https://<throwaway-ref>.supabase.co SUPABASE_SECRET_KEY=sb_secret_… \
 *   node scripts/launch-qa/concurrency/chat-leads-concurrency.mjs
 *       An isolated Supabase project (never the live one) that has the migration applied, through
 *       PostgREST exactly as the site calls it. Its rows use lead ids starting "lead_cc" and are
 *       deleted at the end.
 *
 * Its dependencies (a PostgreSQL server of about 100 MB, and the pg client) are pinned in this
 * folder's own package.json and package-lock.json, so they stay out of the site's install and
 * Vercel's builds. `npm run test:chat-leads-concurrency` installs them (npm ci) and runs this.
 *
 * Exits 1 on any failed check.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MIGRATION = path.join(ROOT, "supabase/migrations/20261208120000_chat_leads.sql");
const TARGET = process.env.CHAT_LEADS_CONCURRENCY_TARGET === "supabase" ? "supabase" : "embedded";

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
}

const RUN = randomBytes(2).toString("hex");
let counter = 0;
/** A lead id unique to this run: lead_cc<run><counter>, 32 hex digits after "lead_". */
const newKey = () => `lead_cc${RUN}${(counter++).toString(16).padStart(26, "0")}`;

const SET_FUNCTIONS = new Set(["chat_lead_record", "chat_lead_claim", "chat_lead_reconcile", "chat_lead_take_alerts", "chat_lead_take_delivery_alerts"]);

/* ----------------------------------------------------------------------------------- targets */

async function embeddedTarget() {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const { default: pg } = await import("pg");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-leads-pg-"));
  const port = 54_000 + Math.floor(Math.random() * 900);
  const server = new EmbeddedPostgres({
    databaseDir: dir,
    user: "postgres",
    password: "postgres",
    port,
    persistent: false,
    // As Supabase: UTF-8 (on Windows initdb would otherwise use the system code page)
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });
  const stop = async () => {
    await server.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  };
  let pool;
  try {
    await server.initialise();
    await server.start();
    await server.createDatabase("chat_leads");
    pool = new pg.Pool({ host: "127.0.0.1", port, user: "postgres", password: "postgres", database: "chat_leads", max: 40 });
    // What Supabase provides and plain Postgres does not: its roles and pg_cron's schedule()
    await pool.query(`
      create role anon; create role authenticated; create role service_role;
      create schema cron;
      create function cron.schedule(name text, spec text, command text) returns bigint language sql as 'select 1::bigint';
    `);
    await pool.query(fs.readFileSync(MIGRATION, "utf8"));
  } catch (error) {
    await pool?.end().catch(() => {});
    await stop();
    throw error;
  }
  const version = (await pool.query("show server_version")).rows[0].server_version;
  console.log(`PostgreSQL ${version} on port ${port}, pool of 40 connections\n`);

  return {
    async rpc(name, args) {
      const keys = Object.keys(args);
      const params = keys.map((key) => (args[key] !== null && typeof args[key] === "object" ? JSON.stringify(args[key]) : args[key]));
      const named = keys.map((key, i) => `${key} => $${i + 1}`).join(", ");
      const { rows } = await pool.query(`select * from public.${name}(${named})`, params);
      return SET_FUNCTIONS.has(name) ? rows : rows[0];
    },
    async rows(keys) {
      return (await pool.query("select * from public.chat_leads where lead_key = any($1)", [keys])).rows;
    },
    async makeDue(keys) {
      await pool.query("update public.chat_leads set next_attempt_at = now() - interval '1 second' where lead_key = any($1)", [keys]);
    },
    async close() {
      await pool.end();
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function supabaseTarget() {
  if (process.env.CHAT_LEADS_CONCURRENCY_CONFIRM !== "isolated") {
    throw new Error("Set CHAT_LEADS_CONCURRENCY_CONFIRM=isolated to confirm SUPABASE_URL is a throwaway project, not the live one.");
  }
  const url = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_SECRET_KEY || "";
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY are required.");
  const headers = { apikey: key, ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" };
  const created = new Set();
  const request = async (pathAndQuery, init = {}) => {
    const response = await fetch(`${url}/rest/v1/${pathAndQuery}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    const body = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status} ${body.slice(0, 200)}`);
    return body ? JSON.parse(body) : null;
  };
  const inList = (keys) => `in.(${keys.map((k) => `"${k}"`).join(",")})`;
  console.log(`Supabase project ${new URL(url).host} through PostgREST\n`);
  return {
    async rpc(name, args) {
      if (args.p_lead_key) created.add(args.p_lead_key);
      return request(`rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
    },
    async rows(keys) {
      const found = [];
      for (let i = 0; i < keys.length; i += 50) found.push(...(await request(`chat_leads?lead_key=${inList(keys.slice(i, i + 50))}`)));
      return found;
    },
    async makeDue(keys) {
      for (let i = 0; i < keys.length; i += 50) {
        await request(`chat_leads?lead_key=${inList(keys.slice(i, i + 50))}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ next_attempt_at: new Date(Date.now() - 1000).toISOString() }),
        });
      }
    },
    async close() {
      const keys = [...created];
      for (let i = 0; i < keys.length; i += 50) {
        await request(`chat_leads?lead_key=${inList(keys.slice(i, i + 50))}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      }
      const left = await request(`chat_leads?select=id&lead_key=like.lead_cc${RUN}*`);
      check(`cleanup: this run's ${keys.length} test leads deleted`, left.length === 0);
    },
  };
}

/* ------------------------------------------------------------------------------------ helpers */

const recordArgs = (key, overrides = {}) => ({
  p_lead_key: key,
  p_wp_post_id: null,
  p_mode: "conversation",
  p_name: "Jane",
  p_email: "jane@example.com",
  p_phone: "604-555-0100",
  p_business_name: "",
  p_message: "Quote please",
  p_page_url: "https://www.kosick.com/contact/",
  p_session_id: "s1",
  p_transcript: [{ role: "user", content: "hi" }],
  p_ip_hash: null,
  p_environment: "production",
  ...overrides,
});

/** Runs every task at once and collects outcomes, keeping errors instead of stopping. */
async function together(tasks) {
  return Promise.all(tasks.map((task) => task().then((value) => ({ value }), (error) => ({ error }))));
}

const errorsOf = (results) => results.filter((r) => r.error).map((r) => r.error.message);

/** Sends everything owed, the way the request and retry job do, with several senders at once. */
async function drain(db, keys, senders = 8) {
  const claimedVersions = new Map();
  for (let round = 0; round < 20; round += 1) {
    await db.makeDue(keys);
    let claimedThisRound = 0;
    await together(
      Array.from({ length: senders }, () => async () => {
        for (;;) {
          const rows = await db.rpc("chat_lead_claim", { p_id: null, p_limit: 5, p_max_attempts: 6, p_environment: "production" });
          const mine = rows.filter((r) => keys.includes(r.lead_key));
          if (rows.length === 0) return;
          for (const row of rows) {
            const id = `${row.id}:v${row.details_version}`;
            claimedVersions.set(id, (claimedVersions.get(id) ?? 0) + 1);
            await db.rpc("chat_lead_finish", { p_id: row.id, p_version: row.details_version, p_ok: true, p_email_id: `em_${randomBytes(4).toString("hex")}`, p_error: null });
          }
          claimedThisRound += mine.length;
        }
      }),
    );
    if (claimedThisRound === 0) break;
  }
  return claimedVersions;
}

/* -------------------------------------------------------------------------------------- tests */

async function run(db) {
  // 1. The same new lead confirmed by 25 requests at once (repeat confirmations, two tabs)
  {
    const key = newKey();
    const results = await together(Array.from({ length: 25 }, () => () => db.rpc("chat_lead_record", recordArgs(key))));
    const [row] = await db.rows([key]);
    check("25 simultaneous confirmations of one new lead: no errors", errorsOf(results).length === 0, errorsOf(results)[0]);
    check("25 simultaneous confirmations: one row", (await db.rows([key])).length === 1);
    const owed = results.filter((r) => r.value?.[0]?.notify).length;
    check("25 simultaneous confirmations: exactly one says an email is owed", owed === 1, `${owed}`);
    check("25 simultaneous confirmations: details_version stays 1", row.details_version === 1, `${row.details_version}`);
  }

  // 2. 25 requests at once, each with a different phone number (worst case for lost updates)
  {
    const key = newKey();
    const results = await together(
      Array.from({ length: 25 }, (_, i) => () => db.rpc("chat_lead_record", recordArgs(key, { p_phone: `604-555-${String(1000 + i)}` }))),
    );
    const [row] = await db.rows([key]);
    const owed = results.filter((r) => r.value?.[0]?.notify).length;
    check("25 simultaneous different details: no errors", errorsOf(results).length === 0, errorsOf(results)[0]);
    check("25 simultaneous different details: every change counted once", row.details_version === owed, `version ${row.details_version}, owed ${owed}`);
    check("25 simultaneous different details: the stored phone is one of those sent", /^604-555-10(0\d|1\d|2[0-4])$/.test(row.phone), row.phone);
  }

  // 3. 200 owed emails, 10 senders claiming at once: each version claimed exactly once
  {
    const keys = Array.from({ length: 200 }, newKey);
    await together(keys.map((key) => () => db.rpc("chat_lead_record", recordArgs(key))));
    const claimed = await drain(db, keys, 10);
    const rows = await db.rows(keys);
    const doubles = [...claimed.values()].filter((n) => n > 1).length;
    check("200 leads, 10 simultaneous senders: no version claimed twice", doubles === 0, `${doubles} doubles`);
    check("200 leads, 10 simultaneous senders: every lead sent", rows.every((r) => r.notification_status === "sent" && r.notified_version === r.details_version), `${rows.filter((r) => r.notification_status === "sent").length}/200`);
  }

  // 4. Details changing while senders work (the form after a conversation, mid-send)
  {
    const keys = Array.from({ length: 60 }, newKey);
    await together(keys.map((key) => () => db.rpc("chat_lead_record", recordArgs(key))));
    const [during, changes] = await Promise.all([
      drain(db, keys, 6),
      together(keys.map((key, i) => () => db.rpc("chat_lead_record", recordArgs(key, { p_mode: "form", p_business_name: `Business ${i}` })))),
    ]);
    const after = await drain(db, keys, 6);
    const claimed = new Map(during);
    for (const [id, n] of after) claimed.set(id, (claimed.get(id) ?? 0) + n);
    const rows = await db.rows(keys);
    check("changes during sending: no errors", errorsOf(changes).length === 0, errorsOf(changes)[0]);
    check("changes during sending: no version claimed twice", [...claimed.values()].every((n) => n === 1));
    check(
      "changes during sending: every lead's latest details were emailed",
      rows.every((r) => r.details_version === 2 && r.notified_version === 2 && r.notification_status === "sent" && r.business_name?.startsWith("Business ")),
      `${rows.filter((r) => r.notified_version === 2).length}/60`,
    );
  }

  // 5. Recovery from WordPress racing the live request for the same lead
  {
    const keys = Array.from({ length: 50 }, newKey);
    const results = await together(
      keys.flatMap((key, i) => [
        () => db.rpc("chat_lead_record", recordArgs(key, { p_wp_post_id: 900_000 + counter + i })),
        () =>
          db.rpc("chat_lead_reconcile", {
            p_lead_key: key, p_wp_post_id: null, p_mode: "conversation", p_created_at: null, p_name: "At", p_email: "jane@example.com",
            p_phone: "604-555-0100", p_business_name: "", p_message: "Quote please", p_page_url: "", p_session_id: "s1",
            p_transcript: [], p_notified_email_id: null, p_environment: "production",
          }),
      ]),
    );
    const rows = await db.rows(keys);
    check("reconciliation racing the live request: no errors", errorsOf(results).length === 0, errorsOf(results)[0]);
    check("reconciliation racing the live request: one row per lead", rows.length === 50 && new Set(rows.map((r) => r.lead_key)).size === 50);
    const claimed = await drain(db, keys, 6);
    const sent = await db.rows(keys);
    check("reconciliation racing the live request: each lead's versions emailed once", [...claimed.values()].every((n) => n === 1) && sent.every((r) => r.notified_version === r.details_version));
  }

  // 6. Alerts taken by several retry jobs at once go out once
  {
    const keys = Array.from({ length: 20 }, newKey);
    await together(keys.map((key) => () => db.rpc("chat_lead_record", recordArgs(key))));
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await db.makeDue(keys);
      const claimed = (await db.rpc("chat_lead_claim", { p_id: null, p_limit: 100, p_max_attempts: 6, p_environment: "production" })).filter((r) => keys.includes(r.lead_key));
      await together(claimed.map((row) => () => db.rpc("chat_lead_finish", { p_id: row.id, p_version: row.details_version, p_ok: false, p_email_id: null, p_error: "test" })));
    }
    const takers = await together(Array.from({ length: 5 }, () => () => db.rpc("chat_lead_take_alerts", { p_max_attempts: 6, p_environment: "production" })));
    const taken = takers.flatMap((r) => r.value ?? []).filter((row) => keys.includes(row.lead_key));
    check("5 retry jobs taking alerts at once: each lead alerted once", taken.length === 20 && new Set(taken.map((r) => r.id)).size === 20, `${taken.length}`);
  }
}

const db = TARGET === "supabase" ? await supabaseTarget() : await embeddedTarget();
try {
  await run(db);
} catch (error) {
  check("run completed", false, error instanceof Error ? error.message : String(error));
} finally {
  await db.close();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
