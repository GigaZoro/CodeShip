const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { GIT_OUTPUT_MAX_BYTES } = require("./git-history.cjs");

const NOTES_PATH = "docs/release-notes.md";
// A shipment adds its entry as a file here, so shipments never edit the same file. The notes everyone reads are
// NOTES_PATH with these compiled in; `compile` later moves fragments into it.
const FRAGMENTS_DIR = "docs/release-notes.d";
const FRAGMENT_NAME = /^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

function splitEntries(text) {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return normalized ? normalized.split(/(?=^## )/m).map((entry) => entry.trim()) : [];
}

const formatEntries = (entries) => `${entries.join("\n\n")}\n`;
const entryDate = (entry) => entry.slice(3, 13);

function parseReleaseNotes(text, source = NOTES_PATH) {
  const entries = splitEntries(text);
  const headings = new Set();
  let previousDate = "9999-12-31";
  for (const entry of entries) {
    const [heading] = entry.split("\n");
    const match = /^## (\d{4}-\d{2}-\d{2}) — (\S.*)$/.exec(heading);
    if (!match || !/^- \S/m.test(entry)) {
      throw new Error(`${source}: each entry needs '## YYYY-MM-DD — Title' and change bullets.`);
    }
    const date = match[1];
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new Error(`${source}: invalid date ${date}.`);
    }
    if (date > previousDate || headings.has(heading)) {
      throw new Error(`${source}: put newest entries first and use a unique dated title.`);
    }
    previousDate = date;
    headings.add(heading);
  }
  return entries;
}

function fragmentEntry({ name, text }) {
  const source = `${FRAGMENTS_DIR}/${name}`;
  const date = FRAGMENT_NAME.exec(name)?.[1];
  if (!date) {
    throw new Error(`${source}: name a fragment <YYYY-MM-DD>-<slug>.md, the slug in a-z, 0-9, -.`);
  }
  const entries = parseReleaseNotes(text, source);
  if (entries.length !== 1) throw new Error(`${source}: a fragment holds one entry.`);
  if (entryDate(entries[0]) !== date) {
    throw new Error(`${source}: date its entry ${date}, as its name does.`);
  }
  return entries[0];
}

/** The file's entries and the fragments', newest first; of one date, fragments come first, in name order. */
function compileEntries({ notes, fragments }) {
  const entries = [
    ...fragments
      .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map(fragmentEntry),
    ...parseReleaseNotes(notes ?? ""),
  ].toSorted((a, b) => (entryDate(a) < entryDate(b) ? 1 : entryDate(a) > entryDate(b) ? -1 : 0));
  // Of what is left to refuse, only a title two sources share.
  return parseReleaseNotes(formatEntries(entries), `${NOTES_PATH} with ${FRAGMENTS_DIR}/`);
}

// What a commit holds, unvalidated, so that a shipment can repair notes that main left invalid.
const heldEntries = ({ notes, fragments }) =>
  [notes ?? "", ...fragments.map((fragment) => fragment.text)].flatMap(splitEntries);

function addedEntries(entries, previous) {
  // Matched by content, not position, so an entry can move into date order or from a fragment into the file.
  const oldEntries = new Set(previous);
  const added = entries.filter((entry) => !oldEntries.has(entry));
  if (entries.length - added.length !== oldEntries.size) {
    throw new Error(`${NOTES_PATH}: preserve existing entries, in the file and its fragments.`);
  }
  return added;
}

function checkReleaseNotes(head, base) {
  const entries = compileEntries(head);
  if (entries.length === 0) {
    throw new Error(`${NOTES_PATH}: no entry; add a dated summary under ${FRAGMENTS_DIR}/.`);
  }
  if (base === null) return;
  const added = new Set(addedEntries(entries, heldEntries(base)));
  const baseFragments = new Set(base.fragments.flatMap((fragment) => splitEntries(fragment.text)));
  const baseFile = splitEntries(base.notes ?? "");
  const headFile = new Set(splitEntries(head.notes ?? ""));
  const inBaseFile = new Set(baseFile);
  if (
    baseFile.some((entry) => !headFile.has(entry)) ||
    [...headFile].some((entry) => !inBaseFile.has(entry) && !baseFragments.has(entry))
  ) {
    throw new Error(
      `${NOTES_PATH}: add a fragment ${FRAGMENTS_DIR}/<YYYY-MM-DD>-<slug>.md instead of editing this file; only \`release-notes.cjs compile\` moves fragments into it.`,
    );
  }
  if (!head.fragments.some((fragment) => added.has(fragmentEntry(fragment)))) {
    throw new Error(
      `${FRAGMENTS_DIR}: add <YYYY-MM-DD>-<slug>.md with a dated summary before shipping this change to main.`,
    );
  }
}

const isNotesFragment = (name) => !name.startsWith(".");

/** The fragment files in the checkout's FRAGMENTS_DIR, so a stray folder or dotfile is never read as one. */
function fragmentNames(root) {
  const directory = path.join(root, FRAGMENTS_DIR);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isNotesFragment(entry.name))
    .map((entry) => entry.name);
}

