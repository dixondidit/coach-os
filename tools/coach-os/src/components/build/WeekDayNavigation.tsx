import { useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';
import type { ProgramDay } from '../../lib/programGroups';
import { BUILD_DAYS, sessionHasContent } from '../../lib/planBuilderDraft';
import { todayKey, type FeedbackRecord } from './types';

/**
 * Previous/next week and the Today month calendar. A date picked in the
 * calendar opens its week on that day; dark dates hold a workout.
 */
export function WeekNavigator({ datesWithContent, onPreviousWeek, onNextWeek, onPickDate }: {
    datesWithContent: Set<string>;
    onPreviousWeek: () => void;
    onNextWeek: () => void;
    onPickDate: (date: string) => void;
}) {
    const [showCalendar, setShowCalendar] = useState(false);
    const [calendarMonth, setCalendarMonth] = useState(() => {
        const d = new Date();
        return new Date(d.getFullYear(), d.getMonth(), 1);
    });

    return (
        <div className="relative">
            <div className="flex bg-coach-card rounded-lg border border-coach-border p-1">
                <button aria-label="Previous week" onClick={onPreviousWeek} className="p-1 hover:bg-coach-surface rounded text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"><ChevronLeft size={20}/></button>
                <button
                    onClick={() => {
                        setCalendarMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
                        setShowCalendar(v => !v);
                    }}
                    className="px-2 text-[10px] font-bold uppercase hover:bg-coach-surface rounded text-coach-muted hover:text-coach-ink flex items-center gap-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                >
                    <Calendar size={12} />
                    Today
                </button>
                <button aria-label="Next week" onClick={onNextWeek} className="p-1 hover:bg-coach-surface rounded text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"><ChevronRight size={20}/></button>
            </div>

            {showCalendar && (
                <div
                    className="absolute top-full mt-2 right-0 z-50 bg-coach-card rounded-xl shadow-lg border border-coach-border p-4 w-72"
                    onMouseLeave={() => setShowCalendar(false)}
                >
                    {/* Month header */}
                    <div className="flex items-center justify-between mb-3">
                        <button
                            onClick={() => setCalendarMonth(d => new Date(d.getFullYear(), d.getMonth() - 1, 1))}
                            className="p-1 hover:bg-coach-surface rounded text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        ><ChevronLeft size={16} /></button>
                        <span className="text-xs font-black text-coach-ink uppercase tracking-wider">
                            {calendarMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                        </span>
                        <button
                            onClick={() => setCalendarMonth(d => new Date(d.getFullYear(), d.getMonth() + 1, 1))}
                            className="p-1 hover:bg-coach-surface rounded text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        ><ChevronRight size={16} /></button>
                    </div>

                    {/* Day-of-week headers */}
                    <div className="grid grid-cols-7 mb-1">
                        {['M','T','W','T','F','S','S'].map((d, i) => (
                            <div key={i} className="text-center text-[10px] font-black text-coach-faint uppercase">{d}</div>
                        ))}
                    </div>

                    {/* Date grid */}
                    {(() => {
                        const year = calendarMonth.getFullYear();
                        const month = calendarMonth.getMonth();
                        const firstDay = new Date(year, month, 1).getDay();
                        const offset = firstDay === 0 ? 6 : firstDay - 1;
                        const daysInMonth = new Date(year, month + 1, 0).getDate();
                        const todayStr = todayKey();
                        const cells: (number | null)[] = [
                            ...Array(offset).fill(null),
                            ...Array.from({ length: daysInMonth }, (_, i) => i + 1)
                        ];
                        while (cells.length % 7 !== 0) cells.push(null);
                        return (
                            <div className="grid grid-cols-7 gap-y-1">
                                {cells.map((day, i) => {
                                    if (!day) return <div key={i} />;
                                    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                                    const hasContent = datesWithContent.has(dateStr);
                                    const isToday = dateStr === todayStr;
                                    return (
                                        <button
                                            key={i}
                                            onClick={() => {
                                                onPickDate(dateStr);
                                                setShowCalendar(false);
                                            }}
                                            className={`relative text-xs font-bold rounded-lg py-1 transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                                isToday
                                                    ? 'bg-coach-accent text-white'
                                                    : hasContent
                                                    ? 'bg-coach-ink text-white hover:bg-coach-ink/85'
                                                    : 'text-coach-muted hover:bg-coach-surface hover:text-coach-ink'
                                            }`}
                                        >
                                            {day}
                                        </button>
                                    );
                                })}
                            </div>
                        );
                    })()}

                    {/* Legend */}
                    <div className="flex items-center gap-3 mt-3 pt-3 border-t border-coach-border">
                        <span className="flex items-center gap-1 text-[10px] text-coach-muted"><span className="w-3 h-3 rounded bg-coach-ink inline-block"></span> Has plan</span>
                        <span className="flex items-center gap-1 text-[10px] text-coach-muted"><span className="w-3 h-3 rounded bg-coach-accent inline-block"></span> Today</span>
                    </div>
                </div>
            )}
        </div>
    );
}

/**
 * The seven day tabs. A teal dot marks a day with a workout, an amber one a day
 * with client feedback. Only the Day zoom has an active day.
 */
export function DayTabs({ weekPlan, weekDates, feedbackByDate, activeDayIndex, isDayZoom, onPickDay }: {
    weekPlan: ProgramDay[];
    weekDates: string[];
    feedbackByDate: Record<string, FeedbackRecord[]>;
    activeDayIndex: number;
    isDayZoom: boolean;
    onPickDay: (index: number) => void;
}) {
    return (
        <div className="grid grid-cols-7 bg-coach-card p-1 rounded-xl border border-coach-border overflow-x-auto no-scrollbar">
            {BUILD_DAYS.map((day, idx) => {
                const hasContent = sessionHasContent(weekPlan[idx]);
                const dayDate = weekDates[idx];
                const hasFeedback = (feedbackByDate[dayDate]?.length ?? 0) > 0;
                // In Week view every column is equally in view, so no tab reads as selected.
                const isCurrent = activeDayIndex === idx && isDayZoom;
                return (
                    <button
                        key={day}
                        // Picking a day is the zoom-in gesture from the week.
                        onClick={() => onPickDay(idx)}
                        aria-pressed={isCurrent}
                        className={`min-w-0 py-2 rounded-lg transition-all relative flex flex-col items-center gap-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                            isCurrent
                                ? 'bg-coach-accent text-white shadow-sm'
                                : 'text-coach-muted hover:bg-coach-surface hover:text-coach-ink'
                        }`}
                    >
                        <span className="text-[10px] md:text-xs font-black uppercase tracking-wider">{day.substring(0, 3)}</span>
                        <span className={`text-[9px] font-bold tabular-nums ${isCurrent ? 'text-coach-accent-soft' : 'text-coach-faint'}`}>
                            {dayDate.slice(5).replace('-', '/')}
                        </span>
                        {hasContent && (
                            <span className={`absolute top-1 right-1 w-1 h-1 rounded-full ${isCurrent ? 'bg-white' : 'bg-coach-accent'}`}></span>
                        )}
                        {hasFeedback && (
                            <span className={`absolute bottom-1 right-1 w-1 h-1 rounded-full ${isCurrent ? 'bg-amber-300' : 'bg-amber-400'}`}></span>
                        )}
                    </button>
                );
            })}
        </div>
    );
}
