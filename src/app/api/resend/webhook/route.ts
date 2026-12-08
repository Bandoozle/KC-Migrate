import { NextResponse } from "next/server";
import { recordDeliveryEvent } from "@/lib/chat-leads/notify";
import { resendWebhookSecret } from "@/lib/forms/config";
import { verifySvixSignature } from "@/lib/resend-webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Delivery outcomes (delivered, delayed, bounced, complained) for AI chat lead emails, recorded
 * on the lead in Supabase. Set up in Resend → Webhooks with this URL and RESEND_WEBHOOK_SECRET.
 * Events for other emails (the contact form's) are acknowledged and ignored.
 */
export async function POST(request: Request) {
  const secret = resendWebhookSecret();
  if (!secret) return NextResponse.json({ ok: false, error: "Not configured." }, { status: 503 });

  const body = await request.text();
  const valid = verifySvixSignature(
    secret,
    request.headers.get("svix-id") || "",
    request.headers.get("svix-timestamp") || "",
    request.headers.get("svix-signature") || "",
    body,
  );
  if (!valid) return NextResponse.json({ ok: false, error: "Invalid signature." }, { status: 401 });

  let event: { type?: unknown; data?: { email_id?: unknown } };
  try {
    event = JSON.parse(body);
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON." }, { status: 400 });
  }
  const type = typeof event.type === "string" ? event.type : "";
  const emailId = typeof event.data?.email_id === "string" ? event.data.email_id : "";
  const outcome = await recordDeliveryEvent(type, emailId);
  // A database error asks Resend to retry the event later; anything else is done
  if (outcome === "error") return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true, outcome });
}
