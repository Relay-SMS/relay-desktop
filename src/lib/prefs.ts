/**
 * Small localStorage helpers. Everything is fail-soft: storage may be
 * unavailable, and a corrupt value falls back to the default instead of
 * crashing the app.
 */

export function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function saveJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable — the choice just doesn't persist.
  }
}

export function loadStringArray(key: string): string[] {
  const value = loadJson<unknown>(key, []);
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}
