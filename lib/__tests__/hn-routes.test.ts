// Integration tests for the HN write routes: the real route handler and the
// real scraper, with the session and Hacker News itself replaced by fakes.

import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/hn-session", () => ({
  getHnSession: () => Promise.resolve("alice&hash"),
  setHnSession: vi.fn(),
}));

const { POST: vote } = await import("@/app/api/hn/vote/route");
const { POST: comment } = await import("@/app/api/hn/comment/route");
const { POST: login } = await import("@/app/api/hn/login/route");
const { checkRateLimit } = await import("@/lib/hn-rate-limit");
const { hnFetchAuthTokens, hnPostComment, hnSubmitStory } =
  await import("@/lib/hn-scraper");

const post = (body: unknown) =>
  new Request("http://localhost/api/hn/x", {
    body: JSON.stringify(body),
    method: "POST",
  });

const ITEM_PAGE = `<html><body>
  <a id="up_42" href="vote?id=42&amp;how=up&amp;auth=tok42&amp;goto=item%3Fid%3D42">up</a>
  <form><input type="hidden" name="hmac" value="hmac42"></form>
</body></html>`;

let fetchMock: ReturnType<typeof vi.fn>;
// One clock for the whole file, so time spent in one test carries over.
let clock = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ now: clock });
  fetchMock = vi.fn((url: string) =>
    Promise.resolve(
      url.includes("/item?")
        ? new Response(ITEM_PAGE, { status: 200 })
        : new Response(null, { status: 302 })
    )
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  // Move past the rate-limit window so each test starts with a fresh budget.
  vi.advanceTimersByTime(120_000);
  clock = Date.now();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("POST /api/hn/vote", () => {
  it("votes with the token scraped from the item page", async () => {
    const res = await vote(post({ direction: "up", itemId: 42 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://news.ycombinator.com/vote?id=42&how=up&auth=tok42",
      expect.anything()
    );
  });

  it.each([
    { direction: "up", itemId: "42&how=un" },
    { direction: "up&auth=x", itemId: 42 },
    { direction: "sideways", itemId: 42 },
    { direction: "up", itemId: 4.2 },
    { direction: "up", itemId: -1 },
    { direction: "up" },
    null,
  ])("rejects %j without calling HN", async (body) => {
    const res = await vote(post(body));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/hn/comment", () => {
  it("posts with the hmac scraped from the item page", async () => {
    const res = await comment(post({ parentId: 42, text: " hello " }));
    expect(res.status).toBe(200);
    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    const sent = new URLSearchParams(String(init.body));
    expect(sent.get("hmac")).toBe("hmac42");
    expect(sent.get("text")).toBe("hello");
  });

  it.each([
    { parentId: "42", text: "hi" },
    { parentId: 42, text: 7 },
    { parentId: 42, text: "   " },
  ])("rejects %j without calling HN", async (body) => {
    const res = await comment(post(body));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("write rate limits", () => {
  it("does not spend a write slot on a request the read limit rejects", async () => {
    for (let i = 0; i < 30; i++) {
      checkRateLimit("alice&hash", "read");
    }
    for (let i = 0; i < 10; i++) {
      const res = await vote(post({ direction: "up", itemId: 42 }));
      expect(res.status).toBe(429);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    // All ten write slots are still free.
    for (let i = 0; i < 10; i++) {
      expect(checkRateLimit("alice&hash", "write").allowed).toBe(true);
    }
  });
});

describe("POST /api/hn/login", () => {
  const attempt = async (ip: string) => {
    const res = await login(
      new Request("http://localhost/api/hn/login", {
        body: JSON.stringify({ password: "pw", username: "alice" }),
        headers: { "x-forwarded-for": `${ip}, 10.0.0.1` },
        method: "POST",
      })
    );
    return res.status;
  };

  it("limits attempts per client, not for the whole instance", async () => {
    for (let i = 0; i < 10; i++) {
      expect(await attempt("203.0.113.1")).toBe(401);
    }
    expect(await attempt("203.0.113.1")).toBe(429);
    expect(await attempt("198.51.100.7")).toBe(401);
  });
});

// HN serves this as a normal 200 page, so a 2xx is not proof of success.
const tooFast = () =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response("You're posting too fast. Please slow down. Thanks.", {
          status: 200,
        })
      )
    )
  );

describe("HN's 'too fast' page", () => {
  it("is reported as a failed comment", async () => {
    tooFast();
    expect(await hnPostComment(1, "hi", "h", "s")).toEqual({
      error: "You're posting too fast. Please wait a bit.",
      success: false,
    });
  });

  it("is reported as a failed submission", async () => {
    tooFast();
    expect(await hnSubmitStory("t", { url: "https://a.b" }, "f", "s")).toEqual({
      error: "You're submitting too fast. Please wait.",
      success: false,
    });
  });
});

describe("hnFetchAuthTokens (fuzz)", () => {
  // Random page noise plus vote links for other items: the token returned is
  // always this item's, and nothing on the page makes the scraper throw.
  // Well-formed fragments only: an unclosed tag would swallow the next one in
  // any HTML parser, which is not a scraper bug.
  const noise = fc.oneof(
    fc
      .string()
      .map((text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")),
    fc.constantFrom(
      "<p>",
      "</a>",
      "<!-- up_100 -->",
      '<span id="up_100x">x</span>',
      '<a href="vote?id=100&amp;auth=wrong">'
    ),
    fc
      .integer({ max: 99, min: 1 })
      .map((id) => `<a id="up_${id}" href="vote?id=${id}&amp;auth=other${id}">`)
  );

  it("returns only this item's vote token", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(noise, { maxLength: 20 }),
        fc.boolean(),
        async (parts, includeOwn) => {
          const own = includeOwn
            ? '<a id="up_100" href="vote?id=100&amp;how=up&amp;auth=mine">'
            : "";
          const html = [...parts, own, ...parts].join("");
          vi.stubGlobal(
            "fetch",
            vi.fn(() => Promise.resolve(new Response(html, { status: 200 })))
          );
          const tokens = await hnFetchAuthTokens(100, "s");
          expect(tokens.upvoteAuth).toBe(includeOwn ? "mine" : undefined);
        }
      ),
      { numRuns: 300 }
    );
  });
});
