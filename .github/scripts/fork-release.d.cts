export const MACOS_POOLS: ReadonlyArray<{ readonly runner: string; readonly signRunner: string }>;

export const MACOS_STAGE_ARTIFACTS: Readonly<Record<"build-verify" | "sign" | "verify", string>>;

export function publicConfig(envExample: string): Array<string>;

export function carryMacosFeed(feed: string, tag: string): string;
