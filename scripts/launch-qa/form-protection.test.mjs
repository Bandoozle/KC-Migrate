/**
 * Address rules and the browser's security token handling (src/lib/forms/). The API itself is
 * covered by forms-mock.mjs. No network.
 *
 *   npm run test:form-protection
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { canonicalEmail, isValidEmail } = await import("../../src/lib/forms/email-address.ts");
const { createTokenGate, TOKEN_MAX_AGE_MS } = await import("../../src/lib/forms/turnstile-gate.ts");

describe("email validation", () => {
  it("accepts ordinary addresses", () => {
    for (const email of [
      "a@b.co", "info@kosick.com", "first.last+tag@sub.example.co.uk", "o'brien@example.ie",
      "kell.iw.ar.ren9.5@gmail.com", "x_y-z@my-company.marketing", "a@xn--bcher-kva.example", "A@EXAMPLE.COM",
    ]) assert.ok(isValidEmail(email), email);
  });
  it("rejects malformed addresses", () => {
    for (const email of [
      "", "plain", "a@b", "a@@b.com", "a@b@c.com", "@b.com", "a@", "x<y>@example.com", '"a"@example.com',
      "a b@example.com", ".a@example.com", "a.@example.com", "a..b@example.com", "a@-b.com", "a@b-.com",
      "a@b..com", "a@b.c", "a@b.123", "a@[127.0.0.1]", "a,b@example.com", "a@example.com>",
      `${"a".repeat(65)}@example.com`, `a@${"b".repeat(64)}.com`, `a@${"abcdefgh.".repeat(30)}com`,
    ]) assert.ok(!isValidEmail(email), email);
  });
});

describe("canonical mailbox", () => {
  it("folds Gmail dots, plus tags, case and googlemail.com", () => {
    for (const email of ["JohnDoe@gmail.com", "john.doe@gmail.com", "j.o.h.n.d.o.e+x@googlemail.com", " johndoe@GMAIL.com "]) {
      assert.equal(canonicalEmail(email), "johndoe@gmail.com", email);
    }
  });
  it("leaves other providers' dots and tags alone", () => {
    assert.equal(canonicalEmail("John.Doe+x@Example.com"), "john.doe+x@example.com");
  });
});

describe("Turnstile token gate", () => {
  it("returns a held token at once, and waits for the first one", async () => {
    const gate = createTokenGate();
    const waiting = gate.wait(1000);
    gate.set("t1");
    assert.equal(await waiting, "t1");
    assert.equal(await gate.wait(1000), "t1");
  });
  it("gives up after the timeout, on a widget error, and after a reset", async () => {
    const gate = createTokenGate();
    assert.equal(await gate.wait(10), "");
    const waiting = gate.wait(1000);
    gate.fail();
    assert.equal(await waiting, "");
    gate.set("used");
    gate.clear();
    assert.equal(await gate.wait(10), "");
  });
  it("never hands out an expired token; asks for a new one", async () => {
    let time = 0;
    const gate = createTokenGate(() => time);
    gate.set("old");
    time = TOKEN_MAX_AGE_MS + 1;
    let resets = 0;
    const token = await gate.wait(1000, () => {
      resets += 1;
      gate.set("fresh");
    });
    assert.deepEqual([token, resets], ["fresh", 1]);
  });
});
