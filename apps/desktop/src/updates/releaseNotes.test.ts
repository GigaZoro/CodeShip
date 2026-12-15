import { describe, expect, it } from "vite-plus/test";

import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";

describe("normalizeDesktopUpdateReleaseNotes", () => {
  it("keeps every change of a release in the order its author wrote them", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- feat: first change",
        "- fix: second change",
        "- fix: third change",
        "- fix: fourth change",
        "- fix: fifth change",
        "- fix: sixth change",
        "- fix: seventh change",
        "- fix: eighth change",
        "- fix(web): keep long task drawers usable on small screens by @human in #8313",
        "- fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
        "## New Contributors",
        "- @human made their first contribution in #8435",
        "**Full Changelog**: https://github.com/pingdotgg/t3code/compare/old...new",
      ].join("\n"),
      "0.0.36-nightly.20260828.1213",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.0.36-nightly.20260828.1213",
          releasedAt: "2026-08-28",
          items: [
            "feat: first change",
            "fix: second change",
            "fix: third change",
            "fix: fourth change",
            "fix: fifth change",
            "fix: sixth change",
            "fix: seventh change",
            "fix: eighth change",
            "fix(web): keep long task drawers usable on small screens by @human in #8313",
            "fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
          ],
          totalItems: 10,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("keeps the first changes and counts the rest when a release passes the per-release limit", () => {
    const changes = Array.from({ length: 45 }, (_, index) => `Change ${index + 1}`);

    const [release] = normalizeDesktopUpdateReleaseNotes(
      changes.map((change) => `- ${change}`).join("\n"),
      "1.2.3",
      "latest",
    ).releaseNotes;

    expect(release?.items).toEqual(changes.slice(0, 40));
    expect(release?.totalItems).toBe(45);
  });

  // regression: a hard-wrapped bullet became one item per line and only the last lines survived
  it("joins a wrapped bullet of a release body into one change", () => {
    const body = [
      "## 2026-12-01 — Delegated tasks stay on the Claude account they name",
      "",
      "- A delegated task, new thread or scheduled run that names a Claude plan account without Auto now",
      "  runs on that account. Before, adding any pay-per-use Claude account could",
      "  silently move it to another account.",
      "- Leaving a pay-per-use account for plan capacity now keeps the model you chose.",
      "",
      "## 2026-12-01 — Provider update tests skip POSIX-only installs on Windows",
      "",
      "- Maintainers: five provider update tests no longer run on Windows hosts.",
      "",
      "<!-- codeship-publisher-run: 46734327322 -->",
    ].join("\n");

    const [release] = normalizeDesktopUpdateReleaseNotes(
      body,
      "2026.1201.23",
      "latest",
    ).releaseNotes;

    expect(release?.items).toEqual([
      "A delegated task, new thread or scheduled run that names a Claude plan account without Auto now runs on that account. Before, adding any pay-per-use Claude account could silently move it to another account.",
      "Leaving a pay-per-use account for plan capacity now keeps the model you chose.",
      "Maintainers: five provider update tests no longer run on Windows hosts.",
    ]);
  });

  // regression: GitHub's HTML keeps the source line breaks inside an <li>
  it("joins a wrapped list item of the feed's HTML into one change", () => {
    const [release] = normalizeDesktopUpdateReleaseNotes(
      "<h2>2026-12-01 — Title</h2>\n<ul>\n<li>First change that wraps\nonto a second line.</li>\n<li>Second change.</li>\n</ul>",
      "2026.1201.23",
      "latest",
    ).releaseNotes;

    expect(release?.items).toEqual([
      "First change that wraps onto a second line.",
      "Second change.",
    ]);
  });

  // regression: every change was cut at 220 characters ("every other chang...")
  it("does not cut a long change mid-word", () => {
    const long =
      "Maintainers: while the weekly upstream sync resolves conflicts, other changes to those files, and to the files that import them, wait to land. land and the pre-push check name the time the hold ends; every other change lands as before, and nothing waits when no sync holds the files.";

    const [release] = normalizeDesktopUpdateReleaseNotes(
      `- ${long}`,
      "2026.1201.10",
      "latest",
    ).releaseNotes;

    expect(release?.items).toEqual([long]);
  });

  it("keeps a loose HTML list item on one bullet", () => {
    const [release] = normalizeDesktopUpdateReleaseNotes(
      "<ul><li><p>First change</p></li><li><p>Second change</p></li></ul>",
      "2026.1201.10",
      "latest",
    ).releaseNotes;

    expect(release?.items).toEqual(["First change", "Second change"]);
  });

  it("cuts a change past the safety bound at a word", () => {
    const long = `Start ${"word ".repeat(400)}`;

    const [release] = normalizeDesktopUpdateReleaseNotes(
      `- ${long}`,
      "2026.1201.10",
      "latest",
    ).releaseNotes;

    expect(release?.items[0]).toMatch(/word…$/);
  });

  it("shows inline code without its backticks", () => {
    const [release] = normalizeDesktopUpdateReleaseNotes(
      "- Maintainers: `vp run icons:bench` renders candidates.",
      "2026.1201.4",
      "latest",
    ).releaseNotes;

    expect(release?.items).toEqual(["Maintainers: vp run icons:bench renders candidates."]);
  });

  it("excludes a GitHub HTML contributor section", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<h2>What's Changed</h2><ul><li>Older fix</li><li>Newer fix</li></ul>" +
        "<h2>New Contributors</h2><ul><li>@human made their first contribution</li></ul>" +
        "<h2>Full Changelog</h2>",
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Older fix", "Newer fix"], totalItems: 2 }],
      omittedReleaseCount: 0,
    });
  });

  it("reads a generated summary as a note and skips the folded full list", () => {
    const fixes = Array.from({ length: 9 }, (_, index) => `- Fix ${index + 1} (#${index + 1})`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "**v1.2.4** · 12 changes from 3 contributors",
        "## Highlights",
        "Link machines (beta).",
        "## Fixes",
        ...fixes,
        "<details>",
        "<summary>Full changelog</summary>",
        "* fix: raw entry by @human in https://github.com/pingdotgg/t3code/pull/1",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
      "2026-10-29T10:00:00.000Z",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        releasedAt: "2026-10-29T10:00:00.000Z",
        stats: "12 changes from 3 contributors",
        intro: "Link machines (beta).",
        items: fixes.map((_, index) => `Fix ${index + 1}`),
        totalItems: 10,
      },
    ]);
  });

  it.each([
    "**v1.2.4** · 3 changes from 2 contributors\n- **One-time tasks.** Pick a date.\n\n### Plus 2 more bug fixes and performance improvements.",
    "<p><strong>v1.2.4</strong> · 3 changes from 2 contributors</p><ul><li><strong>One-time tasks.</strong> Pick a date.</li></ul><h3>Plus 2 more bug fixes and performance improvements.</h3>",
  ])("keeps highlight labels and the remaining change count from the feed (row %#)", (summary) => {
    const { releaseNotes } = normalizeDesktopUpdateReleaseNotes(
      summary + "\n<details><summary>Full changelog</summary>raw list</details>",
      "1.2.4",
      "latest",
    );
    expect(releaseNotes).toEqual([
      {
        version: "1.2.4",
        stats: "3 changes from 2 contributors",
        items: ["**One-time tasks.** Pick a date."],
        totalItems: 1,
        footer: "Plus 2 more bug fixes and performance improvements.",
      },
    ]);
  });

  it("does not count Markdown or HTML section headings as changes", () => {
    const changes = Array.from({ length: 8 }, (_, index) => `Change ${index + 1}`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "1.2.4", note: ["### Features", ...changes].join("\n- ") },
        {
          version: "1.2.3",
          note: `<h3>Fixes</h3><ul>${changes.map((change) => `<li>${change}</li>`).join("")}</ul>`,
        },
      ],
      "1.2.4",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      { version: "1.2.4", items: changes, totalItems: 8 },
      { version: "1.2.3", items: changes, totalItems: 8 },
    ]);
  });

  it("reads handwritten notes with their own <details> as a list", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Older fix\n- Newer fix\n<details><summary>Logs</summary>\n- hidden\n</details>",
      "1.2.3",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      { version: "1.2.3", items: ["Older fix", "Newer fix", "Logs", "hidden"], totalItems: 4 },
    ]);
  });

  it("dates the offered release from the feed and older nightlies by their build day", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "0.0.41-nightly.20260914.1707", note: "- Nightly change 2" },
        { version: "0.0.41-nightly.20260913.1700", note: "- Nightly change 1" },
      ],
      "0.0.41-nightly.20260914.1707",
      "nightly",
      "2026-09-14T18:30:00.000Z",
    );

    expect(result.releaseNotes.map(({ releasedAt }) => releasedAt)).toEqual([
      "2026-09-14T18:30:00.000Z",
      "2026-09-13",
    ]);
  });

  it("dates releases of the YEAR.MMDD.N scheme by the day in their version", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "2026.1201.10", note: "- Change 10" },
        { version: "2026.1130.9", note: "- Change 9" },
      ],
      "2026.1201.10",
      "latest",
    );

    expect(result.releaseNotes.map(({ releasedAt }) => releasedAt)).toEqual([
      "2026-12-01",
      "2026-11-30",
    ]);
  });

  it.each([
    ["2027.105.1", "2027-01-05"],
    ["2027.930.2", "2027-09-30"],
    ["2026.1201.10", "2026-12-01"],
    ["2026.9999.1", undefined],
  ])(
    "dates version %s as %s, since the workflow drops the month's leading zero",
    (version, day) => {
      const [release] = normalizeDesktopUpdateReleaseNotes(
        [{ version, note: "- A change" }],
        "2030.101.1",
        "latest",
      ).releaseNotes;

      expect(release?.releasedAt).toBe(day);
    },
  );

  it("drops releases from other trains before grouping on nightly", () => {
    const releaseNotes = [
      { version: "0.0.41-preview.20260914.1683", note: "- Maintainer test build" },
      { version: "0.0.41-preview.20260913.1669", note: "- Maintainer test build" },
      { version: "0.0.41-nightly.20260914.1707", note: "- Nightly change 2" },
      { version: "0.0.41-nightly.20260914.1700", note: "- Nightly change 1" },
    ];

    const result = normalizeDesktopUpdateReleaseNotes(
      releaseNotes,
      "0.0.41-nightly.20260914.1707",
      "nightly",
    );

    expect(result.releaseNotes.map(({ version }) => version)).toEqual([
      "0.0.41-nightly.20260914.1707",
      "0.0.41-nightly.20260914.1700",
    ]);
    expect(result.omittedReleaseCount).toBe(0);
  });

  // regression: #11753 prerelease entries leaked into a channel's update changelog
  it("keeps only stable releases on the latest channel", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "0.0.42", note: "- Stable change" },
        { version: "0.0.42-nightly.20260915.1710", note: "- Nightly change" },
      ],
      "0.0.42",
      "latest",
    );

    expect(result.releaseNotes.map(({ version }) => version)).toEqual(["0.0.42"]);
  });

  it("counts valid groups before applying the six-release limit", () => {
    const releaseNotes = [
      { version: "1.3.9", note: "- Change 9" },
      { version: "1.3.8", note: "Full changelog: https://example.com/compare/x...y" },
      { version: "1.3.7", note: "- Change 7" },
      { version: "1.3.6", note: "- Change 6" },
      { version: "1.3.5", note: "- Change 5" },
      { version: "1.3.4", note: "- Change 4" },
      { version: "1.3.3", note: "- Change 3" },
      { version: "1.3.2", note: "- Change 2" },
    ];

    const result = normalizeDesktopUpdateReleaseNotes(releaseNotes, "1.3.9", "latest");

    expect(result.releaseNotes.map(({ version }) => version)).toEqual([
      "1.3.9",
      "1.3.7",
      "1.3.6",
      "1.3.5",
      "1.3.4",
      "1.3.3",
    ]);
    expect(result.omittedReleaseCount).toBe(1);
  });

  it("ignores malformed and empty entries instead of throwing", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "1.2.3", note: "- Valid change" },
        { version: "1.2.2", note: "" },
        { version: 42, note: "- Bad version type" },
        { version: "1.2.1", note: { html: "<p>object note</p>" } },
        "not an object",
        null,
      ],
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Valid change"], totalItems: 1 }],
      omittedReleaseCount: 0,
    });
  });

  it("keeps unsupported entities literal, including out-of-range and Object.prototype names", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Broken entity &#9999999999;\n- Mentions &constructor; and &toString;",
      "1.0.0",
      "latest",
    );
    expect(result).toEqual({
      releaseNotes: [
        {
          version: "1.0.0",
          items: ["Broken entity &#9999999999;", "Mentions &constructor; and &toString;"],
          totalItems: 2,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("ignores the Full Changelog paragraph that ends GitHub's generated notes", () => {
    const fullChangelog = (from: string, to: string) =>
      `<p><strong>Full Changelog</strong>: <a class="commit-link" href="https://github.com/pingdotgg/t3code/compare/v${from}...v${to}"><tt>v${from}...v${to}</tt></a></p>`;
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "0.1.3-nightly.20261024.3604",
          note: fullChangelog("0.1.3-nightly.20261023.3592", "0.1.3-nightly.20261024.3604"),
        },
        {
          version: "0.1.3-nightly.20261023.3592",
          note:
            "<h2>What's Changed</h2>\n<ul>\n" +
            '<li>fix(web): A by <a href="https://github.com/a">@a</a> in <a href="https://github.com/pingdotgg/t3code/pull/1">#1</a></li>\n' +
            '<li>fix(web): B by <a href="https://github.com/b">@b</a> in <a href="https://github.com/pingdotgg/t3code/pull/2">#2</a></li>\n' +
            "<li>Full Changelog: links open in the browser in #3</li>\n" +
            "</ul>\n" +
            fullChangelog("0.1.3-nightly.20261023.3579", "0.1.3-nightly.20261023.3592"),
        },
      ],
      "0.1.3-nightly.20261024.3604",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.1.3-nightly.20261023.3592",
          items: [
            "fix(web): A by @a in #1",
            "fix(web): B by @b in #2",
            "Full Changelog: links open in the browser in #3",
          ],
          releasedAt: "2026-10-23",
          totalItems: 3,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("does not split a surrogate pair when truncating a long item", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      `- ${"a".repeat(1198)}🚀trailing`,
      "1.2.3",
      "latest",
    );

    const item = result.releaseNotes[0]?.items[0];
    expect(item).toBe(`${"a".repeat(1198)}…`);
    expect(item?.isWellFormed()).toBe(true);
  });
});
