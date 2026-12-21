/**
 * Counter keys: `<area>:<control>` for a click, such as `nav:usage` or `composer:run`, and
 * `cmd:<source>:<command>` for a command run. Never the text a person typed or read.
 */
import { projectScriptIdFromCommand } from "@t3tools/shared/projectScripts";

import { COMMAND_SOURCES, type CommandSource } from "../shortcuts/commandRuns";

const USAGE_ID_ATTRIBUTE = "data-ui-usage";

const AREA_SELECTORS = {
  nav: '[data-ui-usage-area="nav-rail"]',
  details: "[data-thread-details-panel]",
  // A composer popup outside the shell (the run chip's picker) joins the area with this mark.
  composer: '[data-slot="composer-shell"], [data-ui-usage-area="composer"]',
} as const;
export type UsageArea = keyof typeof AREA_SELECTORS;
/** In the order the settings page and the export list them. */
export const USAGE_AREAS = Object.keys(AREA_SELECTORS) as ReadonlyArray<UsageArea>;

const INTERACTIVE_SELECTOR = [
  `[${USAGE_ID_ATTRIBUTE}]`,
  "button",
  "a[href]",
  "summary",
  "input",
  "select",
  '[role="button"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
].join(",");

/**
 * The hidden checkbox a switch or checkbox keeps for forms. A click on their label reaches it as
 * a second click, after the one the label or the visible control counted.
 */
const FORM_MIRROR_SELECTOR = 'input[aria-hidden="true"]';

/** Typing goes into these; their clicks are not choices, so they are never counted. */
const TEXT_ENTRY_SELECTOR = 'input:not([type="checkbox"]):not([type="radio"]), select, textarea';

/** Sections an unlabeled control is counted under, so it does not share one "unlabeled" bucket. */
const SECTION_ATTRIBUTES = [
  "data-thread-relationships-panel",
  "data-thread-side-chats-panel",
  "data-thread-details-pr-list",
  "data-thread-automations-panel",
  "data-composer-banner-surface",
] as const;
const SECTION_SELECTOR = SECTION_ATTRIBUTES.map((attribute) => `[${attribute}]`).join(",");

const MAX_ID_LENGTH = 48;

function normalizeId(raw: string): string | null {
  // Digits mark counts, PR numbers and times; folding them keeps "3 queued" and "4 queued" one control.
  const id = raw.trim().replace(/\s+/g, " ").replace(/\d+/g, "#").slice(0, MAX_ID_LENGTH);
  return id.length > 0 ? id : null;
}

function sectionName(control: Element, container: Element): string | null {
  const section = control.closest(SECTION_SELECTOR);
  if (section === null || !container.contains(section)) return null;
  const attribute = SECTION_ATTRIBUTES.find((name) => section.hasAttribute(name));
  return attribute ? attribute.slice("data-".length) : null;
}

/** The id the control was given, or null when nothing names it. */
function labeledId(control: Element): string | null {
  const explicit = control.getAttribute(USAGE_ID_ATTRIBUTE);
  if (explicit) return normalizeId(explicit);
  // A list built from optional parts can start with a space: " composer.workspace".
  const shortcut = control.getAttribute("data-composer-shortcut")?.split(/\s+/).find(Boolean);
  return shortcut ? normalizeId(shortcut) : null;
}

function controlId(control: Element, container: Element): string {
  const labeled = labeledId(control);
  if (labeled !== null) return labeled;
  // Never a label or the visible text: aria-label and title can hold a thread title, branch or path.
  const role = control.getAttribute("role") ?? control.tagName.toLowerCase();
  const section = sectionName(control, container);
  return section ? `${section} ${role}` : `unlabeled ${role}`;
}

/** The counter key for a click on `target`, or null when it is outside the counted areas. */
export function resolveUsageTarget(target: Element | null): string | null {
  if (target === null || target.matches(FORM_MIRROR_SELECTOR)) return null;
  for (const area of USAGE_AREAS) {
    const container = target.closest(AREA_SELECTORS[area]);
    if (container === null) continue;
    const control = target.closest(INTERACTIVE_SELECTOR);
    if (control === null || !container.contains(control)) return null;
    if (control.matches(TEXT_ENTRY_SELECTOR)) return null;
    return `${area}:${controlId(control, container)}`;
  }
  return null;
}

/**
 * The counter key for a click a person made. Code that calls `element.click()` (a shortcut that
 * opens a picker) is not a click; the command it runs for is counted where it is dispatched.
 */
export function usageKeyForClick(event: Event): string | null {
  if (!event.isTrusted) return null;
  return resolveUsageTarget(event.target instanceof Element ? event.target : null);
}

/**
 * Controls in the counted areas under `root` that would count as `unlabeled`: no usage id and
 * no section to count under. Described for a test failure, so a new control cannot land uncounted.
 */
export function findUnlabeledUsageControls(root: ParentNode = document): string[] {
  const gaps = new Set<string>();
  for (const area of USAGE_AREAS) {
    const containers = [
      ...(root instanceof Element && root.matches(AREA_SELECTORS[area]) ? [root] : []),
      ...root.querySelectorAll(AREA_SELECTORS[area]),
    ];
    for (const container of containers) {
      for (const control of container.querySelectorAll(INTERACTIVE_SELECTOR)) {
        if (control.matches(`${TEXT_ENTRY_SELECTOR}, ${FORM_MIRROR_SELECTOR}`)) continue;
        if (labeledId(control) !== null) continue;
        if (sectionName(control, container) !== null) continue;
        const name =
          control.getAttribute("aria-label") ?? control.textContent?.trim().slice(0, 40) ?? "";
        const role = control.getAttribute("role") ?? control.tagName.toLowerCase();
        gaps.add(`${area}: ${role} "${name}"`);
      }
    }
  }
  return [...gaps];
}

const COMMAND_KEY_PREFIX = "cmd:";

/** A project script's command carries the person's script id, so every script counts as one. */
export function commandUsageKey(command: string, source: CommandSource): string {
  const id = projectScriptIdFromCommand(command) === null ? command : "script.run";
  return `${COMMAND_KEY_PREFIX}${source}:${id}`;
}

export function parseCommandUsageKey(
  key: string,
): { readonly source: CommandSource; readonly command: string } | null {
  if (!key.startsWith(COMMAND_KEY_PREFIX)) return null;
  const rest = key.slice(COMMAND_KEY_PREFIX.length);
  const separator = rest.indexOf(":");
  const source = COMMAND_SOURCES.find((name) => name === rest.slice(0, separator));
  return source === undefined ? null : { source, command: rest.slice(separator + 1) };
}
