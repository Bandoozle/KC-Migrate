# Kosick Chat Lead Handoff (WordPress plugin)

Kosick only: install it on `staging.kosick.com`, never on a client site.

It lets the kosick.com website send AI Chat Assistant lead emails itself, through Supabase and Resend, without WordPress also sending them. For a chat or lead request that carries the shared secret, it stands the plugin's own "New chat lead" email down. Every other request, and every other email, is left alone. Deactivating it restores WordPress's own lead emails at once.

Install, test and roll back with [docs/CHAT_LEAD_EMAILS.md](../../docs/CHAT_LEAD_EMAILS.md). Tests: `php scripts/launch-qa/kc-lead-handoff.test.php`.
