import { afterEach, describe, expect, it, vi } from "vitest";
import {
  linkPreviewFor,
  readPageSummary,
} from "../frontend/whatsapp/link-preview.js";

type Fetcher = NonNullable<Parameters<typeof linkPreviewFor>[1]>;

function pageFetcher(html: string, contentType = "text/html; charset=utf-8") {
  const fetch = vi.fn(async (url: string) => ({
    ok: true as const,
    via: "plain",
    status: 200,
    headers: new Headers({ "content-type": contentType }),
    body: Buffer.from(html),
    url,
    attempts: [],
  }));
  return { fetch } satisfies Fetcher;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("readPageSummary", () => {
  it("prefers Open Graph over the title tag and meta description", () => {
    expect(
      readPageSummary(`<head><title>Tag</title>
        <meta name="description" content="plain">
        <meta property="og:title" content="A &amp; B">
        <meta property="og:description" content="graph"></head>`),
    ).toEqual({ title: "A & B", description: "graph" });
  });

  it("falls back to the title tag, not to a title inside an svg", () => {
    expect(
      readPageSummary(
        `<body><svg><title>icon</title></svg></body><title> Real\n title </title>`,
      ),
    ).toEqual({ title: "Real title", description: undefined });
  });
});

describe("linkPreviewFor", () => {
  it("describes the first link in the text", async () => {
    const fetcher = pageFetcher(
      `<title>Hello</title><meta name="description" content="World">`,
    );
    await expect(
      linkPreviewFor(
        "see https://example.com/a and https://example.org",
        fetcher,
      ),
    ).resolves.toEqual({
      "canonical-url": "https://example.com/a",
      "matched-text": "https://example.com/a",
      title: "Hello",
      description: "World",
    });
    expect(fetcher.fetch).toHaveBeenCalledExactlyOnceWith(
      "https://example.com/a",
    );
  });

  it("asks for nothing when there is no link to preview", async () => {
    const fetcher = pageFetcher("<title>x</title>");
    for (const text of ["no link", "http://example.com", "https://u:p@a.com"]) {
      await expect(linkPreviewFor(text, fetcher)).resolves.toBeNull();
    }
    expect(fetcher.fetch).not.toHaveBeenCalled();
  });

  it("gives no preview for a page without a title or that is not HTML", async () => {
    const link = "https://example.com";
    await expect(
      linkPreviewFor(link, pageFetcher("<p>hi</p>")),
    ).resolves.toBeNull();
    await expect(
      linkPreviewFor(link, pageFetcher("%PDF-1.7", "application/pdf")),
    ).resolves.toBeNull();
  });

  it("never throws when the page can't be read", async () => {
    const fetcher: Fetcher = {
      fetch: () => Promise.reject(new Error("boom")),
    };
    await expect(
      linkPreviewFor("https://example.com", fetcher),
    ).resolves.toBeNull();
  });

  it("gives up on a page that takes too long", async () => {
    vi.useFakeTimers();
    const fetcher: Fetcher = { fetch: () => new Promise(() => {}) };
    const preview = linkPreviewFor("https://example.com", fetcher);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(preview).resolves.toBeNull();
  });

  it("does not request a link to a private address", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    // Not a literal IP: the link pattern wants a dotted name.
    await expect(
      linkPreviewFor("https://router.localhost/admin"),
    ).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});
