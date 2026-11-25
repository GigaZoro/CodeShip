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
] as const;

for (const key of GIT_REPOSITORY_ENV) delete process.env[key];
