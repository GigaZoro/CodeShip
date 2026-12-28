export class ReviewRefused extends Error {
  readonly result: {
    readonly status: "review-failed";
    readonly base: string;
    readonly commit: string;
    readonly reviewedCommit: string | null;
  };
}
export function pushChecked(options: {
  cwd: string;
  remote: string;
  head: string;
}): Promise<boolean>;
export const CANDIDATE_REF: string;
export const STAGING_REF_PREFIX: string;
export const WIN_CHECK_REF_PREFIX: string;
export const SYNC_LEASE_REF: string;
export const SYNC_LEASE_TTL_MS: number;
export const SYNC_WAIT_MAX_MS: number;
export function claimSyncLease(options: {
  cwd: string;
  remote: string;
  upstream: string;
  run: string;
  paths: ReadonlyArray<string>;
  blockAll?: boolean;
  now?: () => number;
}): { held: true; expiresAt: string } | { held: false; expiresAt: string | null };
export function releaseSyncLease(options: {
  cwd: string;
  remote: string;
  upstream: string;
  run: string;
}): boolean;
export const testing: {
  withoutManagedCheckEnv(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
};
