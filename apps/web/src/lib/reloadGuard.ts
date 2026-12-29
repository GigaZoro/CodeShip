// A one-time credential stripped from the address cannot be reconstructed after a reload.
// Remember only that it was captured, never the credential itself.
export const startupReloadState = { credentialCaptured: false };

export function claimSessionReload(
  key: string,
  value: string,
  getStorage: () => Storage = () => window.sessionStorage,
): boolean {
  try {
    const storage = getStorage();
    if (storage.getItem(key) === value) return false;
    storage.setItem(key, value);
    return storage.getItem(key) === value;
  } catch {
    // Without a durable guard the next boot could reload forever.
    return false;
  }
}
