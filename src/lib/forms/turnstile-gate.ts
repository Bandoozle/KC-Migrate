/**
 * Holds the current Turnstile token in the browser, so a submit can wait for one and never sends
 * an expired one. No imports: it also runs in plain Node for tests.
 */

/** Tokens last 300 seconds; stop using one a little before that. */
export const TOKEN_MAX_AGE_MS = 290_000;

export function createTokenGate(now: () => number = Date.now) {
  let token = "";
  let issuedAt = 0;
  let waiters: ((token: string) => void)[] = [];

  const release = (value: string) => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve(value);
  };
  const clear = () => {
    token = "";
  };

  return {
    set(value: string) {
      token = value;
      issuedAt = now();
      release(value);
    },
    clear,
    /** The widget errored or could not load: stop waiting. */
    fail() {
      clear();
      release("");
    },
    /**
     * The token, waiting up to `timeoutMs` for one; "" if none arrives. `onStale` is called when
     * the held token is too old (a laptop that slept), so the widget can issue another.
     */
    wait(timeoutMs: number, onStale?: () => void): Promise<string> {
      if (token && now() - issuedAt < TOKEN_MAX_AGE_MS) return Promise.resolve(token);
      const stale = Boolean(token);
      clear();
      return new Promise((resolve) => {
        const timer = setTimeout(() => done(""), timeoutMs);
        const done = (value: string) => {
          clearTimeout(timer);
          resolve(value);
        };
        waiters.push(done);
        if (stale) onStale?.();
      });
    },
  };
}
