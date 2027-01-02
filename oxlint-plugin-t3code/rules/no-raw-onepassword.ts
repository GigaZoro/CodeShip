import { defineRule } from "@oxlint/plugins";

const message =
  "Read a secret through SecretResolver. Only packages/secret-provider-onepassword/src/server/op.ts starts the 1Password CLI: it checks that 1Password signed the copy it found and keeps op away from the person's home folder, where it can wait for an answer nobody gives.";

const ONE_PASSWORD_CLI = /(?:^|[\\/])op(?:\.exe)?$/i;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow naming the 1Password CLI outside the one file that finds, checks and starts it.",
    },
  },
  create(context) {
    return {
      Literal(node) {
        if (
          typeof node.value === "string" &&
          node.parent.type !== "TSLiteralType" &&
          ONE_PASSWORD_CLI.test(node.value)
        ) {
          context.report({ node, message });
        }
      },
      TemplateLiteral(node) {
        // \0 stands for each expression, so `${name}op` is not the program's whole name.
        const text = node.quasis.map((quasi) => quasi.value.cooked ?? "").join("\0");
        if (ONE_PASSWORD_CLI.test(text)) {
          context.report({ node, message });
        }
      },
    };
  },
});
