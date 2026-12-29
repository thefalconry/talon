import { describe, expect, it } from "vitest";
import { extractText } from "../core/tools/content/web-content.js";

describe("extractText", () => {
  it("keeps readable text in document order and drops non-content", () => {
    const html = `<!doctype html><html><head><title>T</title></head><body>
      <header>top</header><nav>menu <b>deep</b></nav>
      <p>Hello <b>big</b>   world</p><!-- note --><script>x()</script>
      <style>p{}</style><ul><li>one</li> <li>two</li></ul>
      <footer>end</footer></body></html>`;
    expect(extractText(html)).toBe("Hello big world one two");
  });

  it("reads fragments, decodes entities and handles empty input", () => {
    expect(extractText("<p>a &amp; b</p>")).toBe("a & b");
    expect(extractText("plain")).toBe("plain");
    expect(extractText("")).toBe("");
  });

  it("returns nothing for a frameset page, which has no body", () => {
    expect(extractText("<html><frameset></frameset></html>")).toBe("");
  });

  it("cuts the text at maxLength", () => {
    expect(extractText("<p>abcdef</p>", 3)).toBe("abc");
  });

  // The selector-based version overflowed the call stack on the first page and
  // blocked the event loop for about 19 seconds on the second.
  it("survives a very deep page", () => {
    const depth = 50_000;
    expect(extractText(`${"<div>".repeat(depth)}bottom`)).toBe("bottom");
  }, 5_000);

  it("handles a very wide page in linear time", () => {
    const html = `<p>kept</p>${"<nav>x</nav>".repeat(96_000)}`;
    expect(extractText(html)).toBe("kept");
  }, 5_000);
});
