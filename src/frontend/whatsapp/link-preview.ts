/**
 * Link previews for outbound WhatsApp messages: title and description of the
 * first link in the text.
 *
 * Baileys can do this itself through the optional package link-preview-js,
 * which brings an HTML stack with open advisories. Talon builds the preview
 * and hands it over instead. There is no thumbnail: that needs an image
 * library (sharp or jimp) Talon does not install.
 *
 * The link may come from an untrusted message the model is repeating, so the
 * request always goes through the public-address check, whatever
 * `fetchUrl.allowPrivateNetworks` says.
 */

import type { WAUrlInfo } from "baileys";
import { FetchLadder } from "../../core/fetch/ladder.js";
import { plainRung } from "../../core/fetch/rungs.js";
import {
  decodeText,
  isHtmlContent,
} from "../../core/tools/content/web-content.js";
import {
  htmlAttr,
  htmlText,
  parseHtml,
  walkHtml,
} from "../../core/tools/content/html.js";
import { logDebug } from "../../util/log.js";

const TIMEOUT_MS = 4_000;
/** Each redirect hop gets its own timeout, so the whole lookup is capped too. */
const TOTAL_MS = 6_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TITLE = 300;
const MAX_DESCRIPTION = 1_000;

/** Same links Baileys previews: https, no credentials, a dotted host. */
const LINK =
  /https:\/\/(?![^:@/\s]+:[^:@/\s]+@)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d+)?(?:\/[^\s]*)?/;

type PageFetcher = Pick<FetchLadder, "fetch">;

const defaultFetcher: PageFetcher = new FetchLadder({
  rungs: [plainRung()],
  allowPrivateNetworks: false,
  maxBytes: MAX_BYTES,
  rungTimeoutMs: TIMEOUT_MS,
  budgetMs: TIMEOUT_MS,
});

function tidy(text: string | undefined, max: number): string | undefined {
  return text?.replace(/\s+/g, " ").trim().slice(0, max) || undefined;
}

async function withinTotal<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), TOTAL_MS);
  });
  return await Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/** Title and description as the page declares them, Open Graph first. */
export function readPageSummary(html: string): {
  title?: string;
  description?: string;
} {
  const meta = new Map<string, string>();
  let titleTag: string | undefined;
  for (const node of walkHtml(parseHtml(html), new Set(["svg"]))) {
    if (node.nodeName === "title") titleTag ??= htmlText(node);
    if (node.nodeName !== "meta") continue;
    const key = htmlAttr(node, "property") ?? htmlAttr(node, "name");
    const content = htmlAttr(node, "content");
    if (key && content?.trim() && !meta.has(key.toLowerCase())) {
      meta.set(key.toLowerCase(), content);
    }
  }
  return {
    title: tidy(meta.get("og:title") ?? titleTag, MAX_TITLE),
    description: tidy(
      meta.get("og:description") ?? meta.get("description"),
      MAX_DESCRIPTION,
    ),
  };
}

/**
 * The preview for the first link in `text`, or null for none. Never throws: a
 * page that can't be read costs the preview, not the message. Null also tells
 * Baileys not to try by itself.
 */
export async function linkPreviewFor(
  text: string,
  fetcher: PageFetcher = defaultFetcher,
): Promise<WAUrlInfo | null> {
  const link = LINK.exec(text)?.[0];
  if (!link) return null;
  try {
    const page = await withinTotal(fetcher.fetch(link));
    if (!page) return null;
    if (!page.ok) {
      logDebug("whatsapp", `No link preview: ${page.error}`);
      return null;
    }
    const contentType = page.headers.get("content-type") ?? "";
    const html = decodeText(page.body, contentType);
    if (!isHtmlContent(contentType.toLowerCase(), html)) return null;
    const { title, description } = readPageSummary(html);
    if (!title) return null;
    return {
      "canonical-url": page.url,
      "matched-text": link,
      title,
      ...(description ? { description } : {}),
    };
  } catch (err) {
    logDebug(
      "whatsapp",
      `No link preview: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
