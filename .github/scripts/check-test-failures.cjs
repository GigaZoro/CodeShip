const path = require("node:path");

const FAILURE_MARKER = "__T3_TEST_FAILURE__=";
const MAX_FAILURES = 20;
const MAX_LABEL_LENGTH = 400;

/** @param {{file: string, name: string}} failure */
function formatTestFailureMarker(failure) {
  return `${FAILURE_MARKER}${JSON.stringify(failure)}\n`;
}

/** @returns {value is string} */
function isLabel(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_LABEL_LENGTH;
}

/** @param {unknown} value */
function parseTestFailures(value) {
  const failures = new Map();
  if (!Array.isArray(value)) return [];
  for (const entry of value) {
    const { file, name } = entry ?? {};
    if (
      !isLabel(file) ||
      !isLabel(name) ||
      path.win32.isAbsolute(file) ||
      file.split("/").some((part) => part === ".." || part === "") ||
      file.includes("\\") ||
      file.includes(":")
    )
      continue;
    failures.set(JSON.stringify([file, name]), { file, name });
    if (failures.size === MAX_FAILURES) break;
  }
  return [...failures.values()].sort(
    (a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name),
  );
}

/** @param {AsyncIterable<import("node:test/reporters").TestEvent>} events */
async function* reportNodeFailures(events) {
  for await (const event of events) {
    if (event.type !== "test:fail") continue;
    const { file, name, details } = event.data;
    if (
      !file ||
      ("todo" in event.data && event.data.todo !== undefined && event.data.todo !== false) ||
      (details.error &&
        "failureType" in details.error &&
        details.error.failureType === "subtestsFailed")
    )
      continue;
    const relative = path.relative(process.cwd(), file).split(path.sep).join("/");
    yield formatTestFailureMarker({
      file: relative,
      name: path.resolve(name) === file ? "(file)" : name,
    });
  }
}

module.exports = reportNodeFailures;
module.exports.FAILURE_MARKER = FAILURE_MARKER;
module.exports.formatTestFailureMarker = formatTestFailureMarker;
module.exports.parseTestFailures = parseTestFailures;
