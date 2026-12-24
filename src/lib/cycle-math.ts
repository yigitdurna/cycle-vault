/**
 * Cycle prediction engine.
 * All date strings are "YYYY-MM-DD" format.
 *
 * Evidence basis:
 * - Bull et al. 2019 (612,613 cycles): mean luteal phase 12.4 days
 * - Fertile window estimated as cycle days med-16 to med-10
 * - Calendar-only methods predict ovulation correctly ~21% of the time (Johnson et al. 2018)
 */
import type { Cycle, PhaseResult } from '../types';

// --- Date helpers ---

/** Date → "YYYY-MM-DD" (noon-safe to avoid DST issues) */
export function ymd(d: Date): string {
  const dt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

/** "YYYY-MM-DD" → Date (noon) */
export function fromYmd(s: string): Date {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}

/** Add n days to a Date */
export function addDays(d: Date, n: number): Date {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  t.setDate(t.getDate() + n);
  return t;
}

/** Days between two "YYYY-MM-DD" strings */
export function diff(a: string, b: string): number {
  return Math.round((fromYmd(a).getTime() - fromYmd(b).getTime()) / (24 * 60 * 60 * 1000));
}

/** "15 March 2025" — pass the active locale so months/weekdays localize. */
export function nice(s: string, locale?: string): string {
  return fromYmd(s).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
}

/** "15 Mar" — pass the active locale so the month abbreviation localizes. */
export function niceShort(s: string, locale?: string): string {
  return fromYmd(s).toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}

/** "15th of Mar, 2025" (English ordinal form; other locales just localize the
 *  month). Pass the active locale so the month abbreviation localizes. */
export function niceFull(s: string, locale?: string): string {
  const d = fromYmd(s);
  const day = d.getDate();
  const month = d.toLocaleDateString(locale, { month: 'short' });
  const year = d.getFullYear();

  let suffix = 'th';
  if (day % 10 === 1 && day !== 11) suffix = 'st';
  else if (day % 10 === 2 && day !== 12) suffix = 'nd';
  else if (day % 10 === 3 && day !== 13) suffix = 'rd';

  return `${day}${suffix} of ${month}, ${year}`;
}

// --- Stats ---

function cycleLens(starts: string[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < starts.length; i++) out.push(diff(starts[i], starts[i - 1]));
  return out;
}

function median(arr: number[]): number {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Drop start-to-start gaps that are almost certainly an UNLOGGED period rather
 * than a real cycle. A gap counts as "skipped" when it is both longer than 45
 * days and more than 1.6× the typical length — where "typical" is the median of
 * the OTHER gaps, or `fallback` when there are none. Without this a single
 * forgotten month (e.g. gaps of 29 and 57 days) drags the median far from the
 * real cycle and pushes every later prediction weeks out. Genuinely long but
 * consistent cycles survive, because their neighbours are long too.
 */
export function plausibleCycleLens(lens: number[], fallback = 28): number[] {
  return lens.filter((len, i) => {
    const others = lens.filter((_, j) => j !== i);
    const ref = others.length ? median(others) : fallback;
    return !(len > 45 && len > ref * 1.6);
  });
}

export interface CycleStats {
  med: number;
  starts: string[];
}

export function getCycleStats(cycles: Cycle[], fallback = 28): CycleStats | null {
  if (!cycles.length) return null;
  const sorted = [...cycles].sort((a, b) => a.start.localeCompare(b.start));
  const starts = sorted.map(c => c.start);
  const lens = cycleLens(starts);
  // Use only the most recent 6 cycle lengths — recent cycles are more predictive
  // — minus gaps that are really an unlogged period (see plausibleCycleLens).
  const recentLens = plausibleCycleLens(lens.slice(-Math.min(6, lens.length)), fallback);
  const med = recentLens.length ? Math.round(median(recentLens)) : fallback;
  return { med, starts };
}

// --- Core Prediction Logic ---

/** How far ahead we estimate periods (~12 months). Calendar-only prediction
 *  drifts further out, so estimates beyond this are not shown. */
export const MAX_FORECAST_DAYS = 372;

export function getPhaseForDate(dateStr: string, cycles: Cycle[], fallback = 28): PhaseResult | null {
  const stats = getCycleStats(cycles, fallback);
  if (!stats) return null;

  // 1. Check if inside a recorded period (Exact Match). An active (open) cycle
  //    counts as a recorded period from its start through today, so an ongoing
  //    period keeps showing as "period" past the default 5-day length.
  const todayStr = ymd(new Date());
  const recorded = cycles.find(c =>
    (c.end && dateStr >= c.start && dateStr <= c.end) ||
    (c.end === null && dateStr >= c.start && dateStr <= todayStr)
  );
  if (recorded) {
    return { type: 'period', day: diff(dateStr, recorded.start) + 1, recorded: true };
  }

  // 2. Find "Anchor" Cycle (Latest start date <= dateStr)
  const anchorStart = stats.starts.filter(s => s <= dateStr).pop();

  if (!anchorStart) {
    return { type: 'future', msg: 'No data yet' };
  }

  // 3. Calculate Position in Cycle (no modulo — daysSince is used directly)
  const daysSince = diff(dateStr, anchorStart);

  const med = stats.med;

  // Estimate up to ~12 months ahead so users can plan around future periods
  // (e.g. holidays). Beyond that the calendar-only estimate drifts too much to
  // be meaningful, so we stop predicting.
  if (daysSince > MAX_FORECAST_DAYS) return null;

  // Which predicted cycle the date falls in: 0 = the current cycle, 1+ = future
  // estimated cycles. Future cycles show ONLY the estimated period days.
  const cycleNum = Math.floor(daysSince / med);
  const dayInCycle = daysSince - cycleNum * med;

  // 1-based cycle day (cycle day 1 = the first day of the period). Every phase
  // boundary below is expressed as a cycle-day number, so they are compared
  // against this — NOT the 0-based `dayInCycle`. Returning `cycleDay` as the
  // `day` field also keeps all phases consistent with the recorded-period
  // branch above, which is likewise 1-based.
  const cycleDay = dayInCycle + 1;

  // Determine Period Length for Anchor
  let periodLen = 5;
  const anchorObj = cycles.find(c => c.start === anchorStart);
  if (anchorObj && anchorObj.end) {
    periodLen = diff(anchorObj.end, anchorObj.start) + 1;
  }

  // For any FUTURE estimated cycle (cycleNum >= 1): if the user has already
  // recorded an actual cycle starting after the anchor, every estimate from
  // this anchor is superseded — don't colour those days as predicted period.
  if (cycleNum >= 1) {
    const hasActualNextCycle = stats.starts.some(s => s > anchorStart!);
    if (hasActualNextCycle) return null;
  }

  // Determine Phase (all boundaries are 1-based cycle-day numbers). This runs
  // for the current cycle AND every future estimated cycle, so navigating the
  // calendar forward shows the full phase picture (period / fertile / ovulation
  // / luteal), not just period days.
  if (cycleDay >= 1 && cycleDay <= periodLen) {
    return { type: 'period', day: cycleDay, recorded: false };
  }

  // Evidence-based fertile window (Bull et al. 2019), as cycle-day numbers.
  // Luteal phase mean 12.4 days → ovulation ≈ cycle day (med − 14); the
  // fertile window spans cycle days (med − 16) … (med − 10). It can't begin
  // before the day after the period ends.
  const fertileStart = Math.max(periodLen + 1, med - 16);
  const fertileEnd = med - 10;

  // Guard: for implausibly short cycles, or a period long enough to crowd out
  // the window, the fertile bounds invert. The calendar model isn't meaningful
  // there, so skip fertile/ovulation/luteal and treat the rest as follicular
  // rather than mislabelling most of the cycle as luteal.
  if (fertileEnd < fertileStart) {
    return { type: 'follicular', day: cycleDay };
  }

  // Absolute start date of THIS (possibly future) estimated cycle.
  const cycleStart = addDays(fromYmd(anchorStart), cycleNum * med);

  if (cycleDay >= fertileStart && cycleDay <= fertileEnd) {
    return {
      type: cycleDay >= med - 14 && cycleDay <= med - 12 ? 'ovulation' : 'fertile',
      day: cycleDay,
      // addDays counts from the cycle start (cycle day 1 = offset 0), so subtract 1.
      fertileStart: addDays(cycleStart, fertileStart - 1),
      fertileEnd: addDays(cycleStart, fertileEnd - 1),
    };
  }
  if (cycleDay > fertileEnd) {
    return { type: 'luteal', day: cycleDay };
  }

  return { type: 'follicular', day: cycleDay };
}

// --- Next Period Calculation (from renderDashboard) ---

export interface NextPeriod {
  /** First predicted start after the last recorded period, "YYYY-MM-DD". */
  date: string;
  /** Days from today to `date` (negative when overdue). */
  daysToNext: number;
  /** Start of the last recorded period the prediction is anchored on. */
  lastStart: string;
  /**
   * True when the prediction is more than one whole cycle overdue. At that
   * point "overdue by 59 days" is no longer information about the body — a
   * period has almost certainly gone unlogged — so the UI stops counting up
   * and instead says nothing has been logged since `lastStart`.
   */
  stale: boolean;
}

export function getNextPeriodDate(cycles: Cycle[], fallback = 28): NextPeriod | null {
  const stats = getCycleStats(cycles, fallback);
  if (!stats) return null;

  const todayYmd = ymd(new Date());
  const anchorStart = stats.starts.filter(s => s <= todayYmd).pop() || stats.starts[0];

  if (!anchorStart) return null;

  // The first period predicted after the most recent recorded cycle start:
  // anchorStart + one median cycle. We intentionally do NOT skip ahead past
  // missed periods — if today is past this date and no newer cycle has been
  // logged, the period is overdue and we surface that (negative daysToNext)
  // rather than hiding it behind a future prediction.
  const nextStart = ymd(addDays(fromYmd(anchorStart), stats.med));

  // If the user has already logged an actual cycle starting after the anchor,
  // this prediction has been superseded — don't show a stale overdue period.
  if (stats.starts.some(s => s > anchorStart)) return null;

  const daysToNext = diff(nextStart, todayYmd);
  return { date: nextStart, daysToNext, lastStart: anchorStart, stale: -daysToNext > stats.med };
}

export interface UpcomingPeriod {
  /** Estimated period start, "YYYY-MM-DD". */
  start: string;
  /** Estimated period end, "YYYY-MM-DD" (start + typical bleed length). */
  end: string;
  /** Days from today until the start (negative if already overdue). */
  daysToNext: number;
}

/**
 * Estimated start/end dates of the next `count` periods, for planning ahead
 * (e.g. holidays). Start = anchorStart + median × n; end = start + typical bleed
 * length − 1 (averaged from recorded periods, default 5). Future dates only,
 * capped to the ~12-month horizon. Returns [] when there's no data or a more
 * recently recorded cycle has superseded the estimate.
 */
export function getUpcomingPeriods(cycles: Cycle[], fallback = 28, count = 6): UpcomingPeriod[] {
  const stats = getCycleStats(cycles, fallback);
  if (!stats) return [];

  const todayYmd = ymd(new Date());
  const anchorStart = stats.starts.filter(s => s <= todayYmd).pop() || stats.starts[0];
  if (!anchorStart) return [];

  // A real cycle logged after the anchor supersedes these estimates.
  if (stats.starts.some(s => s > anchorStart)) return [];

  // Typical bleed length from recorded (closed) periods, default 5.
  const periodLens = cycles.filter(c => c.end).map(c => diff(c.end as string, c.start) + 1);
  const bleed = periodLens.length
    ? Math.round(periodLens.reduce((a, b) => a + b, 0) / periodLens.length)
    : 5;

  const out: UpcomingPeriod[] = [];
  for (let n = 1; out.length < count && stats.med * n <= MAX_FORECAST_DAYS; n++) {
    const start = ymd(addDays(fromYmd(anchorStart), stats.med * n));
    if (start < todayYmd) continue;
    const end = ymd(addDays(fromYmd(start), bleed - 1));
    out.push({ start, end, daysToNext: diff(start, todayYmd) });
  }
  return out;
}

/** Get current cycle day (1-based) relative to most recent cycle start */
export function getCurrentCycleDay(cycles: Cycle[], fallback = 28): number | null {
  const stats = getCycleStats(cycles, fallback);
  if (!stats) return null;

  const todayYmd = ymd(new Date());
  const anchorStart = stats.starts.filter(s => s <= todayYmd).pop();
  if (!anchorStart) return null;

  return diff(todayYmd, anchorStart) + 1;
}

// --- History / summary statistics (for the dashboard) ---

export interface CycleHistoryStats {
  /** Number of cycles recorded. */
  cycleCount: number;
  /** Median start-to-start cycle length, or null with < 2 cycles. */
  medianCycle: number | null;
  /** Average recorded period (bleed) length, or null if none closed. */
  avgPeriod: number | null;
  shortestCycle: number | null;
  longestCycle: number | null;
  /** Regularity bucket from the spread of cycle lengths (needs >= 3 cycles). */
  regularity: 'regular' | 'mostly regular' | 'irregular' | null;
  /** Recent cycles, newest first, with their start-to-start length (last is null = ongoing). */
  recent: { start: string; end: string | null; length: number | null }[];
}

export function getCycleHistoryStats(cycles: Cycle[]): CycleHistoryStats {
  const sorted = [...cycles].sort((a, b) => a.start.localeCompare(b.start));
  const starts = sorted.map(c => c.start);

  const lens: number[] = [];
  for (let i = 1; i < starts.length; i++) lens.push(diff(starts[i], starts[i - 1]));

  const periodLens = sorted
    .filter(c => c.end)
    .map(c => diff(c.end as string, c.start) + 1);

  // Headline stats use RECENT cycles (last 6), matching the prediction engine
  // and clinical practice (regularity is judged over recent cycles), so one old
  // outlier cycle no longer dominates the average or the regularity badge.
  const recentLens = plausibleCycleLens(lens.slice(-6));

  const medianCycle = recentLens.length ? Math.round(median(recentLens)) : null;
  const shortestCycle = recentLens.length ? Math.min(...recentLens) : null;
  const longestCycle = recentLens.length ? Math.max(...recentLens) : null;
  const avgPeriod = periodLens.length
    ? Math.round(periodLens.reduce((a, b) => a + b, 0) / periodLens.length)
    : null;

  // Regularity = shortest-to-longest variation across recent cycles. Clinical
  // guidance (FIGO/ACOG) treats cycle-to-cycle variation beyond ~7–9 days as
  // irregular; we bucket around that boundary. Needs >= 3 recent cycles.
  let regularity: CycleHistoryStats['regularity'] = null;
  if (recentLens.length >= 2 && shortestCycle !== null && longestCycle !== null) {
    const spread = longestCycle - shortestCycle;
    regularity = spread <= 4 ? 'regular' : spread <= 9 ? 'mostly regular' : 'irregular';
  }

  // Recent cycles newest-first; length is the gap to the NEXT start (null for the latest).
  const recent = sorted
    .map((c, i) => ({
      start: c.start,
      end: c.end,
      length: i < sorted.length - 1 ? diff(sorted[i + 1].start, c.start) : null,
    }))
    .reverse()
    .slice(0, 4);

  return { cycleCount: cycles.length, medianCycle, avgPeriod, shortestCycle, longestCycle, regularity, recent };
}
