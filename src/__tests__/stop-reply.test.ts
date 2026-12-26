import { describe, expect, it } from "vitest";
import { formatStopReply } from "../frontend/presentation/session-status.js";

describe("formatStopReply", () => {
  it("says when there was nothing to stop", () => {
    expect(formatStopReply({ running: false, messages: 0, automatic: 0 })).toBe(
      "No response is currently running.",
    );
  });

  it("stays short when nothing was waiting", () => {
    expect(formatStopReply({ running: true, messages: 0, automatic: 0 })).toBe(
      "⏹ Stop requested.",
    );
  });

  it("names what was dropped, and asks for messages again only if any were", () => {
    expect(formatStopReply({ running: true, messages: 3, automatic: 1 })).toBe(
      "⏹ Stop requested. Dropped 3 waiting messages and 1 automatic wake-up. Send again anything you still want.",
    );
    expect(formatStopReply({ running: false, messages: 0, automatic: 2 })).toBe(
      "⏹ Queue cleared. Dropped 2 automatic wake-ups.",
    );
  });
});
