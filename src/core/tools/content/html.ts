/**
 * Reading untrusted HTML: parse it and walk the tree.
 *
 * Pages come from strangers and are read on the daemon's event loop, so every
 * walk here is one pass with an explicit stack. Neither a very deep nor a very
 * wide page can overflow the call stack or cost more than linear time.
 */

import { parse, type DefaultTreeAdapterTypes } from "parse5";

type HtmlNode = DefaultTreeAdapterTypes.Node;

/** Parse a document or fragment. Missing html/head/body are filled in. */
export function parseHtml(html: string): HtmlNode {
  return parse(html);
}

function childrenOf(node: HtmlNode): readonly HtmlNode[] {
  // A <template> keeps its content beside the tree, not under childNodes.
  if ("content" in node) return node.content.childNodes;
  return "childNodes" in node ? node.childNodes : [];
}

/** Every node under `root` in document order, leaving out `skip` subtrees. */
export function* walkHtml(
  root: HtmlNode,
  skip?: ReadonlySet<string>,
): Generator<HtmlNode> {
  const stack: HtmlNode[] = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (skip?.has(node.nodeName)) continue;
    yield node;
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

/** The text under `root`, entities decoded, leaving out `skip` subtrees. */
export function htmlText(root: HtmlNode, skip?: ReadonlySet<string>): string {
  const parts: string[] = [];
  for (const node of walkHtml(root, skip)) {
    if ("value" in node) parts.push(node.value);
  }
  return parts.join("");
}

/** The document's `<body>`; a frameset page has none. */
export function htmlBody(document: HtmlNode): HtmlNode | undefined {
  const root = childrenOf(document).find((n) => n.nodeName === "html");
  return root && childrenOf(root).find((n) => n.nodeName === "body");
}

/** An attribute's value; parse5 lower-cases attribute names. */
export function htmlAttr(node: HtmlNode, name: string): string | undefined {
  if (!("attrs" in node)) return undefined;
  return node.attrs.find((attr) => attr.name === name)?.value;
}
