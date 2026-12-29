import { vi } from "vite-plus/test";

import { TEST_WAIT_LIMIT_MS } from "./waitLimitMs.ts";

const { waitFor, waitUntil } = vi;

const limited = (options: Parameters<typeof waitFor>[1]) =>
  typeof options === "number"
    ? options
    : { ...options, timeout: options?.timeout ?? TEST_WAIT_LIMIT_MS };

// `expect.poll.timeout` does not reach these two, and Vitest has no setting for them.
vi.waitFor = (callback, options) => waitFor(callback, limited(options));
vi.waitUntil = (callback, options) => waitUntil(callback, limited(options));
