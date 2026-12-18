// Property tests: rules that must hold for any input, checked by fast-check
// over random stories, reading histories and titles. A failure shrinks to the
// smallest input that still breaks the rule.

import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkRateLimit, rateLimitEntryCount } from "@/lib/hn-rate-limit";
import { extractDomain, extractKeywords, rankCandidates } from "@/lib/ranking";
import { asset, BASE_PATH, fitTitle } from "@/lib/site";
import { safeStoryUrl } from "@/lib/story-url";
import { classifyTopics } from "@/lib/topics";
import type { CandidateStory, EventType, UserEvent } from "@/lib/types";

const NOW = Date.UTC(2026, 0, 1);

const story = fc.record({
  by: fc.constantFrom("alice", "bob", "carol", "dave", ""),
  descendants: fc.nat(500),
  id: fc.integer({ max: 50, min: 1 }),
  score: fc.integer({ max: 5000, min: 0 }),
  time: fc.nat(),
  title: fc.string({ maxLength: 80 }),
  url: fc.option(
    fc.constantFrom(
      "https://github.com/x",
      "https://www.github.com/y",
      "https://arxiv.org/abs/1",
      "https://example.com/z",
      "not a url"
    ),
    { nil: null }
  ),
});

// Distinct ids, as every feed is after deduplication.
const stories = fc.uniqueArray(story, {
  maxLength: 40,
  selector: (s) => s.id,
});

const eventType = fc.constantFrom<EventType>(
  "like",
  "comment_like",
  "skip",
  "dwell",
  "click",
  "navigate",
  "bookmark",
  "comment_bookmark"
);

const event: fc.Arbitrary<UserEvent> = fc.record(
  {
    by: fc.constantFrom("alice", "bob", "zed"),
    domain: fc.constantFrom("github.com", "arxiv.org", "nyt.com"),
    dwellMs: fc.integer({ max: 60_000, min: 0 }),
    postId: fc.integer({ max: 60, min: 1 }),
    score: fc.integer({ max: 5000, min: 0 }),
    // Up to a week in the past, as stored reading history is.
    timestamp: fc.integer({ max: NOW, min: NOW - 7 * 24 * 3_600_000 }),
    title: fc.string({ maxLength: 60 }),
    topics: fc.array(fc.constantFrom("ai-ml", "security", "other")),
    type: eventType,
  },
  { requiredKeys: ["postId", "score", "timestamp", "type"] }
);

const ids = (list: CandidateStory[]) => list.map((s) => s.id).toSorted();

describe("rankCandidates", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns every story exactly once, for any reading history", async () => {
    vi.useFakeTimers({ now: NOW });
    await fc.assert(
      fc.property(stories, fc.array(event, { maxLength: 60 }), (list, evs) => {
        expect(ids(rankCandidates(list, evs))).toEqual(ids(list));
      })
    );
  });

  it("is deterministic for a fixed clock", async () => {
    vi.useFakeTimers({ now: NOW });
    await fc.assert(
      fc.property(stories, fc.array(event, { maxLength: 30 }), (list, evs) => {
        const first = rankCandidates(list, evs).map((s) => s.id);
        const second = rankCandidates(list, evs).map((s) => s.id);
        expect(second).toEqual(first);
      })
    );
  });

  it("does not depend on the order the feed arrived in, without history", async () => {
    vi.useFakeTimers({ now: NOW });
    await fc.assert(
      fc.property(
        fc.uniqueArray(story, {
          maxLength: 20,
          selector: (s) => s.score,
        }),
        (list) => {
          const forward = rankCandidates(list, []).map((s) => s.id);
          const backward = rankCandidates(list.toReversed(), []).map(
            (s) => s.id
          );
          expect(backward).toEqual(forward);
        }
      )
    );
  });
});

describe("text helpers never throw", () => {
  it("extractDomain", async () => {
    await fc.assert(
      fc.property(fc.option(fc.string(), { nil: null }), (url) => {
        extractDomain(url);
      })
    );
    await fc.assert(
      fc.property(fc.webUrl(), (url) => {
        const domain = extractDomain(url);
        expect(domain?.startsWith("www.")).not.toBe(true);
      })
    );
  });

  it("extractKeywords keeps only lowercase words of 3+ characters", async () => {
    await fc.assert(
      fc.property(fc.string(), (title) => {
        for (const word of extractKeywords(title)) {
          expect(word).toMatch(/^[a-z0-9]{3,}$/);
        }
      })
    );
  });

  it("classifyTopics always returns at least one topic", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.option(fc.domain()), (title, domain) => {
        expect(
          classifyTopics(title, domain ?? undefined).length
        ).toBeGreaterThan(0);
      })
    );
  });
});

