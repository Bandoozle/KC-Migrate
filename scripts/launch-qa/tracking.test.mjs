/**
 * Tests for what the site's code does for analytics. No browser and no network: a simulated page (`window`,
 * `dataLayer`) stands in for the browser and nothing is sent to Google.
 *
 *   npm run test:tracking
 *
 * Google Ads conversions are Tag Manager tags (see docs/GOOGLE_ADS_TRACKING.md), so what these tests protect is
 * the contract with the container: the events the page pushes, in the shape the tags read, and nothing more.
 * Whether the container's tags fire and whether Google receives anything is checked with Tag Assistant and in
 * Google Ads, not here.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// The app imports without file extensions; Node needs them. This hook adds ".ts" where a relative import has none.
register(
  "data:text/javascript," +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  try { return await nextResolve(specifier, context); }
  catch (error) {
    if (/^\\.{1,2}\\//.test(specifier) && !/\\.[a-z]+$/i.test(specifier)) return nextResolve(specifier + ".ts", context);
    throw error;
  }
}`),
  import.meta.url,
);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const track = await import("../../src/lib/analytics/track.ts");

/** A page: window with a dataLayer on the given host, with or without the stub Analytics.tsx defines. */
function page({ host = "www.kosick.com", stub = false } = {}) {
  const win = { location: { hostname: host, href: `https://${host}/` }, dataLayer: [] };
  if (stub) win.gtag = function () { win.dataLayer.push(arguments); };
  globalThis.window = win;
  return win;
}
const isCommand = (entry) => entry && typeof entry === "object" && Object.prototype.toString.call(entry) === "[object Arguments]";

beforeEach(() => {
  delete process.env.NEXT_PUBLIC_ANALYTICS_ENABLED;
});

/* ------------------------------------------------------------------------------------------------ gtag stub */

