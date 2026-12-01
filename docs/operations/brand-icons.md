# Brand icons

How to check a brand-mark change before you export it (see "The mark" in [Development](./development.md)), and where CodeShip draws the mark.

## Bench a mark candidate

Check a new mark at the sizes CodeShip draws it at before you export it:

```sh
vp run icons:bench                                   # every cut in brandMark.ts, with even-grid variants
vp run icons:bench -- --candidate "wide=M2 2h28v28h-28z"
vp run icons:bench -- --candidates candidates.json   # { "name": "<path data>", ... }
```

Candidates are SVG path data on the mark's 32-unit grid; with none given, the bench takes every cut in `packages/shared/src/brandMark.ts`. Tiles are drawn with the same generator as `assets/prod/logo.svg`. For each one the bench also adds an even-grid variant (every vertex snapped to an even coordinate, odd ones moving away from the centre) unless you pass `--no-even`. It writes a contact sheet to `.t3/icon-bench/contact-sheet.png` (`--out` changes it) with, per candidate:

- the bare mark and the app tile at 16, 20, 24, 32, 40, 48, 64, 128 and 1024 px, at 1x and 2x;
- the 16 px rendition zoomed 8x, a blurred and a greyscale tile, Android circle and squircle masks on the launcher foreground, the iOS icon under its mask, and the tile in a Dock row.

It prints, per size and DPR, the share of inked pixels that are anti-aliased (soft px) and the share of the mark's coverage that lands on them (soft ink), then the gates: soft ink at most 45% at 16 px 1x and 55% at 20 px 1x. `--strict` exits non-zero when a gate fails.

A 32-unit coordinate lands on a pixel edge at 16 px only when it is even, so odd coordinates blur the favicon and the 16 px marks. At 20 px, the web's most common mark size, a unit is 0.625 px and even coordinates land on fifths of a pixel, so snapping to the even grid can make 20 px worse. A mark worth shipping passes both gates. The bench renders with sharp (librsvg), so its figures are the reference: other renderers anti-alias slightly differently.

## Where the mark and the app tile are drawn

Sizes are CSS px (web), dp or pt (mobile), or file pixels (generated icons). At 2x and 3x DPR the device draws two or three times as many pixels.

| Surface                   | Where                                                                                                          | What                    | Size                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------- |
| Web sidebar header        | `CodeShipBrand` in `apps/web/src/components/sidebar/SidebarChrome.tsx`                                         | mark                    | 20 (`size-5`)                   |
| Web standalone pages      | `apps/web/src/components/ui/standalone-page.tsx`                                                               | mark                    | 24 (`size-6`)                   |
| Web welcome wizard        | `apps/web/src/components/onboarding/WelcomeWizard.tsx`                                                         | mark                    | 32 (`size-8`)                   |
| Web hosted empty state    | `apps/web/src/components/HostedEmptyState.tsx`                                                                 | mark                    | 20 (`size-5`)                   |
| Web timeline rows         | `V2LifecycleRow.tsx`, `TimelineToolActivityIcon.tsx` in `apps/web/src/components/chat`                         | mark                    | 16 (`size-4`)                   |
| Web source-control app    | `SourceControlAppAccessNotice.tsx`, `settings/SourceControlAppSignInSettings.tsx` in `apps/web/src/components` | tile (180 px PNG)       | 16 (`size-4`), 40 (`size-10`)   |
| Web boot screen           | `#boot-shell-logo` in `apps/web/index.html`                                                                    | tile                    | 64                              |
| Browser tab               | `favicon.ico` (16–256), `favicon-16x16.png`, `favicon-32x32.png`                                               | tile                    | 16, 32                          |
| Web app manifest          | `apps/web/public/manifest.webmanifest`                                                                         | tile                    | 32, 180                         |
| Apple touch icon          | `apple-touch-icon.png`                                                                                         | tile                    | 180                             |
| Marketing site            | footer in `apps/marketing/src/layouts/Layout.astro`; `pages/download.astro`                                    | tile                    | 20 (1x–3x), 28, 64              |
| macOS Dock and Finder     | `*-macos-1024.png`, Icon Composer `text.svg`                                                                   | tile                    | 16–1024 (system scales)         |
| Windows                   | `*-windows.ico`                                                                                                | tile                    | 16, 24, 32, 48, 64, 128, 256    |
| Windows tray              | `apps/desktop/src/window/DesktopTray.ts`, from the `.ico`                                                      | tile                    | 16 (more at higher scaling)     |
| Linux desktop entry       | `*-universal-1024.png`, theme icon in `apps/desktop/src/app/DesktopLinuxUrlHandler.ts`                         | tile                    | 256                             |
| iOS home screen           | `*-ios-1024.png`, Icon Composer project                                                                        | tile                    | 60 pt (2x, 3x), 1024            |
| Android launcher          | `apps/mobile/assets/android-icon-foreground.png` with background layers                                        | mark on tile            | 108 dp canvas, 432 px; mark 48% |
| Android themed icon       | `android-icon-mark.png`                                                                                        | mark                    | 108 dp canvas, 432 px           |
| Android notification      | `android-notification-icon.png`                                                                                | mark                    | 24 dp, 96 px canvas; mark 2/3   |
| Android splash            | `android-splash-icon-*.png`                                                                                    | mark on tile            | 1152 px                         |
| Mobile loading screen     | `BrandMark compact` in `apps/mobile/src/components/LoadingScreen.tsx`                                          | tile (`*-ios-1024.png`) | 32, corner radius 10            |
| Mobile brand title        | `apps/mobile/src/components/CompactBrandTitle.tsx`                                                             | mark                    | 22 × Android control scale      |
| Mobile work log           | `apps/mobile/src/features/threads/thread-work-log.tsx`                                                         | mark                    | 14                              |
| iOS widget, Live Activity | `T3Mark` in `apps/mobile/src/widgets/AgentActivity.tsx`                                                        | mark                    | 11, 13, 14, 15 tall             |
