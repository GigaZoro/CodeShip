import {
  ClientSettingsSchema,
  STORED_CLIENT_SETTINGS_FIELDS,
  StoredClientSettingsSchema,
  type ClientSettings,
} from "@t3tools/contracts";
import { preserveUnknownJsonKeys } from "@t3tools/shared/schemaJson";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  setLocalStorageItem,
  LocalStorageOperationError,
} from "./hooks/useLocalStorage";

const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const ClientSettingsDocument = Schema.Record(Schema.String, Schema.Unknown);
const decodeStoredClientSettings = Schema.decodeSync(StoredClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

export function readBrowserClientSettings(): ClientSettings | null {
  if (!hasWindow()) {
    return null;
  }

  const document = getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsDocument);
  if (document === null) return null;
  let settings: ClientSettings;
  try {
    settings = decodeStoredClientSettings(document);
  } catch (cause) {
    throw new LocalStorageOperationError({
      operation: "decode",
      storageKey: CLIENT_SETTINGS_STORAGE_KEY,
      cause,
    });
  }
  if (
    Object.hasOwn(document, "sidebarGroupBy") ||
    Object.hasOwn(document, "legacySidebarEnabled")
  ) {
    try {
      writeBrowserClientSettings(settings);
    } catch (cause) {
      console.warn("Could not persist migrated browser client settings.", cause);
    }
  }
  return settings;
}

export function writeBrowserClientSettings(settings: ClientSettings): void {
  if (!hasWindow()) {
    return;
  }

  const stored = getLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, ClientSettingsDocument);
  let encoded: ReturnType<typeof encodeClientSettings>;
  try {
    encoded = encodeClientSettings(settings);
  } catch (cause) {
    throw new LocalStorageOperationError({
      operation: "encode",
      storageKey: CLIENT_SETTINGS_STORAGE_KEY,
      cause,
    });
  }
  const document = preserveUnknownJsonKeys(stored, STORED_CLIENT_SETTINGS_FIELDS, encoded);
  setLocalStorageItem(CLIENT_SETTINGS_STORAGE_KEY, document, ClientSettingsDocument);
}

/** Storage events fire only for other tabs' writes; a null key means storage was cleared. */
export function subscribeBrowserClientSettingsWrites(onChange: () => void): () => void {
  if (!hasWindow()) {
    return () => undefined;
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === CLIENT_SETTINGS_STORAGE_KEY || event.key === null) {
      onChange();
    }
  };
  const target = window;
  target.addEventListener("storage", handleStorage);
  return () => target.removeEventListener("storage", handleStorage);
}
