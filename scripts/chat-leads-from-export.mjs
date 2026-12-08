/**
 * Read-only: summarises AI Chat Assistant leads from a WordPress export file (Tools → Export → Chat Leads).
 * Nothing is sent anywhere; the file stays on this machine.
 *
 *   node scripts/chat-leads-from-export.mjs <export.xml> [--since=2026-11-01]
 *
 * For each lead: post id, date (UTC), name, whether it looks like a QA record, the plugin's own
 * `_aca_notified` value (sent = WordPress handed the email to its mailer; failed = wp_mail returned
 * false; website = handed to the website's Resend email by the Kosick Chat Lead Handoff plugin;
 * (none) = no email was attempted, or the lead predates the field), source, page and IP.
 * The export holds visitors' personal details: keep it on this machine and delete it when done.
 */
import fs from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node scripts/chat-leads-from-export.mjs <export.xml> [--since=YYYY-MM-DD]");
  process.exit(2);
}
const since = (process.argv.find((a) => a.startsWith("--since=")) || "").slice(8);
const xml = fs.readFileSync(file, "utf8");

const cdata = (s) => (s ?? "").replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? cdata(m[1]) : "";
};

const leads = [];
for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
  if (tag(item, "wp:post_type") !== "aca_lead") continue;
  const meta = {};
  for (const [, pm] of item.matchAll(/<wp:postmeta>([\s\S]*?)<\/wp:postmeta>/g)) {
    meta[tag(pm, "wp:meta_key")] = tag(pm, "wp:meta_value");
  }
  const lead = {
    id: Number(tag(item, "wp:post_id")),
    date: tag(item, "wp:post_date_gmt") || tag(item, "wp:post_date"),
    status: tag(item, "wp:status"),
    title: tag(item, "title"),
    email: meta._aca_email || "",
    notified: meta._aca_notified || "(none)",
    source: meta._aca_source || "",
    formUpdated: meta._aca_form_updated || "",
    page: meta._aca_page_url || "",
    ip: meta._aca_ip || "",
  };
  lead.qa =
    /QA Test|QA Kosick|Claude QA|\[TEST/i.test(lead.title) ||
    /@example\.(com|test)$/i.test(lead.email) ||
    /localhost|127\.0\.0\.1|kc-migrate\.vercel\.app/i.test(lead.page);
  if (!since || lead.date.slice(0, 10) >= since) leads.push(lead);
}
leads.sort((a, b) => a.id - b.id);

const pad = (v, n) => String(v).slice(0, n).padEnd(n);
console.log(`${pad("ID", 7)}${pad("Date (UTC)", 20)}${pad("Name", 24)}${pad("QA?", 5)}${pad("Notified", 10)}${pad("Source", 15)}${pad("Form upd.", 11)}${pad("IP", 17)}Page`);
for (const l of leads) {
  const page = l.page.replace(/^https?:\/\//, "");
  console.log(`${pad(l.id, 7)}${pad(l.date, 20)}${pad(l.title, 24)}${pad(l.qa ? "QA" : "", 5)}${pad(l.notified, 10)}${pad(l.source, 15)}${pad(l.formUpdated ? "yes" : "", 11)}${pad(l.ip, 17)}${page}`);
}

const genuine = leads.filter((l) => !l.qa);
const count = (list, value) => list.filter((l) => l.notified === value).length;
console.log(`\n${leads.length} leads${since ? ` since ${since}` : ""}: ${leads.length - genuine.length} QA, ${genuine.length} genuine.`);
console.log(`Genuine by _aca_notified: sent ${count(genuine, "sent")}, failed ${count(genuine, "failed")}, none ${count(genuine, "(none)")}.`);
const ips = new Map();
for (const l of genuine) ips.set(l.ip, (ips.get(l.ip) || 0) + 1);
console.log(`Distinct IPs across genuine leads: ${ips.size} (${[...ips].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([ip, n]) => `${ip || "blank"}×${n}`).join(", ")})`);
console.log("'sent' only means WordPress handed the email to its mailer. Confirm arrival in the inbox or the Google Workspace email log.");
