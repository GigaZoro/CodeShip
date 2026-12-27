# Messages and context

Give the agent a task in the composer. Add files, quote a previous response, or
include a skill when the task needs more context.

Messages can contain up to 120,000 characters. Longer drafts stay in the composer
so you can shorten them or split them into several messages.

Pasting 32 KiB or more of text adds that fragment as a text-file attachment so
the agent can inspect it without filling the model context. A smaller paste also
becomes an attachment when inserting it would exceed the message limit. On a
hardware keyboard, use `Cmd+Shift+V` on Apple devices or `Ctrl+Shift+V` elsewhere
to keep a large paste editable in the composer instead.

## Formatting

The composer writes Markdown and shows it styled as you type. When your cursor
is on styled text, its Markdown shows instead, such as `**bold**`, and the
markers edit like any other text: delete them to remove the style, or change
`**` to `*` for italic. The style updates when your cursor leaves. To write
plain Markdown with no styling, turn off **Settings → Chat → Rich text
composer**. Lines starting with `- `, `1. `, `- [ ] `, `> `, `# ` or `---`
become lists, task lists, quotes, headings and rules; ` ``` ` followed by Enter
opens a code block. What you typed is what the agent receives, markers and
numbering included, and `#1234` without a space still looks up a pull request.

Some styled text containing or touching literal Markdown characters, such as a
bold `path\` or `2*3`, keeps its styling without showing markers. Use formatting
shortcuts or turn off rich text to edit the formatting of those ranges.

Enter sends. In a list or quote, **Shift+Enter** continues it, and Shift+Enter
on an empty line moves out one level, then leaves it; **Tab** nests a list item
under the one above and **Shift+Tab** moves it back out. In a code block, Enter
starts a new line at the current indentation, **Tab** and **Shift+Tab** indent
the selected lines, and a closing ` ``` ` followed by Enter, or two blank lines
at the end, leave the block. **Backspace** at the start of a code block turns it
back into plain lines. Choose the language in a code block's corner to change
it. Very large code blocks are shown without syntax highlighting.

## Attach files

