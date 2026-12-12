# Web UI

## Primitives

Controls come from [`components/ui`](../../apps/web/src/components/ui), and those exports own
their look. Pick a `variant` or `size`; do not restyle one with `className`. If none fits and the
look is a generic concept, add a variant to the component; a look that belongs to one feature stays
in that feature's own component, not in `components/ui`. Layout classes (width, flex, margin,
position) belong on the parent. `shadcn/no-restyle` fails lint on violations.

Don't style a raw `<button>`, `<input>`, `<select>`, or `<textarea>` to look like a control a
primitive provides. Raw elements are right when the element isn't that control: semantic rows, tabs,
resize handles, swatches, editor surfaces, anything whose behavior or geometry differs by design.

## Styles

Style with Tailwind classes in the component that renders the element.

- Global CSS, in [`index.css`](../../apps/web/src/index.css) or any other stylesheet, is only for
  what classes on the owning component can't express: generated Markdown or imperative DOM, custom
  elements and shadow roots, animations, runtime theme variables, and browser or Electron
  integration.
- No `style={{ ... }}` or inline `<style>` for static values a class covers. Values computed at
  runtime are fine.
- Theme-only rules use `@variant dark` and `@variant light`, not `.dark` selectors.

## Composition

The composer banners are the reference.

- [`ComposerBanner.tsx`](../../apps/web/src/components/chat/ComposerBanner.tsx) exports one object
  of small slots. Slots own their classes, take `className`, and spread the rest of their props,
  merging classes with `cn`. Variants and density are props on `Root`. A slot that needs a control
  renders `Button`.
- [`ComposerBannerStack.tsx`](../../apps/web/src/components/chat/ComposerBannerStack.tsx) composes
  the slots and owns only stack behavior: priority, expand and collapse, dismiss transitions.

Build new UI the same way. Compose or extend a component instead of copying its markup and classes.
When a call site repeats a treatment another one already uses, make it a variant or a slot on the
shared component. A new composer banner or notice uses the `ComposerBanner` slots.

## Chat layout

A chat can be a narrow pane in a wide window. Derive the composer and timeline gutters
from the same `[data-chat-canvas]` container and logical insets. A banner takes space in
the layout. Find, the minimap and floating controls must respect the remaining message area
and leave the composer clickable. The `--chat-rail-*` values align expanded work and its
summary even when a virtualized group spans multiple rows.

`InlineStatusRow` centers its icon in one line of text (`1lh`). Keep controls separate from
the shrinking label and the live announcement separate from the clock. A clipped label gets
one way to read it in full. Use an existing Details action when it already shows that content.
Approvals stay in the composer stack so the command and decision remain together even when
the editor is unavailable.

## Claim a slot or remove one

The user reads these surfaces all day, so each holds a fixed number of things. **Removal-first:**
propose a removal or merge before proposing any new always-visible UI item, control, badge, or
section. A new feature claims an existing slot or removes something to make room; it does not add
one more always-visible item.

- A thread notice goes through the one notice slot,
  [`resolveThreadNoticeSlot`](../../apps/web/src/components/chat/threadNoticeSlot.logic.ts), which
  ranks it against the thread's other notices.
- A sidebar row's state goes through its one status,
  [`resolveThreadRowStatus`](../../apps/web/src/components/sidebar/threadRowStatus.tsx), and its
  single row marker goes through
  [`pickRowMarker`](../../packages/client-runtime/src/state/sidebarRowMarker.ts) (with overflow
  markers moving to `ThreadHoverCard`, reachable by keyboard focus on web and long-press on
  mobile), not a second badge or dot.
- A thread detail goes in
  [`THREAD_DETAILS_ITEMS`](../../apps/web/src/components/chat/threadDetailsItems.ts), hidden by
  default unless it replaces a default row.
- A rail destination goes in `SIDEBAR_NAV_DESTINATIONS`, and a composer control in
  `COMPOSER_RESTING_CONTROLS` (non-resting controls in `COMPOSER_NON_RESTING_CONTROLS`).

