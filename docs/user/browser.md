# Built-in browser

T3.CodeShip includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, tabs you open for a remote environment can also load locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3.CodeShip's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts).
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Quiet by default**: On desktop, tabs an agent opens start muted (unmute one from its tab menu), and files the agent downloads stay out of your Downloads folder. A download you start yourself in the page is saved there and shown in your file manager. A download that begins on its own, such as one a page prepared for a minute, follows whoever used the tab last. A download the agent has no way to receive is cancelled instead of asking you where to save it. An agent's right-click opens no menu on your screen. Neither does yours within a few seconds of input from the agent, or from someone who controls the tab on another device, so wait a moment and right-click again.
- **Sound in your tabs**: On desktop, a tab of yours goes silent when an agent uses it. If it is already playing something, that goes on until the agent opens another page there. Click or type in its page to hear it again. Once you mute or unmute it from its tab menu, agents leave it that way.
- **Uploads**: On desktop, a page the agent uses sends its file requests to the agent, or to whoever controls it from another device, and no file picker opens on your screen. Click the page's upload button yourself to pick a file. If no picker opens because the page was still busy with an agent's input, click the button again.
- **Pop-ups**: On desktop, a window that opens from a page the agent uses waits, silent, until T3.CodeShip is in front, and then appears without taking the focus. Click it to use it, for example to finish signing in.
- **Questions from a page**: On desktop, a page an agent uses, your own tabs included, cannot put its questions over your work. The agent answers the page's own message boxes, or they are cancelled when no agent is connected; click the page to answer one yourself, and the agent then leaves it to you. New requests for your location, camera, microphone or clipboard, links to other apps, untrusted certificates and passkeys are declined; what you allowed a site before stays allowed. To allow something new, click in the tab or press **Reload** yourself, and the page can ask you.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.