Attach up to 100 files per message. Each image can be up to 10 MiB, with at most
80 MiB of images in one message. Other files, including videos, can be up to
50 MiB each, subject to the environment's upload support and limit. The agent
receives them on the environment's machine. Provider and model limits still
apply, including images already in the conversation. A video attachment gives
the agent a file path; only [Antigravity](./providers-antigravity.md#skills-and-attachments)
sends supported videos to Gemini models as video.

Uploads begin when you add an attachment. All uploads must finish before the
message can send. Retry or remove a failed upload. On web and desktop, reloading
before an upload finishes requires you to attach that file again.

You can drag or paste images into the web or desktop composer. HEIC and HEIF
photos are converted to JPEG there and when selected from the mobile photo
library; photos over the image limit are also resized to fit. On mobile, you can
also send files to T3.CodeShip through another app's system share sheet.
On Android, you can also drag images from another app into the message input
in split screen.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

On web and desktop, choose **Settings → Chat & diffs → Follow-up behavior** to decide
what a message sent while the agent works does: **Steer** adds it to the running turn,
**Queue** sends it when the turn ends, and **Stop and send** stops the turn and sends it
in its place. Stop and send needs an agent that can restart a turn, such as Codex,
OpenCode, or Cursor; with Claude and others it steers instead. The setting applies to
this client; already queued messages keep their place. Queued messages
are saved on the server and can be edited or removed before they send.
When Enter sends, `Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux uses
the alternate action: it steers when your default is Queue and queues otherwise.
To pick any of the three for one message, open the arrow next to the send button.

A slash command such as `/compact` or `/context` waits for the current turn to
finish, because a command steered into a turn would replace the agent's task.
Sending a queued command now moves it to the front of the queue. [Goal](#goals)
commands are the exception: some can stop the current turn.
If your **Send shortcut** requires `Cmd+Enter` or `Ctrl+Enter`, that shortcut uses
your default follow-up behavior; add **Shift** to use the opposite action. This
applies only to multiline messages when you choose the multiline send option.

Use `Cmd+Shift+Enter` on macOS or `Ctrl+Shift+Enter` on Windows and Linux to send
the oldest queued message as a steer. This leaves the current draft intact and
requires an active turn that supports steering. If that shortcut sends the opposite
action for your draft, move focus outside the composer to steer the queued message. Change
`thread.steerQueuedMessage` in **Settings → Keybindings** to use another shortcut. To make
`Cmd+Enter` or `Ctrl+Enter` steer the oldest queued message when the composer is empty, add
this rule to your [keybindings file](keybindings.md#edit-the-configuration-file):

```json
{
  "key": "mod+enter",
  "command": "thread.steerQueuedMessage",
  "when": "composerFocus && turnRunning && composerEmpty"
}
```

Press `Option+Up` on macOS or `Alt+Up` on Windows and Linux with the cursor at the
start of the composer to edit the most recently queued message. Change
`thread.editQueuedMessage` to use another shortcut.

Mobile has the same choice under **Settings → Chat**. While a turn is
running the send button shows which action it will take. Long-press it to choose
another action for a single message. From a hardware keyboard, `Cmd+Return`
(`Ctrl+Return` on Android) uses the other action, or `Cmd+Shift+Return`
(`Ctrl+Shift+Return`) when Return inserts a new line. The button only offers Steer, and
Stop and send, when the running agent supports them.

## Queue messages for an offline machine

Mobile keeps local copies of draft attachments, so you can preview them and queue
messages while disconnected. Uploads resume when you reconnect. Drafts and queued
messages survive app restarts. Signing out of T3 Connect keeps that work on your
device until you sign back into the same account.

On web and desktop, a plain-text message to an existing thread whose machine is
offline waits in that browser or app: the send button reads **Queue until … reconnects**.
The waiting messages show above the composer, where **Edit** puts one back in the
composer and **Cancel** drops it. They send in order once the machine is back, behind
a run that is still going, and a message the machine refuses stays there with the
reason. All open tabs and windows of that browser or app share the waiting messages: you can
edit or cancel one in any of them, and each is sent once. If the browser has no room to keep a
message, your text stays in the composer and a notice says so. Attachments and context still
need the machine connected.

So do changes to a message already queued on that machine, and the commands `/side`,
`/btw` and Codex `/feedback`. Sending one of these while it is offline sends nothing:
your text stays in the composer, an edit stays open, and a notice says why. `/clear` and
`/usage-limits` work right away, and a message you queue after `/clear` starts the fresh
session.

## Custom models

On web and desktop, use Settings → Providers & models → **Models** to add an unlisted model with a custom
name and options. Only options supported by the provider integration affect turns. Antigravity
uses its account catalog and does not support custom models.

To rename a built-in model on every client, edit the server's `settings.json` in its `userdata`
directory. Add a custom model entry with the built-in model ID and a new name under that provider
instance:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Model defaults

T3.CodeShip remembers your provider, model, and model options for new threads. A
project's configured model takes precedence; resetting that project setting
returns to the remembered selection. [Auto](./thread-sidebar.md#inspect-agent-work)
runs the provider and model you choose in **Settings → Providers & models** and picks the
account for you.

Leaving reasoning level or service tier unset uses the provider's own configuration.

## Quote an assistant response

On web and desktop, select text within one assistant response and choose
**Cite in composer**. You can add a comment about the quote and write instructions
around it.

Select the quote in a draft or sent message to return to its source. If the source
is unavailable or has changed, the saved quote remains readable.

The chip shows your comment when it has one, or a short quote preview otherwise. Use the pencil
button to add or change the comment. To remove the citation, place the caret beside its chip and
delete it like other inline context. Copying, reloading, and restoring a
[stashed prompt](#prompt-stash) keep each comment
with its quote, and sending tells the agent which words were quoted and which comment you wrote.
The quoted text and comment count toward the message limit.

On mobile, long-press an assistant response, adjust the text selection, and choose
**Cite** to insert a quote at the composer cursor. If the passage appears more than
once in that section, choose its source occurrence. Select more surrounding text
if a short passage appears too often. Tap a quote in a draft to add
or edit its comment, or to remove it. To open the source message, tap a quote in
a draft or sent message, then choose **Go to message**.

## Star messages

Use the star near **Copy** on a prompt or reply to bookmark it. Select the star
again to remove the bookmark. Stars sync across devices connected to the same
environment, and a thread can hold up to 200. A message loses its star when it
is rolled back or sent back to the queue.

On web and desktop, select a star marker in the minimap to jump to a bookmark in
loaded history. To find any bookmark in the thread, open **Outline → Starred**.
The command palette also has **Jump to next starred message**. On mobile,
tap the star in the thread header to open the list. Use **Unstar message** next
to a list entry to remove its bookmark directly.

## Recall a sent prompt

Press `ArrowUp` in an empty composer to bring back the last prompt you sent in this thread. Press
`ArrowUp` again to go further back, and `ArrowDown` to come forward. Moving forward past the newest
prompt clears the composer. Recall walks the prompts loaded in the thread. Attachments, terminal
context, and other extras from the original message are not restored, only the text you typed. A
composer that holds an attachment or a picked element does not count as empty.

When the composer has text, the arrow keys move the caret as usual. Recall takes over only while
the text is an unedited recalled prompt, with the caret on the first visual line for `ArrowUp` or
the last visual line for `ArrowDown`, counting wrapped lines. Editing a recalled prompt turns it
into a normal draft.

## Suggested next prompt

Turn on **Suggest next prompt** in Settings > Labs. After a Claude or Codex turn completes, the
empty composer shows a predicted next message. Press `Tab` to fill it in, then edit or send it, or
press `Escape` to dismiss it. Each suggestion is one extra request that reuses the turn's prompt
cache, so it uses a little of your plan's usage. Claude skips suggestions on the first turn of a
thread and near usage limits. Codex needs version 0.165 or later; if T3.CodeShip manages
Codex, update it in Settings > Providers & models. Codex follows a change to the setting at once; open Claude
threads follow it after they restart. Suggestions show on web and desktop.

## Edit an earlier prompt

Choose **Edit from here** beneath a sent message to rewind
the conversation to before that message. On mobile it is the pencil button under the message. Choose **Edit and keep files** to
leave workspace files as they are, or **Edit and undo file changes** to put the workspace back
to its checkpoint from before that message. That also undoes edits you made yourself.
File restore is only offered for threads running in a worktree, and it is
refused when another thread or agent session also uses that directory, a folder
inside it, or a folder that contains it, since
restoring would erase their changes. Completed subagents belonging to the reverting
thread do not block restoring that same worktree, provided they have no queued or
active work, pending requests, or background tasks. A thread that works in the project
directory rewinds the conversation only. The selected prompt returns to the composer for editing and
resending, with everything it was sent with: attachments, review comments, terminal text, page
annotations, mentions and the answer it replies to. Any unsent draft stays above the restored
prompt. If that draft already replies to an answer, it keeps its own reply.

When going back takes longer than two minutes, or the server's answer is lost with the connection,
a note above the composer says so and you can type again. The prompt still returns, below what you
typed, as soon as the conversation has gone back. **Retry** then leaves sending it to you. Keep the
app open until the prompt is back.

This removes the selected message and later conversation from the active thread
and provider history. It does not undo external actions or separate provider
memory. The action is available only when the provider supports rewind.

## Prompt stash

On web and desktop, press `Cmd+S` on macOS or `Ctrl+S` on Windows and Linux to save
the current prompt and its attachments for later. Wait for uploads to finish first.
With an empty composer, the same shortcut restores a single stash or opens the
stash menu when there are several.

While the agent waits for your answer to a question, the message box holds that
answer, so nothing can be stashed and the shortcut opens the stash menu. A
restored prompt goes into the answer, after what you already typed, and your
unsent message stays as it was. A prompt with something an answer can't carry,
such as terminal output, review comments or a machine, stays in the stash.

The stash holds up to 100 prompts, and images take up most of its browser
storage. When it is full, stashing leaves the composer as it is; restore or
delete a stash to make room. Stashes are never discarded automatically.

Stashes containing uploaded files must be restored in their original environment.
Those files are retained for 24 hours. After an upload expires, restore the prompt
and use **Attach again** or remove the missing file before sending.

## Voice input on web and desktop

Use the composer's microphone or `mod+shift+d` to dictate into your draft. Audio
is transcribed on an environment you choose in **Settings → Voice**, or on the Mac
with Apple Speech in the macOS desktop app; nothing is sent until you choose one.
See [Voice input](./voice-input.md).

## Voice input on mobile

Use the composer's microphone to record, then confirm to transcribe. Text is
inserted where your selection was when recording started, ready for you to review
and edit before sending.

By default, audio stays on the phone. Local transcription needs a supported iPhone
with iOS 26 or later, or Android 12 or later with compatible Google speech services.
To use a paired environment instead, open **Settings → Voice → Transcribe on**,
choose the environment, and confirm. Finished recordings go only to that environment,
even when a draft belongs to another one. This also works on phones without local
speech recognition. If the chosen environment disconnects, dictation stops; it never
switches hosts. Choose **This device** to revoke access and discard pending audio.
For [cloud dictation](./voice-input.md#choose-where-audio-goes), open **Cloud providers**
under the environment in **Settings → Voice** and confirm which provider may receive recordings.
On Android, keep T3.CodeShip open while recording and transcribing.

On-device dictation may need a network connection to download a speech model the
first time. After that it works offline for that language. iPhone dictates in the
first of your preferred languages (**Settings → General → Language & Region**)
that Apple’s speech model supports. If none is supported, it tries the app’s
language. Android transcribes on the device while you
record and finishes after you stop. Recordings can be up to five
minutes long. Canceling or an audio interruption discards the recording and
preserves your existing draft. Navigating to another screen keeps dictation active;
use the floating controls to finish or cancel. While recording, the screen stays
awake; it can sleep normally once recording stops.

Choose a preferred order in **Settings → Voice**. Voice input requests the first
connected microphone in the list. The list mixes kinds (built-in, other wired, other
Bluetooth, and CarPlay on iOS) with wired and Bluetooth devices you have dictated
with, listed by name. Drag to rank them together:
for example, put **Other Bluetooth** above your AirPods so a new headset is preferred
while the AirPods microphone stays low. By default, CarPlay comes after the built-in
microphone on iOS. Swipe a device left to forget it. Android may use another input
when the preferred microphone cannot be routed. Devices with the same name may share
a saved preference, but simultaneous same-name inputs remain separately selectable.

T3.CodeShip deletes the temporary recording from your phone after transcription or
cancellation. The transcript stays in your draft until you send the message to the agent.

## Queued messages

On web and desktop, the composer shows **Stop agent** while the agent is working (`Cmd+.` on macOS,
`Ctrl+.` on Windows and Linux). It stays while you type, next to a send button that shows your
[Follow-up behavior](#send-while-the-agent-is-working): a queue icon for Queue, a steer arrow for
Steer, or a restart arrow for Stop and send. Click it or press your send shortcut to use that action. Hold `Cmd` on macOS or `Ctrl` on
Windows and Linux to switch the button to the opposite action, then click, or use the opposite-action
shortcut described above.

On web and desktop, queued messages appear at the end of the thread as dashed messages that have
not been sent yet. On mobile they appear above the composer. Each shows its text and any attached
images. **Send now** sends a message right away, into the running turn if there is one. While a turn runs, sending a slash command now moves it to the front of the queue. You can
also edit or remove it. On web and desktop, **Undo** in the notice after removing a message
queues it again, at the end of the queue.

If you stop the agent, queued messages keep their order and stay on hold. A new message
runs after the held messages, so edit or remove those messages if you want to skip them.

If a server restart interrupts a turn, queued messages wait for that turn to resume and
finish. With **Continue threads after restarts** off, they stay on hold until you resume
or send a new message. If the thread was idle and the queue was waiting only for an
account’s usage limit to reset, T3.CodeShip checks the first message in the current queue
order again after restart, even with that setting off. The queue runs when capacity is
available. Messages you put on hold stay on hold.

After a lost connection or provider overload, pull request updates, delegated completions, and
other automatic sends join the held queue when automatic recovery can retry the failed turn.
The retry runs first, then the queue runs in order. On an idle thread, a new automatic send can
start ahead of the held queue if **Retry threads after network errors** is off, the thread is a
delegated child, the failure is more than 24 hours old, or the retry plan ran out of attempts
or was refused. After other provider failures, queued messages stay held until you resume or
send a new message. A notice from the agent's own background work can still run because the
agent has already started acting on it.
Press **Resume** in an empty composer to continue. **Resume** also continues a stopped
run or one that hit a usage limit, lost its connection or met an overloaded provider, even with
nothing queued. For stopped runs and usage limits, this uses the provider's native continuation
without sending a new prompt. If the provider does not support it, send a message to continue
instead. If the original request never reached the provider, Resume sends that request again.

Sending a new message also resumes the queue, unless it steers a turn that is already
running. You can edit or remove held messages without starting them.

A message another chat sends to an idle chat shows **Waiting for repository slot** when as many
chats are working as the machine or the repository allows. It starts when a place frees up, or as
soon as the chat completes a turn of its own in the meantime. A chat waiting for its own background
command keeps its place, so a message to it starts right away. Send any message yourself to start
the waiting ones at once.

When a turn stops because the machine lost its internet connection, T3.CodeShip resumes it on
its own once the connection is back, for failures up to a day old. A new thread whose worktree
could not be set up because Git could not reach the remote is set up again the same way, and
then your message is sent. So is a message whose agent failed to start, because the connection
dropped, the computer slept or the agent did not answer in time, before it received the message:
the agent gets the message once, as you wrote it. An agent that sent nothing at all while it was
awaited is stopped first, so the retry starts a new one. If it fails again three times before the
agent gets anything done, the thread stays failed for you to look at.

When a worktree could not be set up for another reason, such as a full disk, a message from
another chat sets it up again and the waiting messages follow. Your own message waits until you
press **Retry**. A setup you cancel or stop starts again only when you ask for it.

If Claude, Codex or Kimi reports an overloaded API, T3.CodeShip waits two to three minutes
before trying again. Once the provider has received your request, T3.CodeShip automatically
resumes it at most once after an overload or a lost connection. If that attempt also stops,
press **Resume** to continue. You can also press **Resume** to try sooner.

Press **Stop** to keep a waiting thread from resuming. Turn both off with
**Retry threads after network errors** in **Settings → Threads → Recovery**.

The pencil on a queued message opens it in the composer for editing. The original message
stays in the queue until you save, and it is highlighted while you edit. The message's
attachments appear above the text with a remove control, and new images can be added the usual way.
The checkmark saves the queued message in place; **Cancel** next to it leaves it unchanged. Whatever
you had typed in the composer before starting the edit is restored afterwards. If the queued
message starts or is removed while you are editing, the edit ends: changed content moves into the
composer when it is empty, and is discarded otherwise.

## Commands and skills

Type `/` for commands or `$` to add a skill from the selected environment. On
mobile, both are also available before starting a thread on **New task**.

**Settings → Chat & diffs → Skill availability** (or **Settings → Chat** on
mobile) defaults to **By provider**. Choose **Shared across models** to use skills
from other enabled, installed providers on the same environment. This can also be
set for a project. The selected provider wins when names overlap; disabled and
agent-only skills are not offered. Skills that require tools the selected model
cannot use may not work.

Put skills you want in every provider in `~/.agents/skills` on the environment's
machine. Codex, Cursor, and fx read that folder themselves, and T3.CodeShip adds it
to Claude, unless Claude's own skills folder links skills from it and so picks the
shared skills Claude loads. Keep skills for one provider in its own folder, such as
`~/.claude/skills` or `~/.codex/skills`. Keep each skill in only one of these
folders, because Codex lists both copies of a duplicate. All accounts of a
provider use the same folders, unless you gave an account its own config
directory.

The slash menu also includes skills unless you turn off **Settings → Chat & diffs →
Show skills in slash menu**, under Advanced. This follows the same skill availability setting.

On web and desktop, the **Skills** tab of **Extensions** (under **Work** in the sidebar rail) lists every provider's skills
on each connected machine, with what each one does and where its `SKILL.md`
lives. Project skills appear once a thread has used that project with the
provider. With several machines, each gets its own column, and a skill that the
same provider lacks on another shown machine is marked **Not on** that machine; choose
**Copy to** that machine to copy the skill to the same agent there. Skills that are
linked from another folder, such as ones kept in a synced `agent-config`, are not
copied; pull that repository on the other machine instead.
With several machines, **Differences only (N)** is on by default, where N is the
number of skills that differ. It lists only those, and one line says how many identical skills are
hidden ("Same on all 4 machines") with **Show identical** to list them. A skill differs when the
same provider lacks it on another shown machine; project skills follow their checkout and are
never compared, and a different enabled state is not a difference. **Filters** narrows the page by
provider, source, status, and machine.

After you add or change skills, plugins, or MCP servers, use **Restart agent
session** in the command palette on web and desktop. The conversation continues,
and your next message starts the agent again with the new setup.

Provider commands must start the message to run. T3.CodeShip commands such as
`/model` and skill mentions work on any line.

Choose **Retry** under the last assistant reply to rewind and send your last message again,
on web, desktop and mobile. A retry whose turn changed no files skips the question about files.
On web and desktop, an unsent draft moves to the [prompt stash](#prompt-stash) first; restore it
from there afterwards. On mobile, clear the message box before retrying.

Send `/compact` in an existing conversation to reduce context usage when the
provider supports it.

Send `/clear` on its own, or pick it from the slash menu, to start a fresh session
in the same thread. Your next message goes to a new provider session that doesn't see the
earlier messages, and the thread marks where it began with **New session**.
Earlier messages and diffs stay in the thread. Dismiss the notice above the
composer to keep the current session instead.

On web and desktop, turn on **Context window** in **Settings → Appearance →
Thread details** to see context usage in the thread details card. It appears
once the provider reports usage.

Claude instances can also compact idle threads for you. See
[compact long conversations](./providers-claude.md#compact-long-conversations).

## Goals

With Codex, Claude, and OpenCode 2.2.5 or later, send `/goal` followed by what "done" means, for example
`/goal all tests in packages/api pass`. The agent keeps working across turns
until it judges the goal met. The thread shows **Goal** while it works, and a
line at the end of the thread (above the composer on mobile) shows the goal and
its progress.

- `/goal` alone shows the current goal. `/goal clear` removes it.
- Codex and OpenCode also support `/goal pause` and `/goal resume`. Stopping
  their goal pauses it. Codex also pauses when its work ends without meeting the goal.
- Stopping Claude ends the current turn, but the goal stays set. Claude checks it
  again at the end of your next message.
- Sending a new goal, or `/goal resume`, while the agent works stops the current
  turn and starts the goal, unless you queue it. `/goal clear` and `/goal pause`
  stop the turn only when it is working on the goal. Other goal commands wait for
  the turn to end.

## Context in your message

Context you attach lands where your cursor is, as a chip inside your text: a terminal excerpt,
a review comment from a diff or file, a preview annotation, or a file. You can type before and
after a chip, move it by cutting and pasting, and delete it like a character. Hover a chip for
its brief details. Select a terminal excerpt to open its captured output, or select a review
comment, picked element, or preview annotation to open its full details. Chips read as "Terminal
excerpt, Terminal 1 lines 3-4" and similar to screen readers.

A pull request appears as its icon and number. Its color reflects whether it was open, draft,
merged, or closed when it was attached. Select it to inspect the captured title and branches,
then choose **Open pull request** to visit the pull request. On web and desktop, type `#` to browse the newest
pull requests in the current project's repository. Pull requests linked to the thread are included
from any repository and listed first, after any exact number match. Continue typing digits to filter the recent list
by any part of its pull request numbers. A complete number is also resolved directly, even when that
pull request is older than the recent list. Type a single word after `#` to search pull requests in
the repository by text. Choose a result to insert it as a chip.

Another thread can be context too. Type `@` followed by part of its title to pick one from
the same server, or from a machine it links to while the Linked environments beta is on; those
show the machine's name. On web and desktop you can also drag a thread out of the sidebar and
drop it on the composer; a multi-selection drops together. On any client, **Copy thread** copies a
link to the thread that pastes into a composer as its chip. The chip shows the thread's
current title and opens it when selected. Your prompt only carries a reference: the agent reads the thread's
history on demand, so attaching a long thread costs nothing until the agent looks. Attaching a
thread does not change it, and the agent cannot send messages to it unless you ask.

A thread from a linked machine, picked, pasted or dropped, stays a reference that the agent reads
on that machine. A pasted link to a thread on any other machine stays a link. Dropping a thread
from any other environment attaches a saved transcript file. The source
environment must be connected and up to date. The transcript includes the visible history and
saved text context at the time of the drop; later messages and the contents of attached files
are not copied. The agent can read the saved transcript after the source disconnects. Normal
file attachment limits apply.

Type `@` and part of a model or provider name, such as `@opus`, to name that model for the
agent, for example when delegating. It does not change the thread's model. Join words with
`:`, `/` or `-`, as in `@opus:opencode`.

Images keep their thumbnail shelf above the text and also get a chip at your cursor, so you can
say exactly which image you mean. Deleting an image chip leaves the image on the shelf; removing
the thumbnail asks first when the image is still mentioned in your text, then removes both. Files
exist only as chips: deleting a file's last chip removes the file from the message.

Copy text that holds chips and paste it into another draft, in the same thread or another one,
and the chips come along with what they point to. Images and files are fetched again from the
environment they came from; while that happens the chip shows a dashed outline, and if it cannot
complete T3.CodeShip tells you and leaves the chip for you to remove or replace. A chip whose
context is no longer available shows the same dashed outline; hover it for what to do.

Copying a message with the copy button, or copying text out of it, gives other apps readable
Markdown with a link in place of each chip. Older messages that were sent before chips still
show their context. Stashing a prompt keeps its chips and what they point to; restoring brings
them back.

On mobile, tap a chip to inspect its content. File references open the current file; attached
files show the copy that was attached to the message.

## Attached files

Select a file chip in your draft or a sent message to preview it. Code and JSON use syntax
highlighting; Markdown, HTML, CSV, and TSV offer rendered and raw views. Audio files have
playback controls. Large text files show a limited preview; save the file to read it in full.

On web and desktop, files open beside the conversation with the same controls as a workspace
file: a header row with the view toggle, **Copy contents** and **Save file**. On mobile, documents
open in the same file screen as workspace files; its menu holds **Copy contents**, **Save or
share** and **Open in file viewer**. Pictures, videos and PDFs keep their native viewers, and
other document formats such as Word or Pages open in the device's own viewer when it has one.
If nothing on the device can show a format, save or share it to open it elsewhere. A ZIP up to
50 MB opens as a folder list on every surface; on mobile, select a file inside it to preview,
save, or add it to chat.

## Images and videos in messages

Select an image or video attachment or link to preview it. Playback support depends
on your browser or device; save an unsupported video to open it in another app.

On web and desktop, right-click media to save it or copy its path or URL. On mobile,
touch and hold an image or video thumbnail and choose **Save or share**. On iOS,
return to the thumbnail to open this menu after watching a full-screen video.

File links refer to the environment's machine, including when you connect remotely.
For absolute paths outside the workspace, a file missing there can open in your
local editor if it exists on your computer and the app has a local connection.
Paths starting with `~/` always refer to the environment's home directory.
Previews use the original file, even outside the workspace. Moving or deleting it
can break the preview, so save a copy if you need to keep it.

## Files outside the workspace

Follow an agent's file link to read a report or other file outside the workspace.
These files open read-only. An HTML file outside the workspace cannot load scripts,
styles, or images from neighboring files.

## HTML and PDF files in the file viewer

On web and desktop, HTML and PDF files open as rendered pages. Switch an HTML
file to source view to read its markup; a link to a specific line opens source
automatically. HTML previews cannot access your T3.CodeShip session.

The file viewer recognizes images, HTML, and PDF files by their filename extension,
including filenames or folders containing `#` or `?`.

On mobile, select a PDF attachment or link to open it. iOS uses the native viewer;
Android opens a compatible installed file viewer.
