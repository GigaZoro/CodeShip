import type { BrowserCommand } from "vite-plus/test/node";

const ANSWER_START_LENGTH = 200;
const SECOND_REQUEST_TIMEOUT_MS = 5_000;

const watchedPages = new WeakSet<object>();

/** Chromium drops the body of a script it refuses, so the answer's start comes from asking again. */
const askAgain = async (url: string) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(SECOND_REQUEST_TIMEOUT_MS) });
    const type = response.headers.get("content-type") ?? "no content type";
    const start = JSON.stringify((await response.text()).slice(0, ANSWER_START_LENGTH));
    return `HTTP ${response.status}, ${type}, starting ${start}`;
  } catch (error) {
    const cause = error instanceof Error && error.cause ? ` (${String(error.cause)})` : "";
    return `${String(error)}${cause}`;
  }
};

/**
 * Prints why a script did not load. The browser only says "Failed to fetch dynamically imported
 * module" and names the test file, also when a module that file imports is the one that failed.
 */
export const watchFailedScripts: BrowserCommand<[]> = ({ page }) => {
  // Vitest keeps one page for many test files, and each file's setup calls this.
  if (watchedPages.has(page)) return;
  watchedPages.add(page);

  // Chromium also fails a request whose answer it refused, so each is printed once.
  const refused = new WeakSet<object>();
  // The reason is printed before asking again: the run can end while the second answer is awaited.
  const report = async (url: string, reason: string) => {
    console.error(`[script-failed] ${url}: ${reason}`);
    console.error(`[script-failed] ${url}: asked again: ${await askAgain(url)}`);
  };
  page.on("response", (response) => {
    const request = response.request();
    if (request.resourceType() !== "script" || response.status() === 304) return;
    const type = response.headers()["content-type"] ?? "no content type";
    if (response.ok() && type.includes("javascript")) return;
    refused.add(request);
    void report(request.url(), `HTTP ${response.status()}, ${type}`);
  });
  page.on("requestfailed", (request) => {
    if (request.resourceType() !== "script" || refused.has(request)) return;
    void report(request.url(), request.failure()?.errorText ?? "no reason given");
  });
};