describe("window.gtag and dataLayer initialisation", () => {
  const source = read("src/components/analytics/Analytics.tsx");
  const snippet = source.match(/<Script id="gtm-init"[^>]*>\{`([\s\S]*?)`\}<\/Script>/)[1];

  it("the init snippet defines dataLayer and window.gtag before the GTM start event", () => {
    const win = {};
    new Function("window", snippet)(win);
    assert.equal(typeof win.gtag, "function");
    assert.ok(Array.isArray(win.dataLayer));
    assert.equal(win.dataLayer[0].event, "gtm.js", "the GTM start event is still pushed");
    assert.ok("gtm.start" in win.dataLayer[0]);
  });

  it("window.gtag queues the command's own arguments object, as Google's stub does", () => {
    const win = {};
    new Function("window", snippet)(win);
    win.gtag("event", "generate_lead", { form_name: "x" });
    assert.ok(isCommand(win.dataLayer[1]));
    assert.deepEqual([...win.dataLayer[1]], ["event", "generate_lead", { form_name: "x" }]);
  });

  it("does not replace a gtag that already exists, and keeps an existing dataLayer", () => {
    const existing = () => "kept";
    const win = { gtag: existing, dataLayer: ["earlier"] };
    new Function("window", snippet)(win);
    assert.equal(win.gtag, existing);
    assert.equal(win.dataLayer[0], "earlier");
  });

  it("loads no gtag.js, configures no destination and sends no conversion: Tag Manager stays the only loader", () => {
    assert.ok(!/gtag\/js/.test(source), "Analytics.tsx must not load gtag.js");
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = fs.readFileSync(p, "utf8");
          if (/gtag\(\s*["']config["']/.test(text)) offenders.push(`config: ${p}`);
          if (/["']conversion["']/.test(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))) offenders.push(`conversion event: ${p}`);
        }
      }
    };
    walk(path.join(root, "src"));
    assert.deepEqual(offenders, [], "the container configures G-XPYR1CEF3E and AW-785313466 and owns every Ads conversion");
  });
});

/* ------------------------------------------------------------------------- the contract with the container */

describe("the contact lead event the container's conversion tags read", () => {
  it("pushes kosick_contact_lead once, with the fields the existing tags read, and nothing else", () => {
    const win = page();
    track.trackFormSuccess(track.FORM_NAMES.contact, { email: "  A@B.co ", phone: "(604) 555-0100", formId: "kb-adv-form-11283-cpt-id" });
    assert.equal(win.dataLayer.length, 1, "no extra push, no clearing push, no gtag command");
    const [lead] = win.dataLayer;
    assert.equal(lead.event, "kosick_contact_lead");
    assert.equal(lead.kb_form_id, "kb-adv-form-11283-cpt-id");
    assert.equal(lead.lead_email, "a@b.co");
    assert.equal(lead.lead_phone, "+16045550100");
    assert.equal(lead.form_name, track.FORM_NAMES.contact);
    assert.equal(lead.lead_type, "form", "the tracking contract's lead_type");
    assert.ok(typeof lead.lead_id === "string" && lead.lead_id.length > 8, "a lead id for lookups, generated when the form has none");
    assert.ok(!("transaction_id" in lead), "no transaction id unless the form supplies one");
  });

  it("sends one lead per submission id, even if the success handler runs twice", () => {
    const win = page();
    const details = { email: "a@b.co", transactionId: "dup-0001-aaaa-bbbb" };
    track.trackFormSuccess(track.FORM_NAMES.contact, details);
    track.trackFormSuccess(track.FORM_NAMES.contact, details);
    assert.equal(win.dataLayer.filter((e) => e.event === "kosick_contact_lead").length, 1);
    assert.equal(win.dataLayer[0].lead_id, "dup-0001-aaaa-bbbb");
  });

  it("adds the submission id as transaction_id when the form supplies it, for the container to use as a Transaction ID", () => {
    const win = page();
    track.trackFormSuccess(track.FORM_NAMES.contact, { email: "a@b.co", transactionId: "11111111-2222-4333-8444-555555555555" });
    assert.equal(win.dataLayer[0].transaction_id, "11111111-2222-4333-8444-555555555555");
    assert.equal(win.dataLayer.length, 1);
  });

  it("sends the visitor's details only in that one event: never as a gtag command", () => {
    const win = page({ stub: true });
    track.trackFormSuccess(track.FORM_NAMES.contact, { email: "a@b.co", phone: "6045550100", transactionId: "t-1" });
    assert.ok(!win.dataLayer.some(isCommand), "no gtag command carries personal data");
    assert.equal(JSON.stringify(win.dataLayer).includes("a@b.co"), true, "the existing event keeps carrying it, as the container's Enhanced Conversions variable expects");
    assert.equal(win.dataLayer.filter((e) => JSON.stringify(e).includes("a@b.co")).length, 1);
  });

  it("the newsletter keeps its own event and no lead event", () => {
    const win = page();
    track.trackFormSuccess(track.FORM_NAMES.newsletter, { email: "a@b.co" });
    assert.equal(win.dataLayer.length, 1);
    assert.equal(win.dataLayer[0].event, "kosick_newsletter_signup");
    assert.ok(!("transaction_id" in win.dataLayer[0]));
  });

  it("a confirmed chat lead sends ai_chat_submission and generate_lead, both tagged lead_type ai_chat, with no personal data", () => {
    const win = page({ stub: true });
    track.trackAiChatLead({ leadId: "lead_0000000000000000000000008f3a21c9", mode: "form" });
    assert.equal(win.dataLayer.length, 2);
    assert.ok(win.dataLayer.every(isCommand));
    assert.deepEqual(win.dataLayer.map((c) => [c[0], c[1]]), [["event", "ai_chat_submission"], ["event", "generate_lead"]]);
    for (const command of win.dataLayer) {
      assert.equal(command[2].form_name, track.FORM_NAMES.chatLead);
      assert.equal(command[2].send_to, "G-XPYR1CEF3E");
      assert.equal(command[2].lead_type, "ai_chat");
      assert.equal(command[2].lead_id, "lead_0000000000000000000000008f3a21c9");
      assert.equal(command[2].lead_mode, "form");
      assert.deepEqual(Object.keys(command[2]).sort(), ["form_name", "lead_id", "lead_mode", "lead_type", "send_to"]);
    }
  });

  it("a conversational lead is tracked the same way, tagged by mode", () => {
    const win = page({ stub: true });
    track.trackAiChatLead({ leadId: "lead_000000000000000000000000000000c0", mode: "conversation" });
    assert.equal(win.dataLayer.length, 2);
    assert.ok(win.dataLayer.every((c) => c[2].lead_mode === "conversation" && c[2].lead_type === "ai_chat"));
  });

  it("one backend lead_id counts once, however many times it is confirmed, and a second lead still counts", () => {
    const win = page({ stub: true });
    track.trackAiChatLead({ leadId: "lead_000000000000000000000000000000d1", mode: "conversation" });
    track.trackAiChatLead({ leadId: "lead_000000000000000000000000000000d1", mode: "conversation" });
    track.trackAiChatLead({ leadId: "lead_000000000000000000000000000000d1", mode: "form" });
    assert.equal(win.dataLayer.length, 2, "one lead: two events (submission and generate_lead)");
    track.trackAiChatLead({ leadId: "lead_000000000000000000000000000000d2", mode: "form" });
    assert.equal(win.dataLayer.length, 4);
  });

  it("an unconfirmed or unusable lead id sends nothing: no id, a name, an email, a phone number", () => {
    const win = page({ stub: true });
    for (const leadId of ["", "x", "Jane", "jane@example.com", "Jane Smith", "604-555-0100", "6045550100", "+16045550100", "lead_abc", `lead_${"A".repeat(32)}`, `lead_${"a".repeat(33)}`, "a".repeat(101)]) {
      track.trackAiChatLead({ leadId, mode: "form" });
    }
    track.trackFormSuccess(track.FORM_NAMES.chatLead);
    assert.equal(win.dataLayer.length, 0);
  });

  it("ai_chat_open and ai_chat_start send once per chat session, with only the GA4 id", () => {
    const win = page({ stub: true });
    track.trackAiChatEngagement("ai_chat_open", "sess-a");
    track.trackAiChatEngagement("ai_chat_open", "sess-a");
    track.trackAiChatEngagement("ai_chat_start", "sess-a");
    track.trackAiChatEngagement("ai_chat_start", "sess-a");
    assert.deepEqual(win.dataLayer.map((c) => [c[0], c[1], Object.keys(c[2]).join()]), [
      ["event", "ai_chat_open", "send_to"],
      ["event", "ai_chat_start", "send_to"],
    ]);
    track.trackAiChatEngagement("ai_chat_open", "sess-b");
    assert.equal(win.dataLayer.length, 3, "a new chat session is a new engagement");
    assert.ok(!JSON.stringify(win.dataLayer).includes("sess-"), "the session id never reaches analytics");
  });

  it("chat events send nothing on a preview or local host", () => {
    for (const host of ["localhost", "kc-migrate.vercel.app"]) {
      const win = page({ host, stub: true });
      track.trackAiChatLead({ leadId: `lead_${String(host.length).padStart(32, "0")}`, mode: "form" });
      track.trackAiChatEngagement("ai_chat_open", `s-${host}`);
      assert.equal(win.dataLayer.length, 0, host);
    }
  });

  it("never sends the contact form's lead_type from the chat, or form_start from anywhere", () => {
    const win = page({ stub: true });
    track.trackAiChatLead({ leadId: "lead_000000000000000000000000000000c5", mode: "form" });
    track.trackFormSuccess(track.FORM_NAMES.contact, { email: "a@b.co", transactionId: "ft-0001-aaaa-bbbb" });
    assert.ok(!JSON.stringify(win.dataLayer).includes("form_start"));
    const contact = win.dataLayer.find((e) => e.event === "kosick_contact_lead");
    assert.equal(contact.lead_type, "form", "the contact lead keeps its own type and event");
  });

  it("tel: and mailto: clicks still push only the informational events: the container's link triggers count them", () => {
    const win = page();
    track.trackPhoneClick("tel:+16049255800");
    track.trackEmailClick("mailto:info@kosick.com");
    assert.deepEqual(win.dataLayer.map((e) => e.event), ["phone_click", "email_click"]);
  });

  it("pushes nothing on a preview or local host", () => {
    for (const host of ["localhost", "kc-migrate.vercel.app", "staging.kosick.com"]) {
      const win = page({ host });
      track.trackFormSuccess(track.FORM_NAMES.contact, { email: "a@b.co", transactionId: "t" });
      track.trackPhoneClick("tel:+16049255800");
      assert.equal(win.dataLayer.length, 0, host);
    }
  });
});

/* ----------------------------------------------------------------------------------- forms and the chatbot */

describe("which forms are lead forms, and where tracking sits", () => {
  const contact = read("src/components/contact/ContactForm.tsx");
  const chat = read("src/components/chat/ChatWidget.tsx");
  const newsletter = read("src/components/layout/SiteFooterNewsletter.tsx");

  it("the contact form is marked data-kc-lead and passes its submission id", () => {
    assert.ok(contact.includes('data-kc-lead="1"'));
    assert.ok(contact.includes('transactionId: String(data.get("_kosick_submission")'));
  });

  it("the contact form's success tracking is reached only after a failed response has returned", () => {
    const call = contact.indexOf("trackFormSuccess(FORM_NAMES.contact");
    const fetchAt = contact.lastIndexOf("await fetch(", call);
    const between = contact.slice(fetchAt, call);
    assert.ok(/!response\.ok/.test(between), "failed responses are handled first");
    assert.ok(/return;/.test(between.slice(between.indexOf("!response.ok"))), "and they return before the tracking");
    assert.equal(contact.split("trackFormSuccess(").length - 1, 1, "called once");
  });

  it("the chatbot is untouched: not marked as a contact form, and no Ads conversion", () => {
    assert.ok(!chat.includes("data-kc-lead"));
    assert.ok(!/conversion|trackAds|analytics\/ads/i.test(chat));
    assert.ok(!chat.includes("trackFormSuccess"), "the chat never goes through the form-success path");
    assert.ok(chat.includes("trackAiChatLead({ leadId: data.lead.leadId"), "a conversational lead is tracked from the confirmed reply");
    assert.ok(chat.includes("trackAiChatLead({ leadId: result.lead.leadId"), "a form lead is tracked from the confirmed answer");
    assert.equal(chat.split("lead?.confirmed === true").length - 1, 2, "both only when the backend confirmed the lead");
  });

  it("the newsletter is not a lead form", () => {
    assert.ok(!newsletter.includes("data-kc-lead"));
    assert.ok(newsletter.includes("FORM_NAMES.newsletter"));
  });
});

/* ----------------------------------------------------------------------------------- phone standardisation */

describe("phone links", () => {
  it("every Kosick tel: link in the source and content is the E.164 form", () => {
    const found = new Map();
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(ts|tsx|json)$/.test(entry.name)) {
          for (const m of fs.readFileSync(p, "utf8").matchAll(/tel:\+?[0-9]{10,}/g)) found.set(m[0], (found.get(m[0]) ?? 0) + 1);
        }
      }
    };
    walk(path.join(root, "src"));
    assert.deepEqual([...found.keys()].sort(), ["tel:+14038099450", "tel:+16049255800"], "only the Kosick number and the Calgary office remain");
  });

  it("the content export keeps the standard form on the next refresh", () => {
    const script = read("scripts/export-wordpress-content.mjs");
    assert.ok(script.includes("KOSICK_TEL_LINK") && script.includes("tel:+16049255800"));
  });
});

