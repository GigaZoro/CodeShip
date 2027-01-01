// @test-input ./*.cjs
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const kit = require("./landing-turn.api.testkit.cjs");
const { originHooks } = require("./landing-turn.records.testkit.cjs");

const LANDING_API = Object.keys(kit).filter((name) => name !== "bindLanding");

// Where a test, or a child process it starts, loads the kit.
const KIT = ['"./landing-turn.api.testkit.cjs"', "process.env.LANDING_API"];
// A require's argument, with parentheses nested two deep, as in require(path.join(dir, name("x"))).
const REQUIRE = /require\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g;

const apiNamesIn = (pattern) =>
  pattern.split(/[\s,:{}]+/).filter((name) => LANDING_API.includes(name));

/** The landing API a test or testkit's source takes from landing-turn.cjs itself, past the kit's limits. */
function unboundLandingApi(source) {
  const taken = new Set();
  const api = LANDING_API.join("|");
  for (const call of source.matchAll(REQUIRE)) {
    const argument = call[1].trim();
    if (KIT.includes(argument)) continue;
    // A literal names its module; landing-turn.cjs's path can also come from a variable, the environment or a join.
    if (/^(["'`])[^"'`]*\1$/.test(argument) && !/landing-turn\.cjs["'`]$/.test(argument)) continue;
    const before = source.slice(Math.max(0, call.index - 2000), call.index);
    const after = source.slice(call.index + call[0].length);
    const destructured = before.match(/\b(?:const|let|var)\s*\{([^=]*)\}\s*=\s*$/)?.[1] ?? "";
    for (const name of apiNamesIn(destructured)) taken.add(name);
    const direct = after.match(new RegExp(String.raw`^(?:\.testing)?\.(${api})\b`));
    if (direct) taken.add(direct[1]);
    // Names bound to the module or its testing object, which a later line can take the API from.
    const holders = [
      before.match(/\b(?:const|let|var)\s+(\w+)\s*=\s*$/)?.[1],
      /(?:^|[{,])\s*testing\s*(?=[,}]|$)/.test(destructured) ? "testing" : undefined,
    ].filter(Boolean);
    for (const holder of holders) {
      const member = new RegExp(String.raw`\b${holder}(?:\.testing)?\.(${api})\b`, "g");
      for (const [, name] of after.matchAll(member)) taken.add(name);
      const unpacked = new RegExp(
        String.raw`\b(?:const|let|var)\s*\{([^=]*)\}\s*=\s*${holder}\b`,
        "g",
      );
      for (const [, names] of after.matchAll(unpacked))
        for (const name of apiNamesIn(names)) taken.add(name);
    }
  }
  return [...taken];
}

test("landing tests take the landing API from the test kit, bound to its limits", () => {
  const sources = fs
    .readdirSync(__dirname)
    .filter((file) => /\.test(?:kit)?\.cjs$/.test(file))
    // The kit and its test compare the two APIs, and this file's own examples below take it by each route.
    .filter((file) => !/^landing-turn\.(?:api|sources)\./.test(file));
  const unbound = sources
    .map((file) => [file, unboundLandingApi(fs.readFileSync(path.join(__dirname, file), "utf8"))])
    .filter(([, names]) => names.length > 0);
  assert.deepEqual(unbound, []);

  // The check finds each way of taking the API, in a test or in a child process's script.
  const takes = [
    ['const { land, testing: { release } } = require("./landing-turn.cjs");', ["land", "release"]],
    ['const landing = require("./landing-turn.cjs");\nlanding.testing.acquire({});', ["acquire"]],
    ['const { testing } = require("./landing-turn.cjs");\ntesting.acquire({});', ["acquire"]],
    [
      'const landing = require("./landing-turn.cjs");\nconst { land, testing: { release } } = landing;',
      ["land", "release"],
    ],
    [
      'const landing = require("./landing-turn.cjs");\nconst { pushChecked } = landing.testing;',
      ["pushChecked"],
    ],
    ['require("./landing-turn.cjs").withTurn({}, run);', ["withTurn"]],
    ["const { acquire } = require(process.env.LANDING_TURN).testing;", ["acquire"]],
    ["require(script).testing.tryAcquire({});", ["tryAcquire"]],
    [
      'const script = require(path.join(parent, ".github/scripts/landing-turn.cjs"));\nscript.main([]);',
      ["main"],
    ],
    ['const { LEASE_REF, testing: { shellQuote } } = require("./landing-turn.cjs");', []],
    ["const { land } = require(process.env.LANDING_API);", []],
    [
      'const script = bindLanding(require(path.join(parent, "landing-turn.cjs")));\nscript.main([]);',
      [],
    ],
    ['const { main } = require("./release-notes.cjs");', []],
  ];
  for (const [source, names] of takes) assert.deepEqual(unboundLandingApi(source), names, source);
});

test("only originHooks installs the origin transaction hook", () => {
  const records = fs.readFileSync(require.resolve("./landing-turn.records.testkit.cjs"), "utf8");
  const owner = originHooks.toString();
  assert.match(owner, /"reference-transaction"/);
  assert.doesNotMatch(records.replace(owner, ""), /reference-transaction/);
  for (const file of fs.readdirSync(__dirname).filter((name) => name.endsWith(".cjs"))) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8").replace(owner, "");
    // A local clone's .git/hooks probe is separate from the bare origin.
    for (const [call] of source.matchAll(
      /path\.(?:join|resolve)\([^()]*["']reference-transaction["']\s*,?\s*\)/g,
    )) {
      assert.match(call, /["']\.git["']/, file);
    }
    assert.doesNotMatch(source, /["']hooks\/reference-transaction["']/, file);
  }
});
