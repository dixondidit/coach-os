/** Instants are Unix seconds, just like live sessions. Only the coach sees series metadata. */
export type AppointmentWindow = {
  id: string;
  clientEmail: string;
  startsAt: number;
  endsAt: number;
  status: 'scheduled' | 'cancelled';
  revision: number;
};

export const JOIN_EARLY_SECONDS = 10 * 60;
export const WAIT_SECONDS = 20;

export function joinWindowOpen(row: AppointmentWindow, now: number) {
  return row.status === 'scheduled' && now >= row.startsAt - JOIN_EARLY_SECONDS && now < row.endsAt;
}

export type Appointment = AppointmentWindow & {
  timeZone: string;
  seriesId: string | null;
  seriesIndex: number;
  seriesLength: number;
  exception: number;
  waiting?: number;
  liveSessionId?: string | null;
};

export function appointmentClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  });

  function local(seconds: number) {
    const parts = Object.fromEntries(formatter.formatToParts(seconds * 1000).map(({ type, value }) => [type, value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }

  // Interpret each week's wall time independently. Try the offsets on both sides
  // of a possible DST transition. A gap has no match, a fold has two. Ask for a
  // different time in either case instead of silently booking a different hour.
  function instant(date: string, time: string): number | null {
    const wall = Date.parse(`${date}T${time}:00Z`) / 1000;
    const matches = new Set<number>();
    for (const probe of [wall - 86400, wall + 86400]) {
      const at = local(probe);
      const offset = Date.parse(`${at.date}T${at.time}:00Z`) / 1000 - probe;
      const candidate = wall - offset;
      const check = local(candidate);
      if (check.date === date && check.time === time) matches.add(candidate);
    }
    return matches.size === 1 ? [...matches][0]! : null;
  }

  return { local, instant };
}