/* ------------------------------------------------------------------------------------ the transaction id */

describe("the lead's transaction id", () => {
  const guard = read("src/components/forms/useFormGuard.tsx");
  const contact = read("src/components/contact/ContactForm.tsx");

  it("is a UUID, issued once per form instance", () => {
    assert.ok(/crypto\.randomUUID/.test(guard), "generated with crypto.randomUUID (or the RFC 4122 fallback)");
    assert.ok(/submissionId\.current = newSubmissionId\(\)/.test(guard));
  });

  it("is the same id the server received: stamped on the FormData before the request, then read back from it", () => {
    const stamp = contact.indexOf("guard.stamp(data)");
    const send = contact.indexOf('await fetch("/api/contact-form/"');
    const read_ = contact.indexOf('transactionId: String(data.get("_kosick_submission")');
    assert.ok(stamp > 0 && send > stamp && read_ > send, "stamp, then fetch, then the id is read from the same FormData");
    assert.ok(/data\.set\("_kosick_submission", submissionId\.current\)/.test(guard));
  });

  it("is stable across retries: a failed attempt does not issue a new id", () => {
    const failed = guard.match(/const failed = useCallback\(([\s\S]*?), \[/)[1];
    assert.ok(!/newSubmissionId/.test(failed), "failed() must not rotate the id");
    assert.ok(/guard\.failed\(\)/.test(contact), "the form calls failed() on every error path");
  });

  it("is unique per successful submission: success issues a new id for the next one", () => {
    const succeeded = guard.match(/const succeeded = useCallback\(([\s\S]*?)\}, \[/)[1];
    assert.ok(/submissionId\.current = newSubmissionId\(\)/.test(succeeded), "succeeded() rotates the id");
    const after = contact.indexOf("guard.succeeded()");
    const tracking = contact.indexOf("trackFormSuccess(FORM_NAMES.contact");
    assert.ok(after > 0 && tracking > after, "the tracking reads the id that was sent, not the new one: it comes from the FormData, not the guard");
    assert.ok(!/guard\.[a-zA-Z]*[iI]d\b/.test(contact), "the form never reads the guard's current id directly");
  });

  it("travels in the event as transaction_id, and only when there is one", () => {
    const win = page();
    track.trackFormSuccess(track.FORM_NAMES.contact, { email: "a@b.co", transactionId: "" });
    assert.ok(!("transaction_id" in win.dataLayer[0]));
    const again = page();
    track.trackFormSuccess(track.FORM_NAMES.contact, { email: "a@b.co", transactionId: "7b2f8f0e-0c53-4d6a-9a5e-2f6a6f0c9d11" });
    assert.equal(again.dataLayer[0].transaction_id, "7b2f8f0e-0c53-4d6a-9a5e-2f6a6f0c9d11");
  });
});

/* ------------------------------------------------------------------ failures and the newsletter fire no lead */

describe("failed submissions and the newsletter never produce a lead event", () => {
  const newsletter = read("src/components/layout/SiteFooterNewsletter.tsx");
  const contact = read("src/components/contact/ContactForm.tsx");

  it("the newsletter tracks only its own event, and only after the request has succeeded", () => {
    assert.ok(!newsletter.includes("FORM_NAMES.contact") && !newsletter.includes("kosick_contact_lead"));
    assert.equal(newsletter.split("trackFormSuccess(").length - 1, 1);
    const failure = newsletter.indexOf('throw new Error("Newsletter submit failed")');
    const call = newsletter.indexOf("trackFormSuccess(FORM_NAMES.newsletter");
    assert.ok(failure > 0 && call > failure, "a failed request throws before the tracking is reached");
  });

  it("the newsletter event is not the lead event", () => {
    const win = page();
    track.trackFormSuccess(track.FORM_NAMES.newsletter, { email: "a@b.co", transactionId: "ignored" });
    assert.equal(win.dataLayer.filter((e) => e.event === "kosick_contact_lead").length, 0);
    assert.ok(!("transaction_id" in win.dataLayer[0]), "the newsletter never carries a lead transaction id");
  });

  it("the contact form's tracking sits after every error branch has returned", () => {
    const call = contact.indexOf("trackFormSuccess(FORM_NAMES.contact");
    const beforeCall = contact.slice(contact.lastIndexOf("try {", call), call);
    for (const marker of ["!response.ok", "!result?.ok", 'setStatus("error")']) {
      assert.ok(beforeCall.includes(marker), `${marker} is handled before the tracking`);
    }
    assert.ok(/return;/.test(beforeCall), "and the error branch returns");
    const afterCall = contact.slice(call, contact.indexOf("} catch", call));
    assert.ok(!/setStatus\("error"\)|setErrorMessage/.test(afterCall), "no error handling falls through to it");
  });
});

/* ----------------------------------------------------------------------------- one initialisation only */

describe("no duplicate tracking initialisation", () => {
  const all = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(entry.name)) all.push([p, fs.readFileSync(p, "utf8")]);
    }
  };
  walk(path.join(root, "src"));
  const count = (re) => all.reduce((n, [, text]) => n + (text.match(re) || []).length, 0);

  it("exactly one GTM init snippet, one GTM loader and one noscript fallback", () => {
    assert.equal(count(/<Script id="gtm-init"/g), 1);
    assert.equal(count(/<Script\s+id="gtm-loader"/g), 1);
    assert.equal(count(/googletagmanager\.com\/ns\.html/g), 1);
    assert.equal(count(/googletagmanager\.com\/gtm\.js/g), 1);
  });

  it("Analytics is mounted once, in the page shell", () => {
    assert.equal(count(/<Analytics\s*\/>/g), 1);
    assert.equal(count(/<AnalyticsPageViews/g), 1);
  });

  it("window.gtag is defined in exactly one place", () => {
    assert.equal(count(/window\.gtag\s*=(?!=)/g), 1);
  });

  it("the container's ids are not hard-coded into any loader", () => {
    assert.equal(count(/googletagmanager\.com\/gtag\/js/g), 0);
    assert.equal(count(/["']AW-785313466\/[A-Za-z0-9_-]+["']/g), 0, "no conversion send_to anywhere in the app");
  });
});

/* ------------------------------------------------------------------------- the chat lead confirmation */

describe("the website's reading of the chat backend's lead confirmation", async () => {
  const lead = await import("../../src/lib/chat-lead.ts");
  const NEW_ID = "lead_0123456789abcdef0123456789abcdef";

  it("accepts the proposed contract: lead_captured true and a lead_ plus 32 hex id", () => {
    for (const mode of ["conversation", "form"]) {
      assert.deepEqual(lead.readLeadConfirmation({ lead_captured: true, lead_id: NEW_ID }, mode), { confirmed: true, leadId: NEW_ID, mode, aliases: [] });
    }
    assert.ok(lead.readLeadConfirmation({ reply: "hi", cta: null, leadSaved: true, leadId: "9", lead_captured: true, lead_id: NEW_ID }, "conversation"), "extra and legacy fields do not get in the way");
  });

  it("a lead_captured without a usable lead_id, or a malformed lead_id, is never a lead - not even with legacy fields", () => {
    for (const data of [
      { lead_captured: false, leadSaved: true, leadId: "4821", success: true },
      { lead_captured: false },
      { lead_captured: false, lead_id: NEW_ID },
      { lead_captured: false, lead_id: NEW_ID, leadId: 4821, leadSaved: true, success: true },
      { lead_captured: 1, lead_id: NEW_ID },
      { lead_captured: null, lead_id: NEW_ID },
      { lead_captured: true },
      { lead_captured: true, leadSaved: true, leadId: 4821, success: true },
      { lead_captured: true, lead_id: "lead_xyz" },
      { lead_captured: true, lead_id: NEW_ID.toUpperCase() },
      { lead_captured: true, lead_id: "jane@example.com", leadId: "4821", leadSaved: true },
      { lead_id: "lead_xyz", leadId: 4821, leadSaved: true, success: true },
    ]) {
      assert.equal(lead.readLeadConfirmation(data, "conversation"), null, JSON.stringify(data));
    }
  });

  it("before the plugin upgrade, the structured form's success and leadId still confirm a lead", () => {
    assert.deepEqual(lead.readLeadConfirmation({ ok: true, success: true, leadId: "4821" }, "form"), { confirmed: true, leadId: "4821", mode: "form", aliases: [] });
    assert.deepEqual(lead.readLeadConfirmation({ success: true, leadId: 4821 }, "form"), { confirmed: true, leadId: "4821", mode: "form", aliases: [] }, "the post id as a JSON integer or a string");
    for (const bad of [0, -5, 4821.5, "0482", "4821abc", "1234567890", 1e10, true, null]) {
      assert.equal(lead.readLeadConfirmation({ success: true, leadId: bad }, "form"), null, String(bad));
    }
    assert.equal(lead.readLeadConfirmation({ success: true }, "form"), null, "no id, nothing to deduplicate with");
    assert.equal(lead.readLeadConfirmation({ success: false, leadId: "4821" }, "form"), null);
    assert.equal(lead.readLeadConfirmation({ success: true, leadId: "Jane" }, "form"), null, "a word is not an id");
  });

  it("before the upgrade, the chat's leadSaved confirms a lead only when it comes with an id", () => {
    assert.ok(lead.readLeadConfirmation({ reply: "x", leadSaved: true, leadId: "4821" }, "conversation"));
    assert.equal(lead.readLeadConfirmation({ reply: "x", cta: null, leadSaved: true }, "conversation"), null);
    assert.equal(lead.readLeadConfirmation({ reply: "x", leadSaved: false, leadId: "4821" }, "conversation"), null);
    assert.equal(lead.readLeadConfirmation({ success: true, leadId: "4821" }, "conversation"), null, "success belongs to the form endpoint");
  });

  it("an answer that confirms nothing is not a lead", () => {
    for (const data of [null, undefined, {}, { reply: "ok" }, { ok: true }, [], { lead: { confirmed: true, lead_id: NEW_ID } }]) {
      assert.equal(lead.readLeadConfirmation(data, "form"), null, JSON.stringify(data));
    }
  });

  it("the id validator accepts the new format and rejects anything that could be personal", () => {
    assert.ok(lead.isValidLeadId(NEW_ID));
    for (const value of ["", "Jane", "jane@example.com", "604-555-0100", "6045550100", NEW_ID + "0", NEW_ID.slice(0, -1), 4821, null]) {
      assert.equal(lead.isValidLeadId(value), false, String(value));
    }
  });

  it("a repeated or recovered confirmation (same lead_id again, from either path) is counted once", () => {
    const win = page({ stub: true });
    const answer = { lead_captured: true, lead_id: "lead_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
    for (const mode of ["conversation", "form", "conversation", "form"]) {
      const confirmed = lead.readLeadConfirmation(answer, mode);
      track.trackAiChatLead({ leadId: confirmed.leadId, mode: confirmed.mode });
    }
    assert.equal(win.dataLayer.length, 2, "one lead: ai_chat_submission and generate_lead, once");
  });

  it("lost-response recovery: a lead_id returned without lead_captured confirms the lead, and counts once with the original", () => {
    const a = lead.readLeadConfirmation({ reply: "Thanks", lead_id: NEW_ID }, "conversation");
    assert.deepEqual(a, { confirmed: true, leadId: NEW_ID, mode: "conversation", aliases: [] });
    assert.ok(lead.readLeadConfirmation({ success: false, lead_id: NEW_ID }, "form"), "any answer that carries the stored lead's id");
    const win = page({ stub: true });
    track.trackAiChatLead(lead.readLeadConfirmation({ lead_captured: true, lead_id: NEW_ID }, "form"));
    track.trackAiChatLead(lead.readLeadConfirmation({ lead_id: NEW_ID }, "conversation"));
    assert.equal(win.dataLayer.length, 2);
  });

  it("a legacy id and the new lead_id are one lead: counted once, whichever arrives first", () => {
    const both = lead.readLeadConfirmation({ success: true, leadId: 4821, lead_captured: true, lead_id: NEW_ID }, "form");
    assert.deepEqual(both, { confirmed: true, leadId: NEW_ID, mode: "form", aliases: ["4821"] });
    // legacy first (before the upgrade), then the same lead with both ids
    let win = page({ stub: true });
    track.trackAiChatLead(lead.readLeadConfirmation({ success: true, leadId: 4821 }, "form"));
    assert.equal(win.dataLayer.length, 2);
    track.trackAiChatLead(both);
    assert.equal(win.dataLayer.length, 2, "the new id is recognised as the lead already counted");
    track.trackAiChatLead(lead.readLeadConfirmation({ lead_id: NEW_ID }, "conversation"));
    assert.equal(win.dataLayer.length, 2, "and so is a later answer that carries only the new id");
  });

  it("the new id first, then the same lead with both ids, is counted once", () => {
    const win = page({ stub: true });
    track.trackAiChatLead(lead.readLeadConfirmation({ lead_id: "lead_00000000000000000000000000000d01" }, "conversation"));
    track.trackAiChatLead(lead.readLeadConfirmation({ success: true, leadId: "5001", lead_id: "lead_00000000000000000000000000000d01" }, "form"));
    track.trackAiChatLead({ leadId: "5001", mode: "form" });
    assert.equal(win.dataLayer.length, 2);
  });

  it("two different leads are both counted, even when one was legacy", () => {
    const win = page({ stub: true });
    track.trackAiChatLead({ leadId: "5003", mode: "form", aliases: [] });
    track.trackAiChatLead({ leadId: "lead_00000000000000000000000000000d02", mode: "form", aliases: ["5004"] });
    assert.equal(win.dataLayer.length, 4);
  });

  it("the session id is cleaned the same way for the chat, the lead form and the outcome calls", () => {
    assert.equal(lead.cleanSessionId("3f2b8a52-6a41-4b5e-9c2e-0d6a1f3b7c10"), "3f2b8a52-6a41-4b5e-9c2e-0d6a1f3b7c10");
    assert.equal(lead.cleanSessionId("sess-1764000000000-abc123"), "sess-1764000000000-abc123");
    assert.equal(lead.cleanSessionId("a".repeat(8)), "a".repeat(8));
    assert.equal(lead.cleanSessionId("a".repeat(64)), "a".repeat(64));
    for (const bad of ["", "a".repeat(7), "a".repeat(65), "has space", "under_score", "x@y.com-abc", 12, null, undefined]) assert.equal(lead.cleanSessionId(bad), undefined, String(bad));
    for (const file of ["chat/route.ts", "chat/lead/route.ts", "chat/outcome/route.ts"]) {
      assert.ok(read("src/app/api/" + file).includes("cleanSessionId(body.sessionId)"), file);
    }
  });

  it("the routes pass only the parsed confirmation on, never the backend's raw fields as a confirmation", () => {
    const chatRoute = read("src/app/api/chat/route.ts");
    const leadRoute = read("src/app/api/chat/lead/route.ts");
    assert.ok(chatRoute.includes('readLeadConfirmation(result.data, "conversation")'));
    assert.ok(leadRoute.includes('readLeadConfirmation(result.data, "form")'));
    assert.ok(/\.\.\.result\.data, lead/.test(leadRoute), "the parsed value overrides any raw lead in the backend's answer");
  });

  it("the chat widget tracks engagement on open, teaser open and the first message", () => {
    const chat = read("src/components/chat/ChatWidget.tsx");
    assert.equal(chat.split('trackAiChatEngagement("ai_chat_open"').length - 1, 2, "launcher and teaser");
    assert.equal(chat.split('trackAiChatEngagement("ai_chat_start"').length - 1, 1);
  });

  it("both lead paths use the one trackAiChatLead, so they share one deduplication", () => {
    const chat = read("src/components/chat/ChatWidget.tsx");
    assert.equal(chat.split("trackAiChatLead(").length - 1, 2);
    assert.ok(!/sentLeadIds|firstSend/.test(chat));
  });
});

describe("how the chat lead deduplication survives reloads, new tabs and blocked storage", async () => {
  const lead = await import("../../src/lib/chat-lead.ts");
  const ID = "lead_00000000000000000000000000000abc";

  /** A browser: one localStorage shared by every tab, one sessionStorage per tab. */
  function browser() {
    const store = () => {
      const m = new Map();
      return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
    };
    return { local: store(), tab: () => ({ session: store() }) };
  }
  /** A tab (or a reload: the module state is fresh) in that browser. */
  let n = 0;
  async function openTab(b, { blocked = false } = {}) {
    const win = page({ stub: true });
    if (blocked) {
      for (const key of ["localStorage", "sessionStorage"]) Object.defineProperty(win, key, { get() { throw new Error("blocked"); } });
    } else {
      win.localStorage = b.local;
      win.sessionStorage = b.tab().session;
    }
    n += 1;
    return { win, track: await import("../../src/lib/analytics/track.ts?tab=" + n) };
  }

  it("a reload does not count the lead again", async () => {
    const b = browser();
    const first = await openTab(b);
    first.track.trackAiChatLead({ leadId: ID, mode: "form" });
    assert.equal(first.win.dataLayer.length, 2);
    const reloaded = await openTab(b);
    reloaded.track.trackAiChatLead({ leadId: ID, mode: "conversation" });
    assert.equal(reloaded.win.dataLayer.length, 0);
  });

  it("a second tab, or a later visit, does not count it again either", async () => {
    const b = browser();
    const one = await openTab(b);
    one.track.trackAiChatLead({ leadId: "4821", mode: "form" });
    const two = await openTab(b);
    two.track.trackAiChatLead({ leadId: ID, mode: "form", aliases: ["4821"] });
    two.track.trackAiChatLead({ leadId: "4821", mode: "form" });
    assert.equal(two.win.dataLayer.length, 0);
  });

  it("with storage blocked, it still counts once per page load", async () => {
    const t = await openTab(browser(), { blocked: true });
    t.track.trackAiChatLead({ leadId: ID, mode: "form" });
    t.track.trackAiChatLead({ leadId: ID, mode: "conversation" });
    assert.equal(t.win.dataLayer.length, 2);
  });

  it("stores only opaque ids, never details", async () => {
    const b = browser();
    const t = await openTab(b);
    t.track.trackAiChatLead({ leadId: ID, mode: "form", aliases: ["4821"] });
    const stored = JSON.parse(b.local.getItem("kc_ai_chat_leads_v3"));
    assert.deepEqual(stored.map(([id]) => id), [ID, "4821"]);
    assert.ok(stored.every(([, at]) => Number.isFinite(at)), "an id and a time, nothing else");
    assert.equal(b.local.getItem("kc_ai_chat_leads_v2"), null, "the earlier, unbounded list is removed");
  });

  it("engagement stays per tab and chat session: a new tab is a new chat", async () => {
    const b = browser();
    const one = await openTab(b);
    one.track.trackAiChatEngagement("ai_chat_open", "3f2b8a52-6a41-4b5e-9c2e-0d6a1f3b7c10");
    const reloaded = await openTab({ ...b, tab: () => ({ session: one.win.sessionStorage }) });
    reloaded.track.trackAiChatEngagement("ai_chat_open", "3f2b8a52-6a41-4b5e-9c2e-0d6a1f3b7c10");
    assert.equal(reloaded.win.dataLayer.length, 0, "the same tab session: not sent again after a reload");
    assert.ok(lead);
  });
});

describe("bounded memory, simultaneous tabs, the GA4 property and personal data", async () => {
  const lead = await import("../../src/lib/chat-lead.ts");
  const id = (n) => `lead_${n.toString(16).padStart(32, "0")}`;

  function browser() {
    const store = () => {
      const m = new Map();
      return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
    };
    return { local: store(), session: store };
  }
  /** Web Locks, one queue per name, shared by every tab of the browser. Each request waits a tick, so tabs interleave. */
  function lockManager() {
    const queues = new Map();
    return {
      request(name, callback) {
        const previous = queues.get(name) ?? Promise.resolve();
        const run = previous.then(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return callback();
        });
        queues.set(name, run.catch(() => {}));
        return run;
      },
    };
  }
  let n = 100;
  async function openTab(b, { locks } = {}) {
    const win = page({ stub: true });
    win.localStorage = b.local;
    win.sessionStorage = b.session();
    if (locks) win.navigator = { locks };
    n += 1;
    return { win, track: await import("../../src/lib/analytics/track.ts?tab=" + n) };
  }

  it("the memory expires: a lead remembered for under 14 days is not counted again, an older one is forgotten", async () => {
    const b = browser();
    const day = 24 * 60 * 60 * 1000;
    b.local.setItem("kc_ai_chat_leads_v3", JSON.stringify([[id(0xe1), Date.now() - 13 * day], [id(0xe2), Date.now() - 15 * day], [id(0xe3), Date.now() + 10 * day]]));
    const t = await openTab(b);
    for (const k of [0xe1, 0xe2, 0xe3]) await t.track.trackAiChatLead({ leadId: id(k), mode: "form" });
    const counted = t.win.dataLayer.filter((c) => c[1] === "ai_chat_submission").map((c) => c[2].lead_id);
    assert.deepEqual(counted, [id(0xe2), id(0xe3)], "expired and implausible (future) entries do not suppress a lead");
    const kept = JSON.parse(b.local.getItem("kc_ai_chat_leads_v3")).map(([k]) => k);
    assert.ok(kept.includes(id(0xe1)) && kept.includes(id(0xe2)));
  });

  it("the memory holds at most 50 ids, oldest first out", async () => {
    const b = browser();
    const t = await openTab(b);
    for (let k = 1; k <= 60; k += 1) await t.track.trackAiChatLead({ leadId: id(0x1000 + k), mode: "form" });
    const kept = JSON.parse(b.local.getItem("kc_ai_chat_leads_v3")).map(([k]) => k);
    assert.equal(kept.length, 50);
    assert.equal(kept[0], id(0x1000 + 11));
    assert.equal(kept.at(-1), id(0x1000 + 60));
    assert.equal(t.track.LEAD_MEMORY_MAX, 50);
    assert.equal(t.track.LEAD_MEMORY_TTL_MS, 14 * 24 * 60 * 60 * 1000);
  });

  it("two tabs confirming the same lead at the same moment count it once", async () => {
    const b = browser();
    const locks = lockManager();
    const one = await openTab(b, { locks });
    const two = await openTab(b, { locks });
    const three = await openTab(b, { locks });
    await Promise.all([
      one.track.trackAiChatLead({ leadId: id(0xf1), mode: "conversation" }),
      two.track.trackAiChatLead({ leadId: id(0xf1), mode: "form", aliases: ["5101"] }),
      three.track.trackAiChatLead({ leadId: "5101", mode: "form" }),
    ]);
    const all = [one, two, three].flatMap((t) => t.win.dataLayer);
    assert.equal(all.length, 2, "one lead: ai_chat_submission and generate_lead, from exactly one tab");
    assert.deepEqual(all.map((c) => c[1]), ["ai_chat_submission", "generate_lead"]);
  });

  it("two tabs confirming different leads at the same moment count both", async () => {
    const b = browser();
    const locks = lockManager();
    const one = await openTab(b, { locks });
    const two = await openTab(b, { locks });
    await Promise.all([one.track.trackAiChatLead({ leadId: id(0xf2), mode: "form" }), two.track.trackAiChatLead({ leadId: id(0xf3), mode: "form" })]);
    assert.equal(one.win.dataLayer.length + two.win.dataLayer.length, 4);
  });

  it("if a lock cannot be taken, the lead is still counted once", async () => {
    const b = browser();
    const t = await openTab(b, { locks: { request: () => Promise.reject(new Error("insecure context")) } });
    await t.track.trackAiChatLead({ leadId: id(0xf4), mode: "form" });
    await t.track.trackAiChatLead({ leadId: id(0xf4), mode: "form" });
    assert.equal(t.win.dataLayer.length, 2);
  });

  it("all four chat events go to the Kosick GA4 property, G-XPYR1CEF3E, and carry no personal data", async () => {
    const b = browser();
    const t = await openTab(b);
    t.track.trackAiChatEngagement("ai_chat_open", "3f2b8a52-6a41-4b5e-9c2e-0d6a1f3b7c10");
    t.track.trackAiChatEngagement("ai_chat_start", "3f2b8a52-6a41-4b5e-9c2e-0d6a1f3b7c10");
    await t.track.trackAiChatLead({ leadId: id(0xf5), mode: "conversation" });
    const names = t.win.dataLayer.map((c) => c[1]);
    assert.deepEqual(names, ["ai_chat_open", "ai_chat_start", "ai_chat_submission", "generate_lead"]);
    for (const command of t.win.dataLayer) {
      assert.equal(command[0], "event");
      assert.equal(command[2].send_to, "G-XPYR1CEF3E", command[1]);
      for (const value of Object.values(command[2])) {
        assert.equal(typeof value, "string");
        assert.ok(!/@|\s|\+?\d[\d\s().-]{8,}/.test(value.replace(id(0xf5), "")) || value === "Kosick AI Chat Lead Form" , "no email, phone number or free text: " + value);
      }
    }
    assert.ok(!process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID, "the test runs on the default property, not an override");
  });

  it("nothing from the visitor can reach analytics: the chat code never passes details to a tracking call", () => {
    const chat = read("src/components/chat/ChatWidget.tsx");
    const calls = [...chat.matchAll(/track(?:AiChatLead|AiChatEngagement)\(([^)]*)\)/g)].map((m) => m[1]);
    assert.equal(calls.length, 5);
    for (const call of calls) assert.ok(!/name|email|phone|message|transcript|input|business/i.test(call), call);
  });

  it("an explicit lead_captured false never tracks, even with a valid lead_id beside it", () => {
    const win = page({ stub: true });
    assert.equal(lead.readLeadConfirmation({ lead_captured: false, lead_id: id(0xf6) }, "form"), null);
    assert.equal(win.dataLayer.length, 0);
  });

  it("legacy structured form responses still confirm: a JSON integer leadId with success", () => {
    assert.deepEqual(lead.readLeadConfirmation({ success: true, leadId: 7331 }, "form"), { confirmed: true, leadId: "7331", mode: "form", aliases: [] });
  });

  it("the GA4 id can only come from the site's own setting", () => {
    const config = read("src/lib/analytics/config.ts");
    assert.ok(config.includes('KOSICK_GA4_ID = "G-XPYR1CEF3E"'));
    assert.equal((read("src/lib/analytics/track.ts").match(/send_to/g) || []).length, 3, "every send_to in the tracker comes from getGa4Id()");
    assert.ok(!/send_to: ["']/.test(read("src/lib/analytics/track.ts")), "never a hard-coded property");
  });
});
