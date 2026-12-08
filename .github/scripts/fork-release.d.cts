export const MACOS_STAGE_ARTIFACTS: Readonly<Record<string, ReadonlyArray<string>>>;

export function publicConfig(envExample: string): Array<string>;

export function carryMacosFeed(feed: string, tag: string): string;
