// Property tests: rules that must hold for any input, checked by fast-check
// over random stories, reading histories and titles. A failure shrinks to the
// smallest input that still breaks the rule.

import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkRateLimit } from "@/lib/hn-rate-limit";
import { extractDomain, extractKeywords, rankCandidates } from "@/lib/ranking";
import { asset, BASE_PATH, fitTitle } from "@/lib/site";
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

  it("returns every story exactly once, for any reading history", () => {
    vi.useFakeTimers({ now: NOW });
    fc.assert(
      fc.property(stories, fc.array(event, { maxLength: 60 }), (list, evs) => {
        expect(ids(rankCandidates(list, evs))).toEqual(ids(list));
      })
    );
  });

  it("is deterministic for a fixed clock", () => {
    vi.useFakeTimers({ now: NOW });
    fc.assert(
      fc.property(stories, fc.array(event, { maxLength: 30 }), (list, evs) => {
        const first = rankCandidates(list, evs).map((s) => s.id);
        const second = rankCandidates(list, evs).map((s) => s.id);
        expect(second).toEqual(first);
      })
    );
  });

  it("does not depend on the order the feed arrived in, without history", () => {
    vi.useFakeTimers({ now: NOW });
    fc.assert(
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
  it("extractDomain", () => {
    fc.assert(
      fc.property(fc.option(fc.string(), { nil: null }), (url) => {
        extractDomain(url);
      })
    );
    fc.assert(
      fc.property(fc.webUrl(), (url) => {
        const domain = extractDomain(url);
        expect(domain?.startsWith("www.")).not.toBe(true);
      })
    );
  });

  it("extractKeywords keeps only lowercase words of 3+ characters", () => {
    fc.assert(
      fc.property(fc.string(), (title) => {
        for (const word of extractKeywords(title)) {
          expect(word).toMatch(/^[a-z0-9]{3,}$/);
        }
      })
    );
  });

  it("classifyTopics always returns at least one topic", () => {
    fc.assert(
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
  it("does not cut an emoji in half at the limit", () => {
    const fitted = fitTitle(`${"a".repeat(53)}${"😀".repeat(5)}`);
    expect(hasLoneSurrogate(fitted)).toBe(false);
    expect(fitted).toBe(`${"a".repeat(53)}…`);
  });

  it("fits the budget and never splits a character", () => {
    fc.assert(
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
  it("prefixes the base path exactly once", () => {
    fc.assert(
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

  // Model: a list of accepted times per key; a call is allowed when fewer
  // than the limit fall inside the last minute.
  it("matches a sliding one-minute window for any sequence of calls", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            advance: fc.integer({ max: 20_000, min: 0 }),
            type: fc.constantFrom<"read" | "write">("read", "write"),
          }),
          { maxLength: 120 }
        ),
        fc.uuid(),
        (calls, session) => {
          vi.useFakeTimers({ now: NOW });
          const accepted: Record<string, number[]> = { read: [], write: [] };
          for (const { advance, type } of calls) {
            vi.advanceTimersByTime(advance);
            const now = Date.now();
            const limit = type === "write" ? 10 : 30;
            const live = accepted[type].filter((t) => t > now - 60_000);
            const result = checkRateLimit(session, type);
            expect(result.allowed).toBe(live.length < limit);
            if (result.allowed) {
              accepted[type] = [...live, now];
            } else {
              expect(result.retryAfterMs).toBe(live[0] + 60_000 - now);
              expect(result.retryAfterMs).toBeGreaterThan(0);
            }
          }
          vi.useRealTimers();
        }
      )
    );
  });
});
