/**
 * Formats a Date object to YYYY-MM-DD string
 * Uses local time, avoiding timezone shifts from toISOString()
 */
export function formatDateKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

export type WeekDay = {
    label: string;
    dateKey: string;
    isToday: boolean;
    date: Date;
};

/**
 * Returns an array of 7 objects representing the week of the given date (Sunday - Saturday).
 * `todayKey` marks the day flagged `isToday`; pass the page's shared day key
 * (`useLocalDayKey`) so the strip moves at midnight with everything else.
 */
export function getWeekKeys(baseDate: Date, todayKey = formatDateKey(new Date())): WeekDay[] {
    const currentDay = baseDate.getDay(); // 0 = Sunday, 1 = Monday, ...
    
    // Calculate the start of the week (Sunday)
    const startOfWeek = new Date(baseDate);
    startOfWeek.setDate(baseDate.getDate() - currentDay);
    
    const week: WeekDay[] = [];
    const labels = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

    for (let i = 0; i < 7; i++) {
        const d = new Date(startOfWeek);
        d.setDate(startOfWeek.getDate() + i);
        
        const dateKey = formatDateKey(d);
        const isToday = dateKey === todayKey;

        week.push({
            label: labels[i],
            dateKey,
            isToday,
            date: d
        });
    }

    return week;
}

/**
 * Returns a readable date string (e.g., "Monday, Jan 5")
 */
export function getReadableDate(dateKey: string): string {
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    
    return new Intl.DateTimeFormat('en-US', {
        weekday: 'long',
        month: 'short',
        day: 'numeric'
    }).format(date);
}

/**
 * Returns a formatted Month Year string (e.g., "January 2026")
 */
export function formatMonthYear(date: Date): string {
    return new Intl.DateTimeFormat('en-US', {
        month: 'long',
        year: 'numeric'
    }).format(date);
}

/**
 * Formats the week-strip header label from the first and last days of a week:
 * - Same month: "November 2026"
 * - Spanning months in the same year: "Nov – Dec 2026"
 * - Spanning years: "Dec 2026 – Jan 2027"
 */
export function formatWeekMonthRange(start: Date, end: Date): string {
    const startYear = start.getFullYear();
    const endYear = end.getFullYear();
    if (startYear === endYear && start.getMonth() === end.getMonth()) {
        return formatMonthYear(start);
    }
    const shortMonth = (date: Date) => new Intl.DateTimeFormat('en-US', { month: 'short' }).format(date);
    if (startYear === endYear) {
        return `${shortMonth(start)} – ${shortMonth(end)} ${endYear}`;
    }
    return `${shortMonth(start)} ${startYear} – ${shortMonth(end)} ${endYear}`;
}

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parses a strict local `YYYY-MM-DD` date key, returning `null` for malformed
 * strings or non-existent calendar dates (e.g., `2026-02-30`).
 */
export function parseDateKey(value: string | null | undefined): Date | null {
    if (!value) return null;
    const match = DATE_KEY_PATTERN.exec(value);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(year, month - 1, day);
    if (
        Number.isNaN(date.getTime()) ||
        date.getFullYear() !== year ||
        date.getMonth() !== month - 1 ||
        date.getDate() !== day
    ) {
        return null;
    }
    return date;
}

/**
 * Returns the relative path + search + hash with `?date=YYYY-MM-DD` set,
 * preserving all other query parameters (such as `?impersonate=`) and any hash.
 */
export function withDateParam(currentHref: string, dateKey: string): string {
    const url = new URL(currentHref);
    url.searchParams.set('date', dateKey);
    return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Adds (or subtracts) n weeks from a date
 */
export function addWeeks(date: Date, n: number): Date {
    const d = new Date(date);
    d.setDate(d.getDate() + (n * 7));
    return d;
}
/** A day key as "Dec 22", with the year when it is not `nowYear`. */
export function shortIsoDate(dateKey: string, nowYear: number): string {
    const parsed = parseDateKey(dateKey);
    if (!parsed) return dateKey;
    return new Intl.DateTimeFormat('en-US', parsed.getFullYear() === nowYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }).format(parsed);
}
