# GTM setup for the lead tracking contract

Status: **prepared, not published.** Nothing here has been changed in Tag Manager or deployed. The website code (`src/lib/analytics/track.ts`) must be deployed **together with** the Tag Manager publish below, in either order, because each half is harmless without the other (see "Order and safety").

Container: `GTM-K4QK6SP` (live version 13). GA4 property: `G-XPYR1CEF3E`. Ads conversion tags are **not** touched.

## What the website now sends

| Action | Sent by | Event | Parameters |
| --- | --- | --- | --- |
| Contact form accepted by the server | the site, dataLayer | `kosick_contact_lead` | `form_name`, `kb_form_id`, `lead_type=form`, `lead_id`, `transaction_id`, `lead_email`, `lead_phone` |
| AI chat lead saved | the site, gtag | `ai_chat_submission` **and** `generate_lead` | both: `form_name`, `lead_type=ai_chat`, `lead_id` |
| Phone / email click | GTM link-click triggers (unchanged) | `phone_click`, `email_click` | optional `lead_type` (step 6) |
| Newsletter | the site, dataLayer | `kosick_newsletter_signup` | not a lead; never sends `generate_lead` |

The contact form still fires only after the API returns `ok`; a submission id is sent once even if the handler runs twice.

## Steps in Tag Manager (do these in one workspace, one publish)

1. Open tagmanager.google.com → **KC Communications** container `GTM-K4QK6SP` → Workspace. Check that the workspace has **no other pending changes**; if it does, start a new workspace.
2. **Variables → New → Data Layer Variable**, three times (Version 2, default value empty):
   - `DLV - form_name`, Data Layer Variable Name `form_name`
   - `DLV - lead_id`, name `lead_id`
   - `DLV - kb_form_id`, name `kb_form_id` (skip if one already exists)
3. **Tags → New: GA4 Event** named `GA4 - form_submission`
   - Configuration tag / Measurement ID: the same as the existing `generate_lead` tag (`G-XPYR1CEF3E`)
   - Event Name: `form_submission`
   - Event Parameters: `form_name` = `{{DLV - form_name}}`, `form_id` = `{{DLV - kb_form_id}}`, `lead_type` = `form`, `lead_id` = `{{DLV - lead_id}}`
   - Trigger: the **same** trigger the existing `generate_lead` tag uses (Custom Event `kosick_contact_lead`)
   - Tag firing options: **Once per event**
4. **Edit the existing GA4 Event tag `generate_lead`** (tag #5). Add Event Parameters: `lead_type` = `form`, `form_name` = `{{DLV - form_name}}`. Change nothing else, in particular not its trigger. This is required: without `lead_type`, KC Analytics would count each form once as `form_submission` and once as an unclassified `generate_lead`.
5. **Leave alone:** the Google Ads conversion tag (`a619COGS…`, once per page), Enhanced Conversions variables, the link-click triggers, the Rule 1 trigger.
6. *Optional.* On the existing `phone_click` and `email_click` GA4 tags add parameter `lead_type` = `phone` / `email`. Reports already classify them by name; this only helps properties that read `lead_type`.
7. In GA4 (Admin → Data display → Custom definitions) confirm `lead_type` is registered (event scope). It is on this property. **Do not register `lead_id`** (every value is unique and would exhaust the cardinality limit). Registering `form_name` is optional (only a few values). **Do not** mark `form_submission` as a key event: `generate_lead` already is, and a second key event would double the key-event count.

## Preview before publishing

1. Click **Preview** in Tag Manager and open `https://www.kosick.com` (or the deployed preview) in the Tag Assistant window.
2. Submit the contact form with real test details. In the summary expect, on the `kosick_contact_lead` event: `GA4 - form_submission` **fired once**, `generate_lead` **fired once**, the Ads conversion **fired once** (unchanged). Open each GA4 tag and check the parameters above, with `lead_type=form`.
3. Submit the form with a required field missing: **nothing** from this list fires.
4. Open the chat, finish the lead form: two GA4 events, `ai_chat_submission` and `generate_lead`, both with `lead_type=ai_chat`. Neither the Ads conversion nor `form_submission` fires.
5. Click a phone link and an email link: one `phone_click` / `email_click` each.
6. Submit the newsletter: only `kosick_newsletter_signup`; no `generate_lead`, no `form_submission`.
7. In GA4 → Admin → DebugView confirm the same events arrive with their parameters.

## Order and safety

- Website deployed first: the form events carry the new fields, but the old container ignores them, so nothing changes in GA4 except that chat leads are now classified. Safe.
- Container published first: `form_submission` and the tagged `generate_lead` fire without `lead_id` (empty), the form counts correctly. Safe.
- Either order is fine; publishing both within the same day keeps reports clean. Historical `generate_lead` events recorded before this change stay in "Other lead events" in KC Analytics (they cannot be proven to be forms), and reports covering the change show both.

## Rollback

Tag Manager → Versions → version 13 → **Publish**. The site code is backwards compatible with it. For the site, revert the deploy; the contact form and Ads conversion do not depend on the new fields.

## After publishing

In KC Analytics → Clients → Kosick → Connections, **Lead tracking health** should show Form submissions as **Recorded** from `form_submission`, no unclassified `generate_lead` warning for new data, and AI chat leads recorded from `ai_chat_submission`.
