import { describe, expect, it } from "vitest";
import { HTMLParser } from "telegram/extensions/html.js";

// package.json overrides the htmlparser2 that GramJS asks for with a much newer
// major, because the old one pulls in a domutils with open advisories. This
// checks GramJS still works with it.
describe("GramJS HTML parsing on the overridden htmlparser2", () => {
  it("turns tags into entities and decodes text", () => {
    const [text, entities] = HTMLParser.parse(
      `<b>bold</b> &amp; <a href="https://example.com/?a=1&amp;b=2">link</a>`,
    );
    expect(text).toBe("bold & link");
    expect(entities).toMatchObject([
      { className: "MessageEntityBold", offset: 0, length: 4 },
      {
        className: "MessageEntityTextUrl",
        offset: 7,
        length: 4,
        url: "https://example.com/?a=1&b=2",
      },
    ]);
  });
});