const hasLoneSurrogate = (value: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    value
  );

describe("fitTitle", () => {
  it("does not cut an emoji in half at the limit", async () => {
    const fitted = fitTitle(`${"a".repeat(53)}${"😀".repeat(5)}`);
    expect(hasLoneSurrogate(fitted)).toBe(false);
    expect(fitted).toBe(`${"a".repeat(53)}…`);
  });

  it("fits the budget and never splits a character", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 200, unit: "grapheme" }),
          // Emoji and spaces mixed in, so cuts land inside surrogate pairs.
          fc
            .array(fc.constantFrom("a", "a", "a", " ", "😀", "日本"), {
              maxLength: 80,
            })
            .map((parts) => parts.join(""))
        ),
        (title) => {
          const fitted = fitTitle(title);
          expect(fitted.length).toBeLessThanOrEqual(55);
          expect(hasLoneSurrogate(fitted)).toBe(false);
          if (title.length <= 55) {
            expect(fitted).toBe(title);
          }
        }
      )
    );
  });
});

describe("asset", () => {
  it("prefixes the base path exactly once", async () => {
    await fc.assert(
      fc.property(fc.webPath(), (path) => {
        const value = asset(path.startsWith("/") ? path : `/${path}`);
        expect(value.startsWith(BASE_PATH)).toBe(true);
        expect(value.startsWith(`${BASE_PATH}${BASE_PATH}/`)).toBe(false);
      })
    );
  });
});

describe("checkRateLimit", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  type Bucket = "read" | "write";
  const LIMIT = { read: 30, write: 10 };
  const WINDOW = 60_000;
  // The limiter's state is module-wide, so each run starts well after the
  // last one ended: earlier runs' entries are all stale by then.
  let clock = NOW;

  // Model: accepted times per key and bucket. A call is allowed when every
  // bucket it names has fewer than its limit in the last minute, and then
  // charges each of them; a refused call charges none. Keys with nothing in
  // the last two windows must have been swept.
  it("matches an all-or-nothing sliding window, and forgets idle keys", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            // Mostly bursts, so the limits are actually reached.
            advance: fc.oneof(
              { arbitrary: fc.integer({ max: 300, min: 0 }), weight: 4 },
              { arbitrary: fc.integer({ max: 30_000, min: 0 }), weight: 1 }
            ),
            key: fc.constantFrom("a", "b", "c"),
            types: fc.constantFrom<[Bucket, ...Bucket[]]>(
              ["read"],
              ["write"],
              ["write", "read"]
            ),
          }),
          { maxLength: 150, minLength: 40 }
        ),
        fc.uuid(),
        (calls, run) => {
          vi.useFakeTimers({ now: clock });
          const accepted = new Map<string, number[]>();
          for (const { advance, key, types } of calls) {
            vi.advanceTimersByTime(advance);
            const now = Date.now();
            const session = `${run}:${key}`;
            const liveOf = (type: Bucket) =>
              (accepted.get(`${session}:${type}`) ?? []).filter(
                (t) => t > now - WINDOW
              );
            const full = types.filter((t) => liveOf(t).length >= LIMIT[t]);

            const result = checkRateLimit(session, ...types);
            expect(result.allowed).toBe(full.length === 0);
            if (result.allowed) {
              for (const type of types) {
                accepted.set(`${session}:${type}`, [...liveOf(type), now]);
              }
            } else {
              const waits = full.map((t) => (liveOf(t)[0] ?? 0) + WINDOW - now);
              expect(result.retryAfterMs).toBe(Math.max(...waits));
              expect(result.retryAfterMs).toBeGreaterThan(0);
            }

            const recent = [...accepted.values()].filter((times) =>
              times.some((t) => t > now - 2 * WINDOW)
            ).length;
            expect(rateLimitEntryCount()).toBeLessThanOrEqual(recent);
          }
          clock = Date.now() + 10 * WINDOW;
          vi.useRealTimers();
        }
      )
    );
  });
});

describe("safeStoryUrl", () => {
  it("passes only http(s) links, unchanged", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.webUrl(),
          fc.string(),
          fc.constantFrom(
            ["javascript", "alert(1)"].join(":"),
            "data:,x",
            "//evil.example"
          )
        ),
        (url) => {
          const safe = safeStoryUrl(url);
          expect(safe === null || safe === url).toBe(true);
          expect(safe !== null).toBe(/^https?:\/\//.test(url));
        }
      )
    );
  });
});
