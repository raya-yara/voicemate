// localStorage can be blocked or full; the app must work either way.
export function read(key: string): string | null {
  try {
    return localStorage.getItem(`voicemate.${key}`);
  } catch {
    return null;
  }
}

export function write(key: string, value: string): void {
  try {
    localStorage.setItem(`voicemate.${key}`, value);
  } catch {
    // Not persisted; nothing else depends on it.
  }
}
