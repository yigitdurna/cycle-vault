import { describe, it, expect, vi, afterEach } from 'vitest';
import { plausibleCycleLens, getCycleStats, getNextPeriodDate, getCycleHistoryStats } from '../cycle-math';
import { planNotifications } from '../notifications';
import { DEFAULT_NOTIFICATION_SETTINGS } from '../../types';
import type { Cycle } from '../../types';

// Regression tests for the "period overdue by 45 / 60 days" report: periods
// that go unlogged must not produce an ever-growing overdue count, distort the
// cycle length, or silence reminders.

afterEach(() => vi.useRealTimers());
const at = (y: number, m: number, d: number) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(y, m - 1, d, 12, 0, 0));
};

const three: Cycle[] = [
  { start: '2026-05-04', end: '2026-05-08' },
  { start: '2026-06-02', end: '2026-06-06' },
  { start: '2026-07-01', end: '2026-07-05' },
];

describe('plausibleCycleLens', () => {
  it('drops a gap that is really an unlogged period', () => {
    expect(plausibleCycleLens([29, 57])).toEqual([29]);
    expect(plausibleCycleLens([28, 30, 58, 29])).toEqual([28, 30, 29]);
  });
  it('keeps genuinely long but consistent cycles', () => {
    expect(plausibleCycleLens([55, 57, 60])).toEqual([55, 57, 60]);
  });
  it('keeps a moderately long cycle (under 45 days) even if others are short', () => {
    expect(plausibleCycleLens([24, 40, 25])).toEqual([24, 40, 25]);
  });
  it('judges a lone gap against the fallback length', () => {
    expect(plausibleCycleLens([57], 28)).toEqual([]);
    expect(plausibleCycleLens([33], 28)).toEqual([33]);
  });
});

describe('cycle length with a skipped month', () => {
  const gap: Cycle[] = [
    { start: '2026-06-02', end: '2026-06-06' },
    { start: '2026-07-01', end: '2026-07-05' },
    { start: '2026-08-27', end: '2026-08-31' }, // July→late-Aug: one month unlogged
  ];
  it('getCycleStats ignores the doubled gap', () => {
    expect(getCycleStats(gap)!.med).toBe(29);
  });
  it('predicts the next period one real cycle out, not two', () => {
    at(2026, 9, 1);
    expect(getNextPeriodDate(gap)!.date).toBe('2026-09-25');
  });
  it('history stats use the same filtered lengths', () => {
    const h = getCycleHistoryStats(gap);
    expect(h.medianCycle).toBe(29);
    expect(h.longestCycle).toBe(29);
  });
  it('falls back to the default length when the only gap is a skipped one', () => {
    const two: Cycle[] = [gap[1], gap[2]];
    expect(getCycleStats(two, 28)!.med).toBe(28);
  });
});

describe('getNextPeriodDate stale flag', () => {
  it('is not stale while plausibly overdue (within one cycle)', () => {
    at(2026, 8, 15); // predicted Jul 30 → 16 days late
    const n = getNextPeriodDate(three)!;
    expect(n.daysToNext).toBe(-16);
    expect(n.stale).toBe(false);
    expect(n.lastStart).toBe('2026-07-01');
  });
  it('is stale once more than a whole cycle overdue', () => {
    at(2026, 9, 27); // 59 days past the prediction
    const n = getNextPeriodDate(three)!;
    expect(n.daysToNext).toBe(-59);
    expect(n.stale).toBe(true);
    expect(n.lastStart).toBe('2026-07-01');
  });
  it('is not stale for an upcoming period', () => {
    at(2026, 7, 10);
    expect(getNextPeriodDate(three)!.stale).toBe(false);
  });
});

describe('planNotifications when periods went unlogged', () => {
  const settings = { ...DEFAULT_NOTIFICATION_SETTINGS, enabled: true };
  it('keeps scheduling reminders for the estimates still ahead', () => {
    const now = new Date(2026, 8, 12, 8, 0, 0); // Sep 12 — 44 days overdue
    at(2026, 9, 12);
    const planned = planNotifications(settings, three, true, 28, now);
    expect(planned.length).toBeGreaterThan(0);
    // Estimates roll forward in 29-day steps from Jul 30: Aug 28, Sep 26, Oct 25.
    const confirm = planned.filter(p => p.copyKey === 'startConfirm');
    expect(confirm.map(p => (p.extra as { predictedStart: string }).predictedStart))
      .toEqual(['2026-09-26', '2026-10-25']);
    expect(planned.every(p => p.at.getTime() > now.getTime())).toBe(true);
  });
  it('is unchanged when the prediction is still ahead', () => {
    const now = new Date(2026, 6, 10, 8, 0, 0); // Jul 10
    at(2026, 7, 10);
    const confirm = planNotifications(settings, three, true, 28, now)
      .filter(p => p.copyKey === 'startConfirm');
    expect(confirm.map(p => (p.extra as { predictedStart: string }).predictedStart))
      .toEqual(['2026-07-30', '2026-08-28']);
  });
});
