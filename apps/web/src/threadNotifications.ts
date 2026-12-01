import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg } from "~/i18n";
import type { ClientSettings } from "@t3tools/contracts/settings";

import { createNotificationSoundGate, type NotificationSoundEvent } from "./notificationSoundGate";
import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg("Off"),
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();

function loadNotificationBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio(): Promise<void> {
  const firstUnlock = audioContext === undefined;
  audioContext ??= new AudioContext();
  const resumed = audioContext.resume().catch(() => undefined);
  if (firstUnlock) {
    // Fetch and decode during interaction so the first alert is ready when the thread finishes.
    for (const url of [completionUrl, inputUrl]) {
      void loadNotificationBuffer(audioContext, url).catch(() => undefined);
    }
  }
  return resumed;
}

async function playBuffer(
  kind: "completion" | "input",
  shouldPlay: () => boolean,
  options?: {
    readonly volume: number;
    readonly coalesce: boolean;
    /** Runs right before the sound starts; false drops it. */
    readonly beforeStart?: () => boolean;
  },
) {
  if (!audioContext || audioContext.state !== "running") return;
  const context = audioContext;
  const url = kind === "completion" ? completionUrl : inputUrl;
  try {
    const decoded = await loadNotificationBuffer(context, url);
    if (!shouldPlay() || context.state !== "running") return;
    // Coalesce same-sound bursts after decode to avoid clipping; input and completion alerts keep separate slots.
    const coalesce = options?.coalesce ?? true;
    if (coalesce && context.currentTime < (playingUntil.get(url) ?? 0)) return;
    if (options?.beforeStart?.() === false) return;
    const source = context.createBufferSource();
    source.buffer = decoded;
    if (options) {
      const gain = context.createGain();
      gain.gain.value = options.volume;
      source.connect(gain).connect(context.destination);
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
      };
    } else {
      source.connect(context.destination);
    }
    source.start();
    if (coalesce) playingUntil.set(url, context.currentTime + decoded.duration);
  } catch {
    // A failed load is retried on the next alert.
  }
}

export function playNotificationSound(kind: "completion" | "input", shouldPlay: () => boolean) {
  return playBuffer(kind, shouldPlay);
}

const FAILED_NOTES_HZ = [520, 390] as const;
const FAILED_NOTE_SECONDS = 0.12;
const FAILED_NOTE_FADE_SECONDS = 0.02;

/** Two short descending notes, synthesised so the failed alert needs no licensed asset. */
function playFailedTone(volume: number) {
  if (!audioContext || audioContext.state !== "running") return;
  const context = audioContext;
  const start = context.currentTime;
  FAILED_NOTES_HZ.forEach((frequency, index) => {
    const noteStart = start + index * FAILED_NOTE_SECONDS;
    const noteEnd = noteStart + FAILED_NOTE_SECONDS;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "triangle";
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0, noteStart);
    gain.gain.linearRampToValueAtTime(volume, noteStart + FAILED_NOTE_FADE_SECONDS);
    gain.gain.setValueAtTime(volume, noteEnd - FAILED_NOTE_FADE_SECONDS);
    gain.gain.linearRampToValueAtTime(0, noteEnd);
    oscillator.connect(gain).connect(context.destination);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
    };
    oscillator.start(noteStart);
    oscillator.stop(noteEnd);
  });
}

/** Plays one event's sound at a volume, with no gate or enabled check; the settings preview uses it. */
export async function previewNotificationSound(event: NotificationSoundEvent, volume: number) {
  await unlockNotificationAudio();
  if (event === "failed") playFailedTone(volume);
  else
    await playBuffer(event === "done" ? "completion" : "input", () => true, {
      volume,
      coalesce: false,
    });
}

type NotificationSounds = ClientSettings["notificationSounds"];

/** A failure or a thread that needs input maps to the input sound today; only completion differs. */
export function notificationSoundEvent(
  kind: "completion" | "input",
  status: string | undefined,
): NotificationSoundEvent {
  if (kind === "completion") return "done";
  return status === "failed" ? "failed" : "needsYou";
}

const soundGate = createNotificationSoundGate();

export async function playNotificationEvent(options: {
  readonly event: NotificationSoundEvent;
  readonly sounds: NotificationSounds;
  /** The window is visible and focused on the thread this event belongs to. */
  readonly threadIsFocused: boolean;
  readonly shouldPlay: () => boolean;
}) {
  const { event, sounds, threadIsFocused, shouldPlay } = options;
  if (!sounds.perEvent) {
    await playNotificationSound(event === "done" ? "completion" : "input", shouldPlay);
    return;
  }
  const { enabled, volume } = sounds[event];
  if (!enabled || volume <= 0 || audioContext?.state !== "running") return;
  // Budget is spent only when the sound starts, so a declined or failed one never silences the next.
  const startable = () => soundGate.allows({ event, now: Date.now(), threadIsFocused });
  if (!startable()) return;
  const commit = () => {
    if (!startable()) return false;
    soundGate.record(event, Date.now());
    return true;
  };
  if (event === "failed") {
    if (shouldPlay() && commit()) playFailedTone(volume);
    return;
  }
  await playBuffer(event === "done" ? "completion" : "input", shouldPlay, {
    volume,
    coalesce: false,
    beforeStart: commit,
  });
}
