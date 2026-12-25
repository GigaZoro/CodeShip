import { commands } from "vite-plus/test/browser";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in watchFailedScripts.ts. Prints why a script of the page did not load. */
    watchFailedScripts: () => Promise<void>;
  }
}

// At the top level: a test file that does not load runs no hook.
await commands.watchFailedScripts();
