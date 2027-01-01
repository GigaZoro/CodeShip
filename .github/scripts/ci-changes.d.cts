interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
  readonly exports: unknown;
}

export function hasManifestTestScript(manifest: unknown): boolean;

export function readWorkspace(workspaceRoot?: string): Array<WorkspacePackage>;

export function decide(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
  full: boolean,
): {
  affected: Array<string>;
  /** The part of `affected` most likely to break: what owns a changed file, and what reads an owner only in tests. */
  direct: Array<string>;
  outputs: {
    typecheck: boolean;
    build: boolean;
    desktop_launch: boolean;
    test: boolean;
    test_packages: string;
    test_web: boolean;
    test_server: boolean;
    rust: boolean;
    release_smoke: boolean;
    mobile_native: boolean;
  };
};
