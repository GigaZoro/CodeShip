import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-node-modules-junction");

describe("t3code/no-node-modules-junction", () => {
  rule.invalid(
    "reports a junction to a whole node_modules folder, however its path is spelled",
    `
      const modules = NodePath.join(packageDir, "node_modules");
      NodeFS.symlinkSync(modules, NodePath.join(root, "node_modules"), "junction");
      NodeFS.symlinkSync(NodePath.join(root, "apps/mobile/node_modules"), link, "junction");
      const serverModules = NodeURL.fileURLToPath(new URL("../node_modules/", import.meta.url));
      NodeFS.symlinkSync(serverModules, link, "junction");
      await NodeFSP.symlink(\`\${root}/node_modules\`, link, isWindowsHost ? "junction" : "dir");
      NodeFS.symlink(NodeFS.realpathSync(modules), link, "junction", callback);
      function* fixture() {
        yield* linkDirectory(path.resolve(root, "node_modules"), link);
      }
    `,
    (output) => {
      assert.match(output, /pnpm/);
      assert.equal(output.match(/no-node-modules-junction/g)?.length, 6);
    },
  );

  rule.invalid(
    "reports a path read with await or yield*, one closed by a separator, and a folder of links inside node_modules",
    `
      const modules = NodePath.join(packageDir, "node_modules");
      await NodeFSP.symlink(await NodeFSP.realpath(modules), link, "junction");
      NodeFS.symlinkSync(\`\${modules}/\`, link, "junction");
      NodeFS.symlinkSync(\`\${modules}\${NodePath.sep}\`, link, "junction");
      NodeFS.symlinkSync(NodePath.join(root, "node_modules") + "/", link, "junction");
      NodeFS.symlinkSync(NodePath.join(root, "node_modules/@t3tools"), link, "junction");
      function* fixture() {
        yield* linkDirectory(yield* fs.realPath(modules), link);
        yield* linkDirectory(NodePath.join(modules, ".bin"), link);
      }
    `,
    (output) => {
      assert.equal(output.match(/no-node-modules-junction/g)?.length, 7);
    },
  );

  rule.valid(
    "allows a junction to one package, one named node_modules, and a plain symlink",
    `
      const vitePlus = NodeFS.realpathSync(NodePath.join(packageDir, "node_modules/vite-plus"));
      NodeFS.symlinkSync(vitePlus, NodePath.join(root, "node_modules/vite-plus"), "junction");
      NodeFS.symlinkSync(outside, NodePath.join(worktree, "node_modules"), "junction");
      NodeFS.symlinkSync(NodePath.join(root, "node_modules"), link);
      NodeFS.symlinkSync(NodePath.join(root, "node_modules"), link, "dir");
      NodeFS.symlinkSync(NodePath.join(root, "old_node_modules"), link, "junction");
      function* fixture() {
        yield* linkDirectory(yield* fs.realPath(NodePath.join(modules, "@t3tools/shared")), link);
        yield* linkDirectory(\`\${root}/\`, link);
        yield* linkDirectory(outside, NodePath.join(root, "node_modules"));
      }
    `,
  );
});
