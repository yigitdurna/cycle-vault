/**
 * Durable native mirror of the app's localStorage. iOS can purge WKWebView
 * localStorage under storage pressure; Capacitor Preferences is UserDefaults-
 * backed, never purged, and included in device backups. localStorage stays the
 * synchronous runtime store (hooks read it at init); this module write-through-
 * mirrors every save and, once at boot, reconciles the two copies.
 *
 * Every save is stamped with a revision (see `persistDurable`) written to BOTH
 * stores, and at boot the copy with the newer revision wins. Revisions exist
 * because either store can silently lose the most recent write: WKWebView
 * flushes localStorage to disk asynchronously, so a process kill right after a
 * save (e.g. logging a period from a notification tap, then iOS reaping the
 * app) can roll localStorage back to its previous state while the Preferences
 * mirror kept the save — real TestFlight data loss when "localStorage wins"
 * unconditionally overwrote the newer mirror. The reverse (mirror write lost,
 * localStorage flushed) is also covered: the local revision is newer, so the
 * boot push re-mirrors it. Ties — including legacy data with no revision —
 * keep the old localStorage-wins behavior. Deletions are safe because "clear
 * all" is itself a stamped save ("[]"/"{}"), so a cleared state wins over an
 * older snapshot instead of being resurrected.
 *
 * The per-key decision (`decideHydration`) is PURE and unit-tested. The I/O
 * (`persistDurable`, `hydrateFromDurable`) is a no-op on web (mirror side),
 * guarded by Capacitor.isNativePlatform via dynamic import — same style as
 * notifications.ts.
 */

export const DURABLE_KEYS = [
  'cycle-tracker-calendar-v4',
  'cycle-tracker-daylogs-v1',
  'cycle-tracker-settings-v1',
] as const;

/** Storage key holding the revision stamp for a data key (both stores). */
function revKey(key: string): string {
  return `${key}#rev`;
}

/** Parse a stored revision stamp; missing/garbage counts as 0 (legacy data). */
export function parseRev(raw: string | null | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export type HydrationAction = 'push' | 'restore' | 'none';

/**
 * PURE: decide what to do for one key given the current localStorage value,
 * the durable (Preferences) value, and each side's revision stamp.
 * - localStorage empty, durable present → 'restore' (purge recovery)
 * - localStorage present, durable empty → 'push' (fresh install + migration
 *   of existing users whose data was never mirrored)
 * - both present → newer revision wins; ties (incl. legacy data with no
 *   revisions) → 'push', the old localStorage-wins behavior
 * - both empty → 'none'
 * A value counts as "present" only if it's a non-empty string.
 */
export function decideHydration(
  localValue: string | null,
  durableValue: string | null,
  localRev = 0,
  durableRev = 0,
): HydrationAction {
  const hasLocal = typeof localValue === 'string' && localValue.length > 0;
  const hasDurable = typeof durableValue === 'string' && durableValue.length > 0;
  if (!hasLocal) return hasDurable ? 'restore' : 'none';
  if (!hasDurable) return 'push';
  return durableRev > localRev ? 'restore' : 'push';
}

/**
 * Save one key: writes the payload + a fresh revision stamp to localStorage
 * synchronously (adjacent writes, so a lost WebKit flush drops both together),
 * then fire-and-forget mirrors both to Preferences. Throws only if the
 * synchronous localStorage writes fail (callers already catch); the async
 * mirror swallows and warns like before. Mirror is a no-op on web.
 */
export function persistDurable(key: string, value: string): void {
  // max(now, prev+1): a device clock that jumped backwards can't stamp a save
  // as older than the one it replaces.
  const rev = Math.max(Date.now(), parseRev(localStorage.getItem(revKey(key))) + 1);
  localStorage.setItem(key, value);
  localStorage.setItem(revKey(key), String(rev));
  void (async () => {
    try {
      const { Capacitor } = await import('@capacitor/core');
      if (!Capacitor.isNativePlatform()) return;
      const { Preferences } = await import('@capacitor/preferences');
      await Preferences.set({ key, value });
      await Preferences.set({ key: revKey(key), value: String(rev) });
    } catch (e) {
      console.warn('Failed to mirror to durable storage', key, e);
    }
  })();
}

/**
 * Called ONCE at boot, BEFORE React renders. Reconciles each durable key
 * between localStorage and Preferences per `decideHydration`. No-op on web
 * (resolves immediately).
 */
export async function hydrateFromDurable(): Promise<void> {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;
    const { Preferences } = await import('@capacitor/preferences');

    for (const key of DURABLE_KEYS) {
      const localValue = localStorage.getItem(key);
      const localRev = parseRev(localStorage.getItem(revKey(key)));
      const { value: durableValue } = await Preferences.get({ key });
      const { value: durableRevRaw } = await Preferences.get({ key: revKey(key) });
      const durableRev = parseRev(durableRevRaw);

      const action = decideHydration(localValue, durableValue, localRev, durableRev);
      if (action === 'push') {
        // localStorage is the newer copy; bring the mirror up to date.
        await Preferences.set({ key, value: localValue as string });
        await Preferences.set({ key: revKey(key), value: String(localRev) });
      } else if (action === 'restore') {
        localStorage.setItem(key, durableValue as string);
        localStorage.setItem(revKey(key), String(durableRev));
      }
    }
  } catch (e) {
    console.warn('Failed to hydrate from durable storage', e);
  }
}
