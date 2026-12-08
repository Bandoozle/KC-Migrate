import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { cronSecret, deploymentEnvironment } from "@/lib/forms/config";
import { retryChatLeadNotifications } from "@/lib/chat-leads/notify";
import { retryPendingDeliveries } from "@/lib/forms/submit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(request: Request, secret: string): boolean {
  const given = Buffer.from(request.headers.get("authorization") || "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Re-sends failed form notifications, re-relays submissions WordPress did not
 * accept, and sends AI chat lead emails still owed. Called every 10 minutes by Supabase pg_cron (supabase/schedule-form-email-retry.sql)
 * or a Vercel cron job, with `Authorization: Bearer <CRON_SECRET>`.
 */
export async function GET(request: Request) {
  const secret = cronSecret();
  if (!secret) return NextResponse.json({ ok: false, error: "Not configured." }, { status: 503 });
  if (!authorized(request, secret)) {
    return NextResponse.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  }
  // Preview deployments share production's Supabase database: a Preview must never re-send or
  // re-relay production's contact and newsletter submissions. pg_cron calls production only.
  const forms =
    deploymentEnvironment() === "preview"
      ? { skipped: "Contact and newsletter retries run in production only." }
      : await retryPendingDeliveries();
  // AI chat lead emails (src/lib/chat-leads/); a no-op while CHAT_LEADS_EMAIL is off
  const chatLeads = await retryChatLeadNotifications().catch((error) => {
    console.error(`[chat-leads] retry failed: ${error instanceof Error ? error.message : "unknown"}`);
    return null;
  });
  return NextResponse.json({ ok: true, ...forms, chatLeads });
}
