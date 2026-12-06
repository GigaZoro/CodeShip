import { EnvironmentId, type ServerProviderSkill } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSkillsView,
  canToggleSkill,
  type SkillsSearch,
  validateSkillsSearch,
} from "./skillsPage.logic";

const skill = (name: string, scope = "user"): ServerProviderSkill => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  scope,
  enabled: true,
});

const mac = { environmentId: EnvironmentId.make("mac"), label: "Mac" };
const pc = { environmentId: EnvironmentId.make("pc"), label: "PC" };

function view(search: SkillsSearch = {}) {
  return buildSkillsView({
    machines: [
      {
        machine: mac,
        agents: [
          {
            key: "claude",
            provider: "Claude",
            skills: [skill("plan"), skill("review"), skill("deploy", "project")],
          },
          { key: "codex", provider: "Codex", skills: [skill("lint")] },
        ],
      },
      {
        machine: pc,
        agents: [{ key: "claude", provider: "Claude", skills: [skill("Review")] }],
      },
    ],
    search,
  });
}

const missingByName = (result: ReturnType<typeof view>, label: string) =>
  Object.fromEntries(
    result.columns
      .find((column) => column.machine.label === label)!
      .groups.flatMap((group) => group.skills)
      .map((row) => [row.skill.name, row.missingOn.map((machine) => machine.label)]),
  );

describe("buildSkillsView", () => {
  it("flags machine-wide skills that the same agent lacks on another shown machine", () => {
    expect(missingByName(view({ showSame: true }), "Mac")).toEqual({
      plan: ["PC"],
      review: [],
      // Project skills follow the checkout, and PC has no Codex to compare with.
      deploy: [],
      lint: [],
    });
  });

  it("shows only differences by default, and stops comparing once one machine is left", () => {
    const differences = view();
    expect(differences.differencesOnly).toBe(true);
    expect(differences.differing).toBe(1);
    expect(differences.shown).toBe(1);
    expect(missingByName(differences, "Mac")).toEqual({ plan: ["PC"] });

    const everything = view({ showSame: true });
    expect(everything.differencesOnly).toBe(false);
    expect(everything.shown).toBe(5);

    const macOnly = view({ hideMachine: ["pc"] });
    expect(macOnly.comparing).toBe(false);
    expect(macOnly.differencesOnly).toBe(false);
    expect(macOnly.columns.map((column) => column.machine.label)).toEqual(["Mac"]);
    expect(macOnly.shown).toBe(4);
  });

  it("keeps an agent that answered with no skills, so what the other machine has differs", () => {
    const result = buildSkillsView({
      machines: [
        {
          machine: mac,
          agents: [{ key: "claude", provider: "Claude", skills: [skill("deploy")] }],
        },
        { machine: pc, agents: [{ key: "claude", provider: "Claude", skills: [] }] },
      ],
      search: {},
    });
    expect(result.differing).toBe(1);
    expect(result.identical).toBe(0);
    expect(result.differencesOnly).toBe(true);
    expect(missingByName(result, "Mac")).toEqual({ deploy: ["PC"] });
    // The empty agent has nothing to list, so it neither adds a group nor a filter choice.
    expect(result.columns.find((column) => column.machine.label === "PC")?.groups).toEqual([]);
    expect(result.agents).toEqual([{ key: "claude", provider: "Claude" }]);
  });

  it("counts a skill that drifts across several machines once", () => {
    const laptop = { environmentId: EnvironmentId.make("laptop"), label: "Laptop" };
    const result = buildSkillsView({
      machines: [
        { machine: mac, agents: [{ key: "claude", provider: "Claude", skills: [skill("plan")] }] },
        { machine: pc, agents: [{ key: "claude", provider: "Claude", skills: [skill("plan")] }] },
        {
          machine: laptop,
          agents: [{ key: "claude", provider: "Claude", skills: [skill("lint"), skill("fmt")] }],
        },
      ],
      search: {},
    });
    // plan is on two machines and lint and fmt on one: three skills, four flagged rows.
    expect(result.shown).toBe(4);
    expect(result.differing).toBe(3);
    expect(result.identical).toBe(0);
  });

  it("counts skills every machine has as identical, and shows them when asked", () => {
    const both = (search: SkillsSearch) =>
      buildSkillsView({
        machines: [mac, pc].map((machine) => ({
          machine,
          agents: [
            {
              key: "claude",
              provider: "Claude",
              skills: [skill("plan"), skill("review"), ...(machine === mac ? [skill("only")] : [])],
            },
          ],
        })),
        search,
      });
    const narrowed = both({});
    expect(narrowed.differing).toBe(1);
    expect(narrowed.identical).toBe(2);
    expect(narrowed.shown).toBe(1);
    expect(both({ showSame: true }).shown).toBe(5);
    // Other filters decide what is counted, so the count matches what the filter leaves.
    expect(both({ q: "only" }).differing).toBe(1);
    expect(both({ q: "plan" })).toMatchObject({
      differing: 0,
      identical: 1,
      differencesOnly: false,
    });
  });
});

describe("validateSkillsSearch", () => {
  it("keeps known filters and drops malformed ones", () => {
    expect(
      validateSkillsSearch({
        q: "  ",
        status: "broken",
        hideAgent: ["codex", "codex", 3],
        hideSource: ["personal", "nope"],
        hideMachine: "pc",
        showSame: "true",
      }),
    ).toEqual({ hideAgent: ["codex"], hideSource: ["personal"] });
  });
});

describe("canToggleSkill", () => {
  it.each([
    ["a personal skill", skill("plan"), "personal", true],
    ["a project skill", skill("deploy", "project"), "project", true],
    ["a plugin skill", skill("plugin:plan"), "personal", false],
    ["a skill bundled with an app", skill("slides"), "app", false],
    ["a system skill", skill("skill-creator", "system"), "system", false],
  ] as const)("%s", (_label, entry, source, expected) => {
    expect(canToggleSkill({ skill: entry, source })).toBe(expected);
  });
});
