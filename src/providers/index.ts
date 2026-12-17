import type { Reviewer } from "./base.js";

export * from "./base.js";

export type ProviderName = "gemini" | "codex" | "consensus";

/** The reviewer CLIs a provider choice runs. */
export const reviewersFor = (provider: ProviderName): Reviewer[] =>
  provider === "consensus" ? ["codex", "gemini"] : [provider];
