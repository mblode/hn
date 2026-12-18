// Integration tests for the HN write routes: the real route handler and the
// real scraper, with the session and Hacker News itself replaced by fakes.

import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/hn-session", () => ({
  getHnSession: () => Promise.resolve("alice&hash"),
}));

const { POST: vote } = await import("@/app/api/hn/vote/route");
const { POST: comment } = await import("@/app/api/hn/comment/route");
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

beforeEach(() => {
  vi.useFakeTimers();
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
