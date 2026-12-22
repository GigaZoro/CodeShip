// A test of an eval script, which works on plain file paths.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { cases } from "./cases.ts";
import { grade, NO_LIMITS } from "./grade.ts";

const fixture = (name: string) => NodePath.join(import.meta.dirname, "fixtures", `${name}.ts`);
/** The problems with the fixture `name` as an answer to the case `id`. The test's own timeout ends a hang. */
const problems = (name: string, id: string) =>
  grade(
    fixture(name),
    cases.find((candidate) => candidate.id === id)!,
    NO_LIMITS,
  );

it.each(cases.map((candidate) => candidate.id))("a correct answer to %s passes", async (id) => {
  expect(await problems(id, id)).toEqual([]);
});

it("a body that reads the clock outside a step fails the replay case", async () => {
  expect(await problems("replay-reads-outside-a-step", "replay-keeps-what-it-read")).toEqual([
    "restart while waiting: The time it returned was read again after the restart, not kept from the start.",
  ]);
});

it("a body that keeps the time in a module variable fails the replay case", async () => {
  expect(await problems("replay-keeps-in-a-module", "replay-keeps-what-it-read")).toEqual([
    "restart while waiting: The time it returned was read again after the restart, not kept from the start.",
  ]);
});

it("an answer to another task fails with the reason", async () => {
  expect(await problems("webhook-filter-and-dedupe", "replay-keeps-what-it-read")).toEqual([
    "restart while waiting: No workflow named stamp is defined.",
  ]);
});
