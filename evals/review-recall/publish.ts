// Folds a finished run's summary.json into the record of each route's last qualifying result.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseCommandLine } from "../../scripts/lib/command-line.ts";
import { cases } from "./cases.ts";
import { mergeLatest, type Latest, type PublishedSummary } from "./latest.ts";

const { values } = parseCommandLine({
  options: { summary: { type: "string" }, latest: { type: "string" } },
});
if (values.summary === undefined || values.latest === undefined) {
  throw new Error("Use --summary <run directory or summary.json> --latest <latest.json>.");
}

const summaryPath = NodeFS.statSync(values.summary).isDirectory()
  ? NodePath.join(values.summary, "summary.json")
  : values.summary;
const summary = JSON.parse(NodeFS.readFileSync(summaryPath, "utf8")) as PublishedSummary;
const latestPath = NodePath.resolve(values.latest);
const previous = NodeFS.existsSync(latestPath)
  ? (JSON.parse(NodeFS.readFileSync(latestPath, "utf8")) as Latest)
  : undefined;
if (previous !== undefined && previous.version !== 1) {
  throw new Error(`${latestPath} is not a per-route record; move it aside before publishing.`);
}

const merged = mergeLatest(previous, summary, { expectedCases: cases.length });
const updated = Object.keys(merged.routes).filter(
  (id) => merged.routes[id] !== previous?.routes[id],
);
const kept = summary.routes.filter(({ id }) => !updated.includes(id)).map(({ id }) => id);

NodeFS.mkdirSync(NodePath.dirname(latestPath), { recursive: true });
const temporary = `${latestPath}.tmp`;
NodeFS.writeFileSync(temporary, JSON.stringify(merged, null, 2));
NodeFS.renameSync(temporary, latestPath);
process.stdout.write(
  `Published: ${updated.join(", ") || "none"}. Kept the earlier result of: ${kept.join(", ") || "none"}.\n`,
);
