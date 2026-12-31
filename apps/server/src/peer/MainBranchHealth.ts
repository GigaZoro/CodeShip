import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { timeoutProcess } from "@t3tools/shared/processDeadline";

type Health = "red" | "green" | "unknown";

const githubQuery = `query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){
    ref(qualifiedName:"refs/heads/main"){target{... on Commit{statusCheckRollup{state}}}}
  }
}`;

export const makeMainBranchHealth = Effect.gen(function* () {
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const cache = yield* Cache.make({
    capacity: 256,
    timeToLive: "1 minute",
    lookup: (repoKey: string): Effect.Effect<Health> => {
      if (Option.isNone(spawner)) return Effect.succeed("unknown");
      const github = /^github\.com\/([\w.-]+)\/([\w.-]+)$/i.exec(repoKey);
      const azure =
        /^(?:dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)|ssh\.dev\.azure\.com\/v3\/([^/]+)\/([^/]+)\/([^/]+))$/i.exec(
          repoKey,
        );
      let command;
      if (github) {
        command = ChildProcess.make(
          "gh",
          [
            "api",
            "--hostname",
            "github.com",
            "graphql",
            "-f",
            `query=${githubQuery}`,
            "-f",
            `owner=${github[1]}`,
            "-f",
            `name=${github[2]}`,
            "--jq",
            ".data.repository.ref.target.statusCheckRollup.state",
          ],
          { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
        );
      } else if (azure) {
        command = ChildProcess.make(
          "az",
          [
            "devops",
            "invoke",
            "--area",
            "git",
            "--resource",
            "refs",
            "--org",
            `https://dev.azure.com/${azure[1] ?? azure[4]}`,
            "--route-parameters",
            `project=${azure[2] ?? azure[5]}`,
            `repositoryId=${azure[3] ?? azure[6]}`,
            "--query-parameters",
            "filter=heads/main",
            "includeStatuses=true",
            "latestStatusesOnly=true",
            "--query",
            "value[?name=='refs/heads/main'].statuses[].state",
            "-o",
            "tsv",
          ],
          { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
        );
      } else {
        return Effect.succeed("unknown");
      }
      return spawner.value.string(command).pipe(
        Effect.map((out): Health => {
          const states = out.trim().toLowerCase().split(/\s+/);
          if (states.some((state) => ["failure", "failed", "error"].includes(state))) return "red";
          return states.every((state) => state === "success" || state === "succeeded")
            ? "green"
            : "unknown";
        }),
        timeoutProcess("2 seconds"),
        Effect.orElseSucceed(() => "unknown" as const),
      );
    },
  });
  return (key: string) => Cache.get(cache, key);
});
