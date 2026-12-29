/** Plain names for the plan windows a banked reset clears. */

const WINDOW_NAMES: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "weekly",
  seven_day_overage_included: "weekly (incl. overage)",
  seven_day_opus: "weekly Opus",
  seven_day_sonnet: "weekly Sonnet",
};

export function resetWindowName(key: string): string {
  return WINDOW_NAMES[key] ?? key.replace(/_/g, " ");
}
