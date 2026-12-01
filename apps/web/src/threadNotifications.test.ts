import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = {
  currentTime: 0,
  started: 0,
  initialState: "running",
  resumes: true,
  gains: [] as Array<{ gain: { value: number } }>,
  oscillators: 0,
};

class FakeAudioContext {
  state = audio.initialState;
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  async resume() {
    await Promise.resolve();
    if (audio.resumes) this.state = "running";
  }
  createGain() {
    const node = {
      gain: {
        value: 1,
        setValueAtTime() {},
        linearRampToValueAtTime() {},
      },
      connect: (target: unknown) => target,
      disconnect() {},
    };
    audio.gains.push(node);
    return node;
  }
  createOscillator() {
    audio.oscillators += 1;
    return {
      type: "",
      frequency: { value: 0 },
      connect: (target: unknown) => target,
      disconnect() {},
      start() {},
      stop() {},
      onended: null,
    };
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect: (target: unknown) => target,
      disconnect() {},
      onended: null,
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  audio.initialState = "running";
  audio.resumes = true;
  audio.gains = [];
  audio.oscillators = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(2);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
});

describe("notificationSoundEvent", () => {
  it("maps completion to done, failure to failed and every other input to needsYou", async () => {
    const { notificationSoundEvent } = await import("./threadNotifications");
    expect(notificationSoundEvent("completion", "done")).toBe("done");
    expect(notificationSoundEvent("input", "failed")).toBe("failed");
    for (const status of ["input", "approval", "request", "limited"]) {
      expect(notificationSoundEvent("input", status)).toBe("needsYou");
    }
  });
});

const sounds = (
  overrides: { perEvent?: boolean; done?: { enabled: boolean; volume: number } } = {},
) => ({
  perEvent: true,
  done: { enabled: true, volume: 0.5 },
  needsYou: { enabled: true, volume: 0.8 },
  failed: { enabled: true, volume: 0.8 },
  ...overrides,
});

describe("playNotificationEvent", () => {
  it("keeps the original sounds and no gain node when per-event sounds are off", async () => {
    const { playNotificationEvent } = await loadUnlocked();

    await playNotificationEvent({
      event: "failed",
      sounds: sounds({ perEvent: false }),
      threadIsFocused: true,
      shouldPlay: () => true,
    });

    expect(audio.started).toBe(1);
    expect(audio.gains).toHaveLength(0);
  });

  it("plays an event at its configured volume", async () => {
    const { playNotificationEvent } = await loadUnlocked();

    await playNotificationEvent({
      event: "done",
      sounds: sounds(),
      threadIsFocused: false,
      shouldPlay: () => true,
    });

    expect(audio.started).toBe(1);
    expect(audio.gains[0]?.gain.value).toBe(0.5);
  });

  it("synthesises the failed tone", async () => {
    const { playNotificationEvent } = await loadUnlocked();

    await playNotificationEvent({
      event: "failed",
      sounds: sounds(),
      threadIsFocused: false,
      shouldPlay: () => true,
    });

    expect(audio.oscillators).toBe(2);
    expect(audio.started).toBe(0);
  });

  it("plays nothing for a disabled event", async () => {
    const { playNotificationEvent } = await loadUnlocked();

    await playNotificationEvent({
      event: "done",
      sounds: sounds({ done: { enabled: false, volume: 0.5 } }),
      threadIsFocused: false,
      shouldPlay: () => true,
    });

    expect(audio.started).toBe(0);
  });

  it("uses no gate budget when shouldPlay declines the sound", async () => {
    const { playNotificationEvent } = await loadUnlocked();
    await playNotificationEvent({
      event: "done",
      sounds: sounds(),
      threadIsFocused: false,
      shouldPlay: () => false,
    });

    await playNotificationEvent({
      event: "done",
      sounds: sounds(),
      threadIsFocused: false,
      shouldPlay: () => true,
    });

    expect(audio.started).toBe(1);
  });

  it("uses no gate budget while the audio context is suspended", async () => {
    audio.initialState = "suspended";
    audio.resumes = false;
    const { playNotificationEvent } = await loadUnlocked();
    const play = () =>
      playNotificationEvent({
        event: "failed",
        sounds: sounds(),
        threadIsFocused: false,
        shouldPlay: () => true,
      });
    await play();
    expect(audio.oscillators).toBe(0);

    audio.resumes = true;
    const { unlockNotificationAudio } = await import("./threadNotifications");
    await unlockNotificationAudio();
    await play();

    expect(audio.oscillators).toBe(2);
  });
});

describe("previewNotificationSound", () => {
  it("plays on the first click, after the audio context resumes", async () => {
    audio.initialState = "suspended";
    const { previewNotificationSound } = await import("./threadNotifications");

    await previewNotificationSound("done", 0.6);

    expect(audio.started).toBe(1);
    expect(audio.gains[0]?.gain.value).toBe(0.6);
  });
});
