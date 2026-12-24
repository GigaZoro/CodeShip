# Appearance, themes, and language

On web and desktop, open **Settings → Appearance** to choose a theme and follow the system
appearance, stay in light or dark mode, or choose **Day and night** to switch between light and dark
at the times you set (07:00 and 19:00 by default, on the device's clock). The built-in **Paper & Graphite**
theme is designed as a matched day and night pair. To use different themes for light and dark mode, select
the corresponding preview within each theme. Appearance preferences are saved separately on each
device or browser, unless you [use the same look on all your devices](#the-same-look-on-all-your-devices). Each Settings page has a **Reset page** button in its header to restore that page's defaults.
Rules for what is deleted, and for when threads settle or park, keep your values: change those on their own rows.

On web and desktop, use **Change theme** in the command palette to select a theme without leaving chat.
Press **Cmd+Option+A** on macOS or **Ctrl+Alt+A** on Windows/Linux to open the theme picker directly.
Use **Change appearance** in the command palette to choose System, Light, Dark, or Day and night independently of
the theme. **Cmd+Option+Shift+A** on macOS or **Ctrl+Alt+Shift+A** on Windows/Linux cycles through
those modes. Customize these shortcuts under **Settings → Keybindings**.

On mobile, open **Settings → Appearance**. Mobile has its own themes and text,
code, and terminal preferences. It does not follow environment themes or defaults.

On Android 12 or newer, choose the **Material You** theme in Appearance to use colors from
your wallpaper. Selecting another theme replaces those colors. Like other themes, Material You
can be selected separately for light and dark appearances.
Android uses **Material You Layout** by default unless you have turned it off in Appearance.
It changes shapes, spacing, and controls independently
of the selected theme.

## Density, status colors and accent color

- **Calm preset** (web, desktop and mobile): apply a single quiet setup from **Settings → Appearance** or the **Apply Calm preset** command palette action. On web and desktop it sets **Compact spacing**, **Essentials** thread details, **Older turns** for folding finished work, **Calm** status colors and **Calm** motion; on mobile it sets **Compact spacing** and **Calm** status colors. Notifications stay unchanged, and the diff list lets you **Undo** back to your prior values.
- **Interface density**: **Compact spacing** tightens thread rows, folder headers, chat message gaps and settings rows on web and desktop, and the home thread list on mobile. Every button and row stays easy to hit. **Comfortable** is the default.
- **Status colors** (web, desktop and mobile): **Calm**, the default, shows healthy statuses such as Working, Waiting and Done in gray, each with its own icon, and keeps color for what needs you: amber when you need to answer and red when something failed. On web and desktop it also stops the pulsing status dots and the shimmer on running tools, and quiets borders and long lines of text in chat. **Vivid** gives every status its own color, as before.
- **Accent color** (web, desktop and mobile): pick a color for buttons, selection and focus rings. It applies over any theme, and **Theme** goes back to the theme's own color.

## The same look on all your devices

Appearance preferences are saved separately on each device, unless you turn on **Use the same
appearance and layout on all my devices** at the top of **Settings → Appearance** on web and
desktop. The machine that app is connected to must follow shared settings (**Settings → Machines &
access → Follow shared settings**), and the machines you want to share between must be linked. The
switch says what is missing when it cannot be turned on.

With it on, this device takes the shared profile when it starts and whenever it changes, and every
change you make here is saved to the profile, so your other devices that turned it on take it too.
Turning it on takes the profile as it is, so changes you made here before are replaced; the first
device to turn it on makes its own settings the profile. When the profile brings another language,
a message offers to reload, since the app shows a new language only after a reload.

The profile holds fonts and sizes, word wrap, sidebar grouping and sorting, the Working and manual
steps shelves, confirmations, diff preferences, chat width, interface density, status colors, accent color, effort display, glass opacity, contrast,
identity rail, machine colors, motion, paused indicators, time format, language, composer and send behavior, math rendering and
notifications. Themes, window sizes, browser settings, model favorites and per-project choices stay
on each device.

If you change something while another device changes the profile, or while this device cannot
reach its machine, the newer profile wins and a message says so. A change that could not be saved
is sent again with your next change or when the connection is back. A device with the switch off is
never changed. Mobile does not take part.

## Language

T3.CodeShip's interface is available in English and Ukrainian. On web and desktop, choose a language
under **Settings → General → Language**; the app reloads in that language. On mobile, choose it
under **Settings → Appearance → Language**. **System default** follows your browser, operating
system, or phone language and falls back to English. The language is saved separately on each
device or browser.

The language changes T3.CodeShip's own text, and dates and numbers follow it. Agent replies, your
messages, and names from your projects or git host stay as they are, and T3.CodeShip still writes
English in prompts, commit messages, and pull requests it prepares for you.

## Branch and machine pickers

Git-backed projects show branch, worktree and machine pickers below the composer until you send a
new thread's first message. After that, change them in the thread details card.

## Math

Turn on **Render math** in **Settings → Chat & diffs** to typeset LaTeX in messages and Markdown
previews on web, desktop, and mobile. It reads `$…$`, `$$…$$`, `\(…\)`, and `\[…\]`, outside of code.
Fenced `math` blocks also render. Formulas work in tables, including absolute-value bars.
Dollar amounts such as `$5 and $10` stay text; write `\$` to keep any other dollar sign literal.
Wide formulas scroll horizontally while the surrounding text wraps. Copying a formula or
exporting a table preserves the TeX.

The composer keeps TeX source editable, including when rich text is enabled. The Render math
preference is saved separately on each device.

## Motion

On web and desktop, **Settings → Appearance → Motion** sets how much moves:

- **Off**: panels open and close at once, and spinners, pulses and shimmer stand still.
- **Calm** (default): panels slide briefly, and looping indicators move only in the chat in front of
  you. Side chats, the sidebar, settings, menus and dialogs show them still.
- **Expressive**: panels slide longer, and every looping indicator moves.

**Pause continuous indicators** stops every loop at any motion level. While your operating system
asks for reduced motion, loops always stay still and the switch stays on. The **Pause continuous
indicators** command palette action switches it from anywhere. With reduced
motion, panels also open without sliding. Moving between threads always snaps to the selected
thread's panel state without replaying its transitions.

## Identity rail

On web and desktop, **Settings → Appearance → Identity rail** puts a thin colored line on each
sidebar row and under the chat header, so you can see at a glance which project or machine a chat
belongs to before you type:

- **Project** (default): the project's icon color, or a color picked automatically from its name.
- **Machine**: the machine's badge color, so a machine always shows one color.
- **Off**: no line.

Under the setting, **Machine colors** lets you choose a color for each machine or return it to
**Automatic**, whatever the rail setting is, since the choice also recolors the machine's badge. It
is part of your settings profile, so the badge follows on web, desktop and mobile. Automatic colors
skip the ones you picked, and machine colors never use red or amber.

The colors avoid the reds and ambers that status uses. The project label or machine badge stays
next to the line, and when your system forces its own colors the line becomes a short tag such as
`BB`.

## Custom themes

On web and desktop, choose **Create theme** to adjust a palette, or import a T3.CodeShip or VS Code
theme. The theme editor's color picker lets you select an area of the app to find the color to
change. Its **Contrast** list names each text or control color that falls below WCAG AA on its
background; **Fix** changes only that color's lightness until it passes, **Fix all** fixes every
listed pair at once, and **Undo contrast fix** puts the colors back. A fix turns on **Advanced**
so the fixed color is saved as it is. **Greyscale preview** shows the app without color, to check that nothing relies on hue
alone. Export your theme as JSON to share it.

### Custom CSS

For a change that colors cannot make, open **Custom CSS** in the theme editor. The CSS is saved with
the theme, applies after T3.CodeShip's own styles on web and desktop, and is included in exports. Use
`.dark` or `:root:not(.dark)` to target one appearance.

Custom CSS cannot load files. `@import`, `image-set()`, and `url()` are ignored, except `url()`
with a `data:` address or an `#id`. This keeps an imported theme from sending what is on your screen
to another site. For a full-size image, use a [background image](#background-image).

Class names in the app change between releases. For rules that keep working, target `data-slot`
and other `data-` attributes, such as `[data-chat-header]` or `[data-slot="button"]`.

If a rule hides something you need, run `t3 theme set t3-chat` on the server to switch to a
built-in theme, or press **Cmd+Option+A** on macOS or **Ctrl+Alt+A** on Windows/Linux to pick
another theme.

### Ask an agent

An agent on the same machine as the server can restyle T3.CodeShip for you. Ask it to change the look,
for example "make T3.CodeShip's chat header taller" or "give T3.CodeShip a solarized theme". It publishes
an [environment theme](#environment-themes) with colors and CSS, and web and desktop clients of that
server switch to it. It can also switch them to light, dark, or system mode. The thread must run
in Full access. Ask the agent to set a built-in theme to undo it.

## Environment themes

Environment themes and defaults come from the server serving your web app or the desktop app's
main local environment. With the desktop app's local environment off, they come from the
[background service](./background-service.md) on the same machine while the app is connected to
it. app.t3.codes and other connections do not use them.

Select a published theme in **Settings → Appearance** to follow its palette as the server updates
it. **Duplicate** makes an independent copy you can edit. A saved custom theme with the same ID
takes precedence. If the server stops publishing the selected theme, T3.CodeShip falls back to its
standard theme.

Run this on the server to set a default and switch connected clients to it:

```bash
t3 theme set nightfall
```

Clients that are offline apply it when they reconnect. Each client applies the setting once;
choosing another theme afterward sticks until the next `t3 theme set`. Run the command again to
reapply it, even if the name is unchanged.

`t3 theme clear` removes the default without changing anyone's current theme. `t3 theme show` lists
the default and published themes.

### Publish a theme

Save a theme exported from T3.CodeShip into `~/.t3/userdata/themes/` on the server, or the `themes`
directory under your custom state directory. The filename supplies the theme ID: `nightfall.json`
can be selected with `t3 theme set nightfall`. Keep the filename stable when updating its colors.
Do not use `system`, `light`, `dark`, or a built-in theme's ID.

For an integration that generates a palette, this shorter format also works:

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Set `appearance` to `light` or `dark` and supply hex colors for `canvas` and `accent`. T3.CodeShip
generates the rest. The optional `colors` overrides use the names in the theme editor's advanced
view. An optional `css` string adds [custom CSS](#custom-css).

Write updates to a temporary file and rename it into place so clients never read a partial theme.
Invalid files are not published.

### Background image

A published theme can have a full-size background image. Ask an agent, for example "use
~/Pictures/wallpaper.jpg as T3.CodeShip's background", or save a JPEG, PNG, or WebP file of up to
16 MB beside the theme file: `nightfall.jpg` beside `nightfall.json`. The theme's CSS decides
where the image shows:

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

Delete the image file to remove it.
