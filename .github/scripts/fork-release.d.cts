export const MACOS_STAGE_ARTIFACTS: Readonly<Record<string, ReadonlyArray<string>>>;

export function publicConfig(envExample: string): Array<string>;

export function carryMacosFeed(feed: string, tag: string): string;

export function selectMacosRunners(
  requestedRunner: string,
  requestedSignRunner?: string,
  options?: {
    readonly repository: string;
    readonly api?: (endpoint: string) => unknown;
    readonly currentRunId?: string;
    readonly currentAttempt?: number;
  },
): { readonly runner: string; readonly signRunner: string };
