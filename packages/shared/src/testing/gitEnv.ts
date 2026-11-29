import * as HostProcess from "../HostProcess.ts";
import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// Git scopes these to one repository (`git rev-parse --local-env-vars`) and hands some, such as GIT_DIR,
// to its hooks and `rebase --exec` commands. Inherited, they send a fixture's `git init` and `git config`
// to the checkout that ran git. A test that needs one sets it on its own git command.
export const GIT_REPOSITORY_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
  "GIT_INTERNAL_SUPER_PREFIX",
] as const;

// Every package's fixtures get these, not only the server's: Windows runners set
// core.autocrlf=true globally, and fixture paths under a long temp dir pass MAX_PATH.
const FIXTURE_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [
  ["core.autocrlf", "false"],
  ["core.filemode", "false"],
  ["core.longpaths", "true"],
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
  ["init.defaultBranch", "main"],
];

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
for (const key of GIT_REPOSITORY_ENV) delete process.env[key];
for (const name of Object.keys(
  unsetInheritedGitRepositoryEnv(process.env, HostProcess.Platform.defaultValue()),
)) {
  delete process.env[name];
}
process.env.GIT_CONFIG_COUNT = String(FIXTURE_GIT_CONFIG.length);
FIXTURE_GIT_CONFIG.forEach(([key, value], index) => {
  process.env[`GIT_CONFIG_KEY_${index}`] = key;
  process.env[`GIT_CONFIG_VALUE_${index}`] = value;
});
