/**
 * The helper container's entry point for `/update latest` on Docker:
 * swap container <id> for one on <image> (core/update/docker.ts). Kept
 * apart from the CLI so it loads nothing but the swap.
 */

import { replaceContainer } from "./core/update/docker.js";

const [oldId, image] = process.argv.slice(2);
if (!oldId || !image) {
  console.error("usage: update-helper <container-id> <image>");
  process.exit(2);
}
// Give the old container a moment to deliver its last chat message.
await new Promise((r) => setTimeout(r, 3000));
try {
  await replaceContainer(oldId, image, (line) => console.log(line));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