[`uiSlotLimits.test.ts`](../../apps/web/src/uiSlotLimits.test.ts) ratchets the caps on
default-visible thread details, the nav rail, and composer controls at rest: a cap may only go down,
and the test fails if the live count drops below its cap so every removal lowers the cap
permanently. Raising a cap requires the user's explicit agreement, quoted in the change description.
Every hidden-by-default thread-details item, non-resting composer control, and rail destination
stays reachable from the command palette (with its shortcut where one exists), guarded by
[`CommandPaletteReachability.browser.test.tsx`](../../apps/web/src/components/CommandPaletteReachability.browser.test.tsx).

## Handlers in large components

V8 gives every closure created in one render a single shared scope. A memoized handler keeps
the scope of the render that created it, and that scope holds the other memoized values of that
render. When handlers in one component change at different times, each keeps an older scope that
holds older handlers, and old renders, with their server config and thread data, stay in memory
for as long as the component is mounted. React Compiler's memoized closures do the same.

In large, long-lived components such as `ChatView` and `ChatComposer`, write handlers as plain
functions and wrap them with [`useStableCallback`](../../apps/web/src/hooks/useStableCallback.ts)
only where they leave the component: props, hook dependency arrays, and effect or memo bodies.
Calls inside the component keep the plain function, so work that resumes after an `await` still
acts on the render it started in. A function that a child calls during render, or after an
`await`, comes from a module-level factory memoized on its inputs, so its closure keeps only
those inputs.

## React Compiler

The compiler memoizes a component or hook only when it can prove the code follows React's rules.
Anything it can't prove, such as reading a ref during render or calling `setState` from an effect,
makes it skip the whole function without a build error. Lint reports each skip as a
`react(...)` warning with the note "React Compiler skipped optimizing this component or hook".

Every file under `apps/web/src` must compile. Lint makes those rules errors there, and
`t3code/no-manual-memo` rejects `useMemo` and `useCallback`, which the compiler makes redundant;
no upstream rule bans them outright. It also rejects `"use memo"`. The compiler withholds a cache
scope when a value reaches plain function calls on both sides of a hook call. A `"use memo"`
helper forces one, but hides the ordering problem. Fix the order instead: plain uses of a value go
before the hook, or the helper is inlined. A `use*` helper that calls no hook is compiled as a
plain function and caches nothing, so a derived-value helper reads its source hook itself instead
of taking the value as an argument. `t3code/no-hookless-use-function` rejects a `use*` function
that calls no hook. Lint misses some bailouts, notably `try` with `finally` and
`throw` inside `try`, so [`reactCompilerCoverage.test.ts`](../../apps/web/src/reactCompilerCoverage.test.ts)
compiles every file and fails on any skip. Async handlers rarely need `try`: an
atom command settles into a result, so cleanup can follow the `await`. `useStableCallback` still
marks handlers that leave a large component, as described above.

## React Compiler scopes

The compiler assumes a call may mutate its arguments, so a component-local array passed to a call joins that call's memo scope and takes all of its dependencies: a new call given the local `remarkPlugins` array made `ChatMarkdown` recreate its incremental parser on every token, and nothing failed. On a hot render path pass module-level values or primitives, then compile the file and read the `if ($[n] !== dep)` guards (`babel.transformSync` with `babel-plugin-react-compiler`, `parserOpts.plugins: ["typescript", "jsx"]`); `check:changed` only proves the file compiles. A scope whose range spans a hook call is not memoized, so a value built before `useAtomValue` and used after it is fresh every render. `JSON` is an untyped global, so `JSON.parse` and `JSON.stringify` results count as mutable and do not memoize. Mobile tests compile with the compiler, so a `toBe` identity assertion in a hook test catches both.

## Modal detection

Base UI `AlertDialog` renders `role="alertdialog"` with no `aria-modal`; a check for focus inside a dialog must include it (`apps/web/src/lib/modalDialog.ts`).
