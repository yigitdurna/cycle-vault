// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCycles, applyStartPeriod, STALE_OPEN_DAYS } from '../useCycles';

const STORAGE_KEY = 'cycle-tracker-calendar-v4';

// See useCycles-active.test.ts — this env has no working localStorage.
const store: Record<string, string> = {};
const storageMock: Storage = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => { store[key] = value; },
  removeItem: (key: string) => { delete store[key]; },
  clear: () => { for (const k of Object.keys(store)) delete store[k]; },
  get length() { return Object.keys(store).length; },
  key: (i: number) => Object.keys(store)[i] ?? null,
};
Object.defineProperty(globalThis, 'localStorage', { value: storageMock, writable: true });

beforeEach(() => localStorage.clear());

describe('applyStartPeriod (pure)', () => {
  it('adds an open period when none is active', () => {
    const r = applyStartPeriod([{ start: '2026-06-01', end: '2026-06-05' }], '2026-07-01');
    expect(r.ok).toBe(true);
    expect(r.closedPrevious).toBeUndefined();
    expect(r.cycles).toContainEqual({ start: '2026-07-01', end: null });
  });

  it('refuses while a recent period is still being tracked', () => {
    const cycles = [{ start: '2026-07-01', end: null }];
    const r = applyStartPeriod(cycles, '2026-07-04');
    expect(r).toMatchObject({ ok: false, reason: 'active' });
    expect(r.cycles).toBe(cycles);
  });

  it('closes a forgotten open period and starts the new one', () => {
    const r = applyStartPeriod([
      { start: '2026-06-01', end: '2026-06-04' }, // 4-day period → typical bleed 4
      { start: '2026-07-01', end: null },          // never ended
    ], '2026-07-30');
    expect(r.ok).toBe(true);
    expect(r.closedPrevious).toEqual({ start: '2026-07-01', end: '2026-07-04' });
    expect(r.cycles).toEqual([
      { start: '2026-06-01', end: '2026-06-04' },
      { start: '2026-07-01', end: '2026-07-04' },
      { start: '2026-07-30', end: null },
    ]);
  });

  it('uses a 5-day default bleed when no period has been closed yet', () => {
    const r = applyStartPeriod([{ start: '2026-07-01', end: null }], '2026-07-29');
    expect(r.closedPrevious).toEqual({ start: '2026-07-01', end: '2026-07-05' });
  });

  it('treats exactly STALE_OPEN_DAYS as forgotten, one day less as active', () => {
    const cycles = [{ start: '2026-07-01', end: null }];
    expect(STALE_OPEN_DAYS).toBe(15);
    expect(applyStartPeriod(cycles, '2026-07-15').ok).toBe(false); // 14 days
    expect(applyStartPeriod(cycles, '2026-07-16').ok).toBe(true);  // 15 days
  });

  it('refuses a start that would overlap a later recorded period', () => {
    const cycles = [{ start: '2026-07-01', end: '2026-07-05' }];
    const r = applyStartPeriod(cycles, '2026-06-01'); // open-ended → runs into July
    expect(r).toMatchObject({ ok: false, reason: 'overlap' });
    expect(r.cycles).toBe(cycles);
  });
});

describe('useCycles.startPeriod', () => {
  it('saves the period immediately and persists it', () => {
    const { result } = renderHook(() => useCycles());
    let r!: ReturnType<typeof result.current.startPeriod>;
    act(() => { r = result.current.startPeriod('2026-07-01'); });
    expect(r.ok).toBe(true);
    expect(result.current.activeCycle).toEqual({ start: '2026-07-01', end: null });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual([{ start: '2026-07-01', end: null }]);
  });

  it('a forgotten open period no longer blocks the next one', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([{ start: '2026-07-01', end: null }]));
    const { result } = renderHook(() => useCycles());
    act(() => { result.current.startPeriod('2026-07-30'); });
    expect(result.current.cycles).toEqual([
      { start: '2026-07-01', end: '2026-07-05' },
      { start: '2026-07-30', end: null },
    ]);
  });

  it('leaves data untouched when refused', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([{ start: '2026-07-01', end: null }]));
    const { result } = renderHook(() => useCycles());
    let r!: ReturnType<typeof result.current.startPeriod>;
    act(() => { r = result.current.startPeriod('2026-07-03'); });
    expect(r.ok).toBe(false);
    expect(result.current.cycles).toEqual([{ start: '2026-07-01', end: null }]);
  });
});

describe('addCycle / updateCycle report whether they were accepted', () => {
  it('addCycle returns false for an overlapping entry and true otherwise', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([{ start: '2026-07-01', end: '2026-07-05' }]));
    const { result } = renderHook(() => useCycles());
    let a!: boolean, b!: boolean;
    act(() => { a = result.current.addCycle('2026-07-03', '2026-07-08'); });
    act(() => { b = result.current.addCycle('2026-08-01', '2026-08-05'); });
    expect(a).toBe(false);
    expect(b).toBe(true);
    expect(result.current.cycles).toHaveLength(2);
  });

  it('updateCycle returns false when the new range hits another cycle', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { start: '2026-07-01', end: '2026-07-05' },
      { start: '2026-08-01', end: null },
    ]));
    const { result } = renderHook(() => useCycles());
    let bad!: boolean, good!: boolean;
    act(() => { bad = result.current.updateCycle('2026-08-01', '2026-07-04', null); });
    act(() => { good = result.current.updateCycle('2026-08-01', '2026-08-01', '2026-08-05'); });
    expect(bad).toBe(false);
    expect(good).toBe(true);
    expect(result.current.cycles[1]).toEqual({ start: '2026-08-01', end: '2026-08-05' });
  });
});
