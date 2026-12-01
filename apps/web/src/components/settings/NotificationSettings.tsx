import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useState, type CSSProperties } from "react";
import type { ClientSettings } from "@t3tools/contracts/settings";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  previewNotificationSound,
  unlockNotificationAudio,
} from "../../threadNotifications";
import type { NotificationSoundEvent } from "../../notificationSoundGate";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { msg, t } from "~/i18n";

const SOUND_EVENT_LABELS = {
  done: msg("Done"),
  needsYou: msg("Needs you"),
  failed: msg("Failed"),
} satisfies Record<NotificationSoundEvent, string>;
const SOUND_EVENTS = Object.keys(SOUND_EVENT_LABELS) as NotificationSoundEvent[];
const VOLUME_STEP = 0.05;

type EventSoundSettings = ClientSettings["notificationSounds"][NotificationSoundEvent];

function EventSoundRow({
  event,
  value,
  onChange,
}: {
  event: NotificationSoundEvent;
  value: EventSoundSettings;
  onChange: (next: EventSoundSettings) => void;
}) {
  const label = t(SOUND_EVENT_LABELS[event]);
  const volumeId = `notification-volume-${event}`;
  const percent = Math.round(value.volume * 100);
  const sliderStyle = {
    "--settings-slider-progress": `${percent}%`,
    "--settings-slider-fill-offset": `${0.5 - value.volume}rem`,
  } as CSSProperties;
  return (
    <div className="flex flex-wrap items-center gap-3 py-1.5">
      <label className="flex min-w-28 items-center gap-2 text-sm">
        <Switch
          checked={value.enabled}
          onCheckedChange={(enabled) => onChange({ ...value, enabled })}
          aria-label={t("{event} sound", { event: label })}
        />
        {label}
      </label>
      <output
        className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
        htmlFor={volumeId}
      >
        {percent}%
      </output>
      <input
        id={volumeId}
        aria-label={t("{event} volume", { event: label })}
        aria-valuetext={`${percent}%`}
        className="settings-slider min-w-24 flex-1 sm:max-w-52"
        disabled={!value.enabled}
        max={1}
        min={0}
        onChange={(changeEvent) => {
          const volume = Number(changeEvent.currentTarget.value);
          if (volume >= 0 && volume <= 1) onChange({ ...value, volume });
        }}
        step={VOLUME_STEP}
        style={sliderStyle}
        type="range"
        value={value.volume}
      />
      <Button
        size="xs"
        variant="outline"
        aria-label={t("Preview {event} sound", { event: label })}
        onClick={() => void previewNotificationSound(event, value.volume)}
      >
        {t("Preview")}
      </Button>
    </div>
  );
}

export function NotificationSettings() {
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const sounds = useScopedSettings((settings) => settings.notificationSounds);
  const inAppEnabled = useScopedSettings((settings) => settings.inAppNotificationsEnabled);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={
        permissionMessage ??
        t(
          "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while T3.CodeShip is open.",
        )
      }
      control={
        <div className="flex flex-wrap items-center justify-end gap-3">
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={inAppEnabled}
              onCheckedChange={(checked) => updateSettings({ inAppNotificationsEnabled: checked })}
              aria-label={t("In-app toasts")}
            />
            {t("In-app toasts")}
          </label>
          <Select
            value={mode}
            disabled={requesting}
            onValueChange={async (value) => {
              if (
                value !== "off" &&
                value !== "notifications" &&
                value !== "sound" &&
                value !== "notifications-and-sound"
              )
                return;
              setPermissionMessage(null);
              if (hasNotificationSound(value)) unlockNotificationAudio();
              if (hasDesktopNotifications(value)) {
                if (typeof Notification === "undefined" || !window.isSecureContext) {
                  setPermissionMessage(
                    t(
                      "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
                    ),
                  );
                  return;
                }
                setRequesting(true);
                const permission = await settlePromise(() => Notification.requestPermission());
                setRequesting(false);
                if (permission._tag === "Failure") {
                  setPermissionMessage(
                    t(
                      "Notifications are unavailable in this browser. Sound only is still available.",
                    ),
                  );
                  return;
                }
                if (permission.value !== "granted") {
                  setPermissionMessage(
                    t(
                      "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
                    ),
                  );
                  return;
                }
              }
              updateSettings({ notificationMode: value });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={t("System alerts")}>
              <SelectValue>{t(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {t(label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {hasNotificationSound(mode) ? (
        <div className="mt-3 border-t border-border/60 pt-3">
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={sounds.perEvent}
              onCheckedChange={(perEvent) => {
                if (perEvent) unlockNotificationAudio();
                updateSettings({ notificationSounds: { ...sounds, perEvent } });
              }}
              aria-label={t("Different sound for each event")}
            />
            {t("Different sound for each event")}
          </label>
          {sounds.perEvent ? (
            <div className="mt-2 pb-2">
              {SOUND_EVENTS.map((event) => (
                <EventSoundRow
                  key={event}
                  event={event}
                  value={sounds[event]}
                  onChange={(next) =>
                    updateSettings({ notificationSounds: { ...sounds, [event]: next } })
                  }
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
