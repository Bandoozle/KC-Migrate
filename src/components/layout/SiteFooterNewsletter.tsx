"use client";

import { type FormEvent, useState } from "react";
import { SECURITY_CHECK_MESSAGE, useFormGuard } from "@/components/forms/useFormGuard";
import { FORM_NAMES, trackFormSuccess } from "@/lib/analytics/track";
import { SITE_FOOTER_NEWSLETTER } from "./site-footer-data";
import styles from "./SiteFooter.module.css";

export function SiteFooterNewsletter() {
  const [status, setStatus] = useState<"idle" | "submitting" | "success" | "error">(
    "idle",
  );
  const [errorMessage, setErrorMessage] = useState("");
  const { placeholder, submitLabel } = SITE_FOOTER_NEWSLETTER;
  const guard = useFormGuard("newsletter");

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status === "submitting") return;
    const formEl = event.currentTarget;
    setStatus("submitting");

    const data = new FormData(formEl);
    data.set("formKey", "newsletter");
    let message = "Something went wrong. Please try again.";

    try {
      if (!(await guard.stamp(data))) {
        setErrorMessage(SECURITY_CHECK_MESSAGE);
        setStatus("error");
        return;
      }
      const response = await fetch("/api/contact-form/", {
        method: "POST",
        body: data,
      });
      const result = (await response.json().catch(() => null)) as
        | { ok?: boolean; error?: string; fields?: { email?: string } }
        | null;
      if (!response.ok || !result?.ok) {
        message = result?.fields?.email || result?.error || message;
        throw new Error("Newsletter submit failed");
      }
      guard.succeeded();
      trackFormSuccess(FORM_NAMES.newsletter, { email: String(data.get("field3d8246-7e") || "") });
      formEl.reset();
      setStatus("success");
    } catch {
      guard.failed();
      setErrorMessage(message);
      setStatus("error");
    }
  }

  return (
    <form className={styles.newsletterForm} onSubmit={onSubmit} noValidate>
      <input type="hidden" name="formKey" value="newsletter" />
      {/* Bots fill every field; the API rejects any submission with this one set */}
      <div className={styles.srOnly} aria-hidden="true">
        <label htmlFor="footer-newsletter-hp">Company website</label>
        <input id="footer-newsletter-hp" name="_kosick_hp" type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
      </div>
      <div className={styles.newsletterRow}>
        <label className={styles.srOnly} htmlFor="footer-newsletter-email">
          Email
        </label>
        <input
          id="footer-newsletter-email"
          name="field3d8246-7e"
          type="email"
          required
          autoComplete="email"
          placeholder={placeholder}
          className={styles.newsletterInput}
          disabled={status === "submitting"}
          aria-invalid={status === "error"}
        />
        <button
          type="submit"
          className={styles.newsletterButton}
          disabled={status === "submitting"}
        >
          {status === "submitting" ? "…" : submitLabel}
        </button>
      </div>
      {guard.challenge}
      {status === "success" ? (
        <p className={styles.newsletterStatus} role="status">
          Thanks, you&rsquo;re on the list.
        </p>
      ) : null}
      {status === "error" ? (
        <p className={styles.newsletterStatus} role="alert">
          {errorMessage}
        </p>
      ) : null}
    </form>
  );
}
