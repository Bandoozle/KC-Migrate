/** Email address checks shared by the form API and its tests. No imports: it also runs in plain Node. */

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{2,59})$/;

/**
 * A plain ASCII mailbox at a domain with a TLD. Quoted local parts, comments, IP literals,
 * consecutive or edge dots and markup characters are rejected: mail providers refuse them or
 * no real visitor has one.
 */
export function isValidEmail(value: string): boolean {
  if (value.length > 254) return false;
  const parts = value.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length <= 64 && LOCAL.test(local) && DOMAIN.test(domain);
}

/**
 * The mailbox an address delivers to, for duplicate detection and limits only: Gmail ignores dots
 * and anything after "+", and googlemail.com is the same service. Never store or send to this.
 */
export function canonicalEmail(value: string): string {
  const lower = value.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  const local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (at < 1 || (domain !== "gmail.com" && domain !== "googlemail.com")) return lower;
  const mailbox = local.split("+")[0].replace(/\./g, "");
  return mailbox ? `${mailbox}@gmail.com` : lower;
}
