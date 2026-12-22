import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs CI script, no types
import { advisories, compare } from "../../.github/scripts/audit-gate.mjs";

const advisory = (name: string, severity: string, id = "GHSA-1") => ({
  name,
  severity,
  range: "<2",
  title: "bad",
  url: `https://github.com/advisories/${id}`,
});
const report = (...via: unknown[]) => ({ vulnerabilities: { pkg: { via } } });

describe("audit gate", () => {
  it("keeps advisories at or above the bar and skips indirect entries", () => {
    const found = advisories(
      report(
        "parse5",
        advisory("a", "moderate"),
        advisory("b", "high"),
        advisory("c", "critical"),
      ),
      "high",
    );
    expect([...found.keys()].map((k) => String(k).split(" ")[0])).toEqual([
      "b",
      "c",
    ]);
  });

  it("refuses a failed audit instead of reading it as clean", () => {
    expect(() => advisories({ error: { summary: "offline" } }, "high")).toThrow(
      /offline/,
    );
    expect(() => advisories({}, "high")).toThrow(/did not produce/);
  });

  it("blocks what the change adds and only reports what base has", () => {
    const base = advisories(report(advisory("old", "high")), "high");
    const head = advisories(
      report(advisory("old", "high"), advisory("new", "high", "GHSA-2")),
      "high",
    );
    const { added, existing } = compare(head, base);
    expect(added).toHaveLength(1);
    expect(added[0]).toContain("new");
    expect(existing[0]).toContain("old");
  });

  it("blocks everything when there is no base", () => {
    const head = advisories(report(advisory("old", "high")), "high");
    expect(compare(head, null).added).toHaveLength(1);
  });
});
