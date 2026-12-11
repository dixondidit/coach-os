import { useEffect, useState } from 'react';
import { formatDateKey } from '../utils/date';

/**
 * Today's local `YYYY-MM-DD` key, kept current while the page stays open.
 * It moves at local midnight and whenever the page comes back into view
 * (`visibilitychange`, `pageshow`), since a sleeping phone delays timers.
 * Read every "today" decision from it so the week strip, the Today pill and
 * the rest-day bridge always agree on the day (#524 L2).
 */
export function useLocalDayKey(): string {
    const [dayKey, setDayKey] = useState(() => formatDateKey(new Date()));

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Re-reads the clock and re-arms for the next midnight; an early or late timer only re-arms.
        const refresh = () => {
            clearTimeout(timer);
            const now = new Date();
            setDayKey(formatDateKey(now));
            const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
            timer = setTimeout(refresh, midnight.getTime() - now.getTime());
        };
        const onVisible = () => {
            if (document.visibilityState === 'visible') refresh();
        };
        refresh();
        document.addEventListener('visibilitychange', onVisible);
        window.addEventListener('pageshow', refresh);
        return () => {
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener('pageshow', refresh);
        };
    }, []);

    return dayKey;
}
