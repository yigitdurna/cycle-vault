import { useState, useMemo, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from './lib/utils';
import { useCycles } from './hooks/useCycles';
import { useDayLogs } from './hooks/useDayLogs';
import { useSettings } from './hooks/useSettings';
import { getCycleStats, ymd, getUpcomingPeriods, nice } from './lib/cycle-math';
import { NavBar, type Tab } from './components/NavBar';
import { HomeView } from './views/HomeView';
import { CalendarView } from './views/CalendarView';
import { HistoryView } from './views/HistoryView';
import { SettingsView } from './views/SettingsView';
import { LogPeriodSheet } from './components/LogPeriodSheet';
import { DayDetailSheet } from './components/DayDetailSheet';
import { useInsights } from './hooks/useInsights';
import { useNotifications } from './hooks/useNotifications';
import { LocaleContext, createTranslator, phaseName, phaseKey, capitalizeFirst } from './i18n';
import { phaseTypeToUI, PHASES } from './types';
import type { Cycle, DayLog } from './types';

export default function App() {
  // Calendar is the most-used view, so it's the landing page.
  const [activeTab, setActiveTab] = useState<Tab>('calendar');
  const [logSheetOpen, setLogSheetOpen] = useState(false);
  const [editingCycle, setEditingCycle] = useState<Cycle | null>(null);
  // Day-detail sheet is owned here (not in CalendarView) so the bottom nav can
  // hide while it's open and day actions can reach the cycle CRUD methods.
  const [detailDate, setDetailDate] = useState<string | null>(null);
  // When set, the calendar is in "pick the end date" mode for a new period
  // whose start the user just chose. Guided start→end logging, no top button.
  const [pendingStart, setPendingStart] = useState<string | null>(null);
  // True when that start is ALREADY saved as an ongoing period (the normal
  // case). False only when back-filling a period that sits before a later
  // recorded one, where an open-ended cycle would overlap it.
  const [pendingSaved, setPendingSaved] = useState(false);
  // Log sheet opened to add a missed, already-finished period (two dates).
  const [logSheetPreferLog, setLogSheetPreferLog] = useState(false);
  // Transient notice — tells the user when an entry was refused or adjusted.
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 9000);
    return () => clearTimeout(id);
  }, [notice]);

  const handleTabChange = (tab: Tab) => {
    // Leave end-date selection. A start that was already saved stays saved as
    // an ongoing period — switching tabs must never discard a logged period.
    setPendingStart(null);
    setPendingSaved(false);
    setActiveTab(tab);
  };

  const { customCycleLength, setCustomCycleLength, hideFertility, setHideFertility, notifications, setNotifications, locale, setLocale } = useSettings();
  const t = useMemo(() => createTranslator(locale), [locale]);

  const {
    cycles,
    activeCycle,
    addCycle,
    startPeriod,
    updateCycle,
    deleteCycle,
    endCycle,
    clearAll,
    todayPhase,
    todayUIPhase,
    nextPeriod,
    cycleDay,
    exportJSON,
    exportCSV,
    importCSV,
    importJSON,
    getPhaseForDate,
  } = useCycles(customCycleLength ?? 28, hideFertility);

  const { allLogs, todayLog, setLog, mergeLogs, clearAllLogs } = useDayLogs();

  // Keep on-device reminders in sync (no-op on web). "Yes, log it" on the
  // "did your period start?" notification starts a period on the predicted day.
  // Announce when starting a period closed an older one that was never ended.
  const announceStart = useCallback((r: ReturnType<typeof startPeriod>) => {
    if (r.ok && r.closedPrevious) {
      setNotice(t('notice.closedPrevious', {
        start: nice(r.closedPrevious.start, locale),
        end: nice(r.closedPrevious.end as string, locale),
      }));
    }
  }, [t, locale]);

  useNotifications(cycles, notifications, hideFertility, customCycleLength ?? 28, (start) => {
    // "Yes, log it" on a "did your period start?" notification. startPeriod
    // refuses when a period is genuinely being tracked (the prompt is stale),
    // but closes a forgotten weeks-old open period first so this one is saved.
    announceStart(startPeriod(start));
  }, locale);

  const { getPhaseDescription, todayInsights, insights, hasEnoughData } = useInsights(allLogs, cycles, todayLog, t, locale);

  const handleUpdateLog = (partial: Partial<DayLog>) => {
    const today = ymd(new Date());
    const current = todayLog ?? { date: today };
    const merged = { ...current, ...partial };
    setLog(today, merged);
  };

  const shareSummary = useMemo(() => {
    if (!cycles.length) return undefined;
    const parts: string[] = [t('share.summaryHeader')];
    if (cycleDay) parts.push(t('share.summaryCycleDay', { day: cycleDay }));
    if (todayPhase) parts.push(t('share.summaryPhase', { phase: phaseName(t, phaseTypeToUI(todayPhase.type, hideFertility)) }));
    if (nextPeriod && nextPeriod.daysToNext >= 0) parts.push(t('share.summaryNextPeriod', { count: nextPeriod.daysToNext }));
    if (todayLog) {
      if (todayLog.mood?.length) {
        parts.push(t('share.summaryMood', { value: todayLog.mood.map(m => t(`symptoms.mood${capitalizeFirst(m)}`)).join(', ') }));
      }
      if (todayLog.flow) parts.push(t('share.summaryFlow', { value: t(`symptoms.flow${capitalizeFirst(todayLog.flow)}`) }));
      if (todayLog.cramps) {
        parts.push(t('share.summaryCramps', { value: t(`symptoms.severity${['Mild', 'Moderate', 'Severe'][todayLog.cramps - 1]}`) }));
      }
    }
    return parts.join('\n');
  }, [cycles.length, cycleDay, todayPhase, nextPeriod, todayLog, hideFertility, t]);

  const handleUpdateLogForDate = (date: string, partial: Partial<DayLog>) => {
    const current = allLogs[date] ?? { date };
    const merged = { ...current, ...partial };
    setLog(date, merged);
  };

  // Phase shown in the day-detail sheet header for the selected date.
  const detailUIPhase = useMemo(() => {
    if (!detailDate) return PHASES.Follicular;
    const p = getPhaseForDate(detailDate);
    return p ? PHASES[phaseTypeToUI(p.type, hideFertility)] : PHASES.Follicular;
  }, [detailDate, getPhaseForDate, hideFertility]);

  // Don't offer "start period" on a date already inside a recorded period —
  // a new open cycle would overlap and the existing one would be discarded.
  const detailInRecordedPeriod = !!detailDate && cycles.some(
    c => c.end !== null && detailDate >= c.start && detailDate <= c.end
  );

  const hasData = cycles.length > 0 || Object.keys(allLogs).length > 0;

  // Estimated upcoming period ranges (start–end) for the dashboard / planning.
  const upcomingPeriods = useMemo(
    () => getUpcomingPeriods(cycles, customCycleLength ?? 28, 6),
    [cycles, customCycleLength],
  );

  // Guided period logging from the calendar: a date tapped as "start" enters
  // end-selection mode; the next tap (>= start) commits both atomically. An
  // earlier tap re-anchors the start; "still ongoing" leaves the end open.
  //
  // The start is SAVED IMMEDIATELY as an ongoing period: on day one nobody
  // knows the end date, and requiring a second tap meant that closing the app
  // or switching tabs silently discarded the period. The only exception is
  // back-filling a period before a later recorded one (an open-ended cycle
  // would overlap it), which keeps the two-tap start→end flow.
  const beginPeriodSelection = (start: string) => {
    setDetailDate(null);
    const laterRecorded = cycles.some(c => c.end !== null && c.end >= start);
    if (laterRecorded) {
      setPendingStart(start);
      setPendingSaved(false);
      return;
    }
    const result = startPeriod(start);
    if (!result.ok) { setNotice(t('notice.overlap')); return; }
    announceStart(result);
    setPendingStart(start);
    setPendingSaved(true);
  };
  const endSelection = () => { setPendingStart(null); setPendingSaved(false); };
  const handleRangeSelect = (date: string) => {
    if (!pendingStart) return;
    if (date < pendingStart) {
      // Re-anchor the start to the earlier day.
      if (pendingSaved && !updateCycle(pendingStart, date, null)) {
        setNotice(t('notice.overlap'));
        return;
      }
      setPendingStart(date);
      return;
    }
    // The end date can't be in the future — the calendar dims future days, but
    // guard here too (a future end would break day counts). Ignore the tap.
    if (date > ymd(new Date())) return;
    const ok = pendingSaved
      ? updateCycle(pendingStart, pendingStart, date)
      : addCycle(pendingStart, date);
    if (!ok) setNotice(t('notice.overlap'));
    endSelection();
  };
  // "Still ongoing": the period is already saved as ongoing — just leave.
  const handleStillOngoing = () => {
    if (pendingStart && !pendingSaved && !addCycle(pendingStart, null)) {
      setNotice(t('notice.overlap'));
    }
    endSelection();
  };
  // ✕: undo. Removes the period this selection just started.
  const handleCancelSelection = () => {
    if (pendingStart && pendingSaved) deleteCycle(pendingStart);
    endSelection();
  };

  const openEditSheet = (cycle: Cycle) => {
    setLogSheetPreferLog(false);
    setEditingCycle(cycle);
    setLogSheetOpen(true);
  };

  const handleLogSave = (start: string, end: string | null) => {
    const ok = editingCycle
      ? updateCycle(editingCycle.start, start, end)
      : addCycle(start, end);
    if (!ok) setNotice(t('notice.overlap'));
    setLogSheetOpen(false);
    setEditingCycle(null);
  };

  return (
    <LocaleContext.Provider value={{ locale, t }}>
    <div className="min-h-screen relative overflow-hidden flex flex-col">
      {/* Background Gradient */}
      <AnimatePresence mode="wait">
        <motion.div
          key={todayUIPhase.name}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 1 }}
          className={cn(
            'fixed inset-0 bg-gradient-to-b transition-colors duration-1000',
            todayUIPhase.gradient
          )}
        />
      </AnimatePresence>

      {/* Ambient warm light — gives glass something to refract */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden z-[1]">
        <div
          className="absolute -top-1/4 -left-1/4 w-[80%] h-[80%] rounded-full opacity-[0.12] blur-[120px]"
          style={{ backgroundColor: todayUIPhase.color }}
        />
        <div
          className="absolute -bottom-1/3 -right-1/4 w-[60%] h-[60%] rounded-full opacity-[0.08] blur-[100px]"
          style={{ backgroundColor: todayUIPhase.color }}
        />
        {/* Warm base glow — always present */}
        <div className="absolute top-1/3 left-1/2 -translate-x-1/2 w-[70%] h-[50%] rounded-full opacity-[0.04] blur-[100px] bg-amber-700" />
      </div>

      {/* Content */}
      <main className="relative z-10 flex-1 px-6 pt-12 pb-32 max-w-lg mx-auto w-full">
        {/* Header */}
        <header className="flex items-center mb-12">
          <div className="flex items-center gap-3">
            <img src={import.meta.env.BASE_URL + 'flower.png'} alt="" className="w-8 h-8" />
            <h1 className="text-2xl font-bold lowercase font-serif">cycle vault</h1>
          </div>
        </header>

        <AnimatePresence mode="wait">
          {activeTab === 'home' && (
            <HomeView
              key="home"
              todayPhase={todayPhase}
              todayUIPhase={todayUIPhase}
              nextPeriod={nextPeriod}
              cycleDay={cycleDay}
              cycles={cycles}
              todayInsights={todayInsights}
              insights={insights}
              hasEnoughData={hasEnoughData}
              getPhaseDescription={getPhaseDescription}
              customCycleLength={customCycleLength ?? 28}
              activeCycle={activeCycle}
              upcomingPeriods={upcomingPeriods}
              onEndCycle={() => {
                setLogSheetPreferLog(false);
                setEditingCycle(null);
                setLogSheetOpen(true);
              }}
            />
          )}

          {activeTab === 'calendar' && (
            <CalendarView
              key="calendar"
              getPhaseForDate={getPhaseForDate}
              dayLogs={allLogs}
              onDayTap={setDetailDate}
              todayLog={todayLog}
              onUpdateTodayLog={handleUpdateLog}
              hideFertility={hideFertility}
              activeCycle={activeCycle}
              onEndCycle={() => { setLogSheetPreferLog(false); setEditingCycle(null); setLogSheetOpen(true); }}
              nextPeriod={nextPeriod}
              currentPhase={todayUIPhase.name}
              selectionStart={pendingStart}
              selectionSaved={pendingSaved}
              onLogMissed={() => { setLogSheetPreferLog(true); setEditingCycle(null); setLogSheetOpen(true); }}
              onRangeSelect={handleRangeSelect}
              onStillOngoing={handleStillOngoing}
              onCancelSelection={handleCancelSelection}
            />
          )}

          {activeTab === 'history' && (
            <HistoryView
              key="history"
              cycles={cycles}
              onEdit={openEditSheet}
              onDelete={deleteCycle}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              key="settings"
              cycles={cycles}
              onExportJSON={() => exportJSON(allLogs)}
              onExportCSV={() => exportCSV(allLogs)}
              onImportCSV={importCSV}
              onImportJSON={async (file) => {
                const result = await importJSON(file);
                // Non-destructively merge imported dayLogs (keeps existing days,
                // folds in imported history) instead of dropping collisions.
                if (Object.keys(result.dayLogs).length > 0) {
                  mergeLogs(result.dayLogs);
                }
                return result.cycles;
              }}
              onClearAll={() => { clearAll(); clearAllLogs(); }}
              shareSummary={shareSummary}
              customCycleLength={customCycleLength}
              onSetCycleLength={setCustomCycleLength}
              computedCycleLength={getCycleStats(cycles)?.med}
              hideFertility={hideFertility}
              onSetHideFertility={setHideFertility}
              hasData={hasData}
              notifications={notifications}
              onSetNotifications={setNotifications}
              locale={locale}
              onSetLocale={setLocale}
            />
          )}
        </AnimatePresence>
      </main>

      {/* Hide the floating nav while a sheet is open so they don't overlap. */}
      {!logSheetOpen && detailDate === null && (
        <NavBar activeTab={activeTab} onTabChange={handleTabChange} />
      )}

      <LogPeriodSheet
        open={logSheetOpen}
        editingCycle={editingCycle}
        activeCycle={activeCycle}
        cycles={cycles}
        preferLog={logSheetPreferLog}
        onSave={handleLogSave}
        onEndCycle={(end) => {
          endCycle(end);
          setLogSheetOpen(false);
        }}
        onClose={() => { setLogSheetOpen(false); setEditingCycle(null); }}
      />

      {/* Transient notice (above sheets). Tap to dismiss. */}
      <AnimatePresence>
        {notice && (
          <motion.button
            key="notice"
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            onClick={() => setNotice(null)}
            role="status"
            aria-label={`${notice} — ${t('notice.dismiss')}`}
            className="fixed top-[max(1rem,env(safe-area-inset-top))] left-1/2 -translate-x-1/2 z-[200] w-[90%] max-w-sm rounded-2xl bg-ink text-bg text-sm leading-snug px-4 py-3 shadow-lg text-left"
          >
            {notice}
          </motion.button>
        )}
      </AnimatePresence>

      <DayDetailSheet
        open={detailDate !== null}
        date={detailDate ?? ''}
        log={detailDate ? allLogs[detailDate] : undefined}
        phaseName={t(`phases.${phaseKey(detailUIPhase.name)}`)}
        phaseColor={detailUIPhase.color}
        activeCycle={activeCycle}
        dateInRecordedPeriod={detailInRecordedPeriod}
        onStartPeriod={beginPeriodSelection}
        onEndPeriod={(d) => { endCycle(d); setDetailDate(null); }}
        onUpdateLog={handleUpdateLogForDate}
        onClose={() => setDetailDate(null)}
      />
    </div>
    </LocaleContext.Provider>
  );
}
