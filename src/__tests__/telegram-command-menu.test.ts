/**
 * telegramCommandMenu — /update is on every deployment now: `/update latest`
 * works for any install, and `/update dev` explains itself off a checkout.
 */

import { describe, it, expect } from "vitest";

import {
  TELEGRAM_COMMANDS,
  telegramCommandMenu,
} from "../frontend/telegram/commands/definitions.js";

describe("telegramCommandMenu", () => {
  it("lists /update right after /restart", () => {
    const names = telegramCommandMenu().map((c) => c.command);
    expect(names.indexOf("update")).toBe(names.indexOf("restart") + 1);
  });

  it("hands out a copy, never the base menu", () => {
    const menu = telegramCommandMenu();
    menu.push({ command: "x", description: "x" });
    expect(TELEGRAM_COMMANDS.map((c) => c.command)).not.toContain("x");
  });

  it("includes /stop in the command menu", () => {
    expect(TELEGRAM_COMMANDS.map((c) => c.command)).toContain("stop");
  });
});
