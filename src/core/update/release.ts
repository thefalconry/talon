/**
 * The newest published Talon release, read from GitHub — the one source
 * every install shape (npm, image, binaries, packages) is cut from.
 */

export const RELEASE_REPO = "thefalconry/talon";

class ReleaseLookupError extends Error {}

/** The latest release's version, without the leading "v". */
export async function latestReleaseVersion(
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(
    `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`,
    {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!res.ok)
    throw new ReleaseLookupError(
      `GitHub answered ${res.status} for the latest release`,
    );
  const body = (await res.json()) as { tag_name?: unknown };
  const tag = typeof body.tag_name === "string" ? body.tag_name : "";
  const version = tag.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+/.test(version))
    throw new ReleaseLookupError(`Unexpected release tag "${tag}"`);
  return version;
}

/** Whether `candidate` is a later semver than `current` (pre-release tags ignored). */
export function isNewerVersion(candidate: string, current: string): boolean {
  const parts = (v: string) =>
    v
      .split("-")[0]!
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parts(candidate);
  const b = parts(current);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}
