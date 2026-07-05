import { describe, it, expect, beforeEach } from 'vitest';
import { decideHydration, parseRev, persistDurable } from '../durable-storage';

describe('decideHydration', () => {
  it('pushes when localStorage is present and durable is empty (fresh + migration)', () => {
    expect(decideHydration('[{"start":"2026-01-01"}]', null)).toBe('push');
    expect(decideHydration('{}', '')).toBe('push');
  });

  it('restores when localStorage is missing/empty but durable has a value (purge recovery)', () => {
    expect(decideHydration(null, '[{"start":"2026-01-01"}]')).toBe('restore');
    expect(decideHydration('', '{"customCycleLength":30}')).toBe('restore');
  });

  it('pushes (localStorage wins) when both are present and revisions tie (legacy data)', () => {
    expect(decideHydration('local-value', 'durable-value')).toBe('push');
    expect(decideHydration('local-value', 'durable-value', 500, 500)).toBe('push');
  });

  it('does nothing when both are empty', () => {
    expect(decideHydration(null, null)).toBe('none');
    expect(decideHydration('', '')).toBe('none');
    expect(decideHydration('', null)).toBe('none');
  });

  // The TestFlight data-loss case: a save's localStorage write was lost (WKWebView
  // flushes to disk asynchronously; a process kill right after logging drops it)
  // while the Preferences mirror kept it. The mirror's revision is newer, so it
  // must win — the old unconditional localStorage-wins push destroyed the save.
  it('restores when the durable copy has a newer revision (lost localStorage write)', () => {
    expect(decideHydration('stale-local', 'fresh-durable', 100, 200)).toBe('restore');
  });

  it('pushes when the local copy has a newer revision (lost mirror write)', () => {
    expect(decideHydration('fresh-local', 'stale-durable', 200, 100)).toBe('push');
  });

  // "Clear all" is a stamped save of "[]" — a newer cleared mirror must beat an
  // older populated localStorage snapshot, not be resurrected by it.
  it('restores a newer cleared state over an older populated one', () => {
    expect(decideHydration('[{"start":"2026-01-01"}]', '[]', 100, 200)).toBe('restore');
  });
});

describe('parseRev', () => {
  it('parses a stored stamp and treats missing/garbage as 0', () => {
    expect(parseRev('1751700000000')).toBe(1751700000000);
    expect(parseRev(null)).toBe(0);
    expect(parseRev(undefined)).toBe(0);
    expect(parseRev('')).toBe(0);
    expect(parseRev('not-a-number')).toBe(0);
    expect(parseRev('-5')).toBe(0);
  });
});

describe('persistDurable', () => {
  const KEY = 'cycle-tracker-calendar-v4';

  // Minimal in-memory localStorage — neither the node env nor this repo's
  // happy-dom setup provides one (the app code tolerates that via try/catch,
  // but these tests need real reads back).
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    };
  });

  it('writes the payload and a positive revision stamp', () => {
    persistDurable(KEY, '[1]');
    expect(localStorage.getItem(KEY)).toBe('[1]');
    expect(parseRev(localStorage.getItem(`${KEY}#rev`))).toBeGreaterThan(0);
  });

  it('always stamps a newer revision than the previous save, even if the clock went backwards', () => {
    const future = Date.now() + 60 * 60 * 1000; // pretend the clock was 1h ahead
    localStorage.setItem(`${KEY}#rev`, String(future));
    persistDurable(KEY, '[2]');
    expect(parseRev(localStorage.getItem(`${KEY}#rev`))).toBe(future + 1);
  });
});
