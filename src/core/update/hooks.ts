/** How an update talks back to the chat that asked for it. */
export type UpdateHooks = {
  /** Post a plain-text progress line. */
  say: (text: string) => Promise<void> | void;
  /**
   * Called right before this process is replaced, so the successor can
   * report back to the same chat (see armProvisionReport).
   */
  beforeRestart: () => void;
};
