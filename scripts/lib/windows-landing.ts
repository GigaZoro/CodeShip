// Windows durations in seconds for suites exceeding one minute in run 46998539405.
const seconds: Readonly<Record<string, number>> = {
  "apps/server/src/checkpointing/CheckpointStore.test.ts": 85,
  "apps/server/src/git/GitManager.test.ts": 1403,
  "apps/server/src/git/GitWorkflowService.test.ts": 72,
  "apps/server/src/orchestration-v2/CheckpointRollbackService.taskFolder.test.ts": 248,
  "apps/server/src/orchestration-v2/ProviderTurnStartService.test.ts": 372,
  "apps/server/src/orchestration-v2/ThreadLaunchService.test.ts": 84,
  "apps/server/src/orchestration-v2/testkit/CodexReplayFixtures.integration.test.ts": 109,
  "apps/server/src/pullRequest/PullRequestReviewGuideService.test.ts": 66,
  "apps/server/src/storageCleanup.test.ts": 1117,
  "apps/server/src/vcs/GitVcsDriver.test.ts": 676,
  "apps/server/src/vcs/GitVcsDriverCore.commit.test.ts": 100,
  "apps/server/src/vcs/GitVcsDriverCore.pull.test.ts": 91,
  "apps/server/src/vcs/GitVcsDriverCore.push.test.ts": 301,
  "apps/server/src/vcs/GitVcsDriverCore.refs.test.ts": 146,
  "apps/server/src/vcs/GitVcsDriverCore.review.test.ts": 130,
  "apps/server/src/vcs/GitVcsDriverCore.status.test.ts": 117,
  "apps/server/src/vcs/GitVcsDriverCore.test.ts": 637,
  "apps/server/src/vcs/GitVcsDriverCore.worktrees.test.ts": 277,
  "apps/server/src/workspace/TaskFolders.test.ts": 137,
  "apps/server/src/workspace/worktreeRelease.test.ts": 127,
};

// Short files averaged 8.6 seconds in the sample. Allow a few seconds for each file’s runner overhead.
const unmeasuredFileSeconds = 12;

export function shardFiles(files: readonly string[], index: number, count: number) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count)
    throw new Error("Invalid Windows shard");
  const shards = Array.from({ length: count }, () => ({ files: new Array<string>(), seconds: 0 }));
  const weight = (file: string) => seconds[file] ?? unmeasuredFileSeconds;
  for (const file of [...files].sort().sort((a, b) => weight(b) - weight(a))) {
    const shard = shards.reduce((best, next) => (next.seconds < best.seconds ? next : best));
    shard.files.push(file);
    shard.seconds += weight(file);
  }
  return shards[index - 1]!.files;
}
