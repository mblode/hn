const WINDOW_MS = 60_000;
const LIMITS = { read: 30, write: 10 } as const;

type Bucket = keyof typeof LIMITS;

// key → accepted request times inside the window, oldest first.
const buckets = new Map<string, number[]>();
let lastSweep = 0;

function live(key: string, now: number): number[] {
  const cutoff = now - WINDOW_MS;
  return (buckets.get(key) ?? []).filter((t) => t > cutoff);
}

// Lazy sweep, at most once a window: drop every key with no request left in
// it, so one entry per client IP or session can't pile up for good.
function sweep(now: number): void {
  // A clock that moved back (NTP) must not stall the sweep for good.
  if (now >= lastSweep && now - lastSweep < WINDOW_MS) {
    return;
  }
  lastSweep = now;
  for (const key of buckets.keys()) {
    if (live(key, now).length === 0) {
      buckets.delete(key);
    }
  }
}

/**
 * Takes one slot from each named bucket of `sessionKey`, or none: if any of
 * them is full the request is refused and no bucket is charged.
 */
export function checkRateLimit(
  sessionKey: string,
  ...types: [Bucket, ...Bucket[]]
): { allowed: boolean; retryAfterMs?: number } {
  const now = Date.now();
  sweep(now);

  const checked = types.map((type) => {
    const key = `${sessionKey}:${type}`;
    return { key, timestamps: live(key, now), type };
  });

  let retryAfterMs = 0;
  for (const { timestamps, type } of checked) {
    if (timestamps.length >= LIMITS[type]) {
      const oldest = timestamps[0] ?? now;
      retryAfterMs = Math.max(retryAfterMs, oldest + WINDOW_MS - now);
    }
  }
  if (retryAfterMs > 0) {
    return { allowed: false, retryAfterMs };
  }

  for (const { key, timestamps } of checked) {
    timestamps.push(now);
    buckets.set(key, timestamps);
  }
  return { allowed: true };
}

/** How many keys the limiter holds; for tests of the sweep. */
export function rateLimitEntryCount(): number {
  return buckets.size;
}

/**
 * The client's IP for per-client limits. Vercel sets `x-real-ip` and
 * overwrites `x-forwarded-for` with the real client first, so neither can be
 * spoofed there. Anywhere without them (local dev) shares one bucket.
 */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0];
  return (
    request.headers.get("x-real-ip")?.trim() || forwarded?.trim() || "unknown"
  );
}