function readWorkingNotes(root) {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const exists = (file) => fs.existsSync(path.join(root, file));
  return {
    notes: exists(NOTES_PATH) ? read(NOTES_PATH) : null,
    fragments: fragmentNames(root).map((name) => ({
      name,
      text: read(`${FRAGMENTS_DIR}/${name}`),
    })),
  };
}

function readNotesAt(root, ref) {
  if (!ref) return null;
  const git = (args, input) =>
    execFileSync("git", args, { cwd: root, input, maxBuffer: GIT_OUTPUT_MAX_BYTES });
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
    .toString()
    .trim();
  const paths = ["--", NOTES_PATH, FRAGMENTS_DIR];
  const files = git(["ls-tree", "-r", "-z", "--full-tree", commit, ...paths])
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode, , id] = line.slice(0, tab).split(" ");
      return { mode, id, file: line.slice(tab + 1) };
    })
    // What a checkout of the commit reads (fragmentNames): regular files, none in a subfolder of FRAGMENTS_DIR.
    .filter(
      ({ mode, file }) =>
        REGULAR_FILE_MODES.has(mode) &&
        (file === NOTES_PATH || !file.slice(FRAGMENTS_DIR.length + 1).includes("/")),
    );
  // A release checks out a blobless clone, where cat-file fetches one blob at a time; this diff fetches them at once.
  git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", EMPTY_TREE, commit, ...paths]);
  const batch = git(["cat-file", "--batch"], files.map(({ id }) => `${id}\n`).join(""));
  let offset = 0;
  const read = new Map(
    files.map(({ file }) => {
      // Each object is `<id> blob <size>`, a line break, its bytes and another line break.
      const header = batch.indexOf("\n", offset);
      const size = Number(batch.toString("utf8", offset, header).split(" ")[2]);
      offset = header + 1 + size + 1;
      return [file, batch.toString("utf8", header + 1, header + 1 + size)];
    }),
  );
  return {
    notes: read.get(NOTES_PATH) ?? null,
    fragments: [...read]
      .filter(([file]) => file.startsWith(`${FRAGMENTS_DIR}/`))
      .map(([file, text]) => ({ name: file.slice(FRAGMENTS_DIR.length + 1), text }))
      .filter(({ name }) => isNotesFragment(name)),
  };
}

/** The notes of the checkout at `root`, fragments included, as the file `compile` would write. */
const compileReleaseNotes = (root) => formatEntries(compileEntries(readWorkingNotes(root)));

/**
 * Moves the fragments that `ref` holds, unchanged, into NOTES_PATH and deletes them, and returns their names. Others
 * stay: a shipment may add to the file only what its base already published.
 */
function foldReleaseNotes(root, ref) {
  const working = readWorkingNotes(root);
  compileEntries(working);
  const held = new Set(
    readNotesAt(root, ref).fragments.map(
      ({ name, text }) => `${name}\n${splitEntries(text).join()}`,
    ),
  );
  const folded = working.fragments.filter(({ name, text }) =>
    held.has(`${name}\n${splitEntries(text).join()}`),
  );
  if (folded.length === 0) return [];
  fs.writeFileSync(
    path.join(root, NOTES_PATH),
    formatEntries(compileEntries({ notes: working.notes, fragments: folded })),
  );
  for (const { name } of folded) fs.rmSync(path.join(root, FRAGMENTS_DIR, name));
  return folded.map(({ name }) => name);
}

function report(root, command, base, head) {
  const current = head ? readNotesAt(root, head) : readWorkingNotes(root);
  const previous = readNotesAt(root, base);
  if (command === "check") {
    checkReleaseNotes(current, previous);
    process.stdout.write("Release notes: valid.\n");
  } else {
    const entries = compileEntries(current);
    const added = previous ? addedEntries(entries, heldEntries(previous)) : entries;
    process.stdout.write(formatEntries(added.length ? added : entries.slice(0, 1)));
  }
}

if (require.main === module) {
  try {
    const [command, ...args] = process.argv.slice(2);
    const root = path.resolve(__dirname, "../..");
    if (command === "compile" && args.length === 1 && args[0]) {
      const folded = foldReleaseNotes(root, args[0]);
      process.stdout.write(
        `Release notes: compiled ${folded.length} fragment(s) into ${NOTES_PATH}.\n`,
      );
    } else if (["check", "render"].includes(command) && args.length <= 2) {
      report(root, command, ...args);
    } else {
      throw new Error(
        "Usage: node .github/scripts/release-notes.cjs check|render [base-ref] [head-ref] | compile <base-ref>",
      );
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  FRAGMENTS_DIR,
  checkReleaseNotes,
  compileReleaseNotes,
  foldReleaseNotes,
  fragmentNames,
  readNotesAt,
};
