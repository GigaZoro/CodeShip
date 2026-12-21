import * as NodeURL from "node:url";

/** Module URL passed to `node --test --test-reporter=` so each finished test reports progress to the hang guard. */
export const NODE_TEST_PROGRESS_REPORTER = NodeURL.pathToFileURL(import.meta.filename).href;

export default async function* reportNodeTestProgress(
  events: AsyncIterable<{ readonly type: string }>,
) {
  for await (const event of events) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      yield "\n";
    }
  }
}
