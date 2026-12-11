import { useEffect, useReducer, useRef, useState } from 'react';
import { coachDay } from '../lib/dateKeys';
import { agendaTransport, fetchAgendas, LiveAgenda, pickAgenda, type LiveAgendaView } from '../lib/liveAgenda';
import type { SessionAgenda } from '../lib/sessionAgendaStore';

/**
 * A client's Session Agendas for the Cockpit (issue #463): the active ones to
 * switch between, and the one being worked as a `LiveAgenda` whose check-offs
 * and note save themselves.
 *
 *   const agendas = useSessionAgendas(email, pickedDate, active, onDirtyChange);
 *   agendas.selected?.agenda.items      // with unsaved edits applied
 *   agendas.live?.toggle(itemId)
 *
 * It opens on the agenda for `date` (today without one), then the next one
 * coming. The list is read again each time `active` turns true and when the
 * window regains focus, so an agenda approved in chat shows without a reload;
 * unsaved edits stay on top. `onDirtyChange` hears true while any edit is not
 * yet stored, and `onStored` is called each time the server's copy of a worked
 * agenda moves on. Edits still unsaved when the page goes away are sent with it.
 */
export function useSessionAgendas(email: string, date: string | undefined, active: boolean, onDirtyChange?: (dirty: boolean) => void, onStored?: () => void) {
  const [listed, setListed] = useState<SessionAgenda[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const lives = useRef(new Map<string, LiveAgenda>());
  /** Agendas started on this page. A list read that began before one was stored must not drop it. */
  const started = useRef(new Map<string, SessionAgenda>());
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!active) return;
    let reading = new AbortController();
    const load = () => {
      // Only the newest read counts; an older one still in the air is dropped.
      reading.abort();
      const controller = reading = new AbortController();
      fetchAgendas(email, controller.signal)
        .then((agendas) => {
          if (controller.signal.aborted) return;
          for (const agenda of agendas) lives.current.get(agenda.agendaId)?.adopt(agenda);
          const known = new Set(agendas.map((agenda) => agenda.agendaId));
          // Once the server lists an agenda started here, its own copy is the one to trust.
          for (const agendaId of known) started.current.delete(agendaId);
          setListed([...agendas, ...[...started.current.values()].filter((agenda) => !known.has(agenda.agendaId))]);
          setError(null);
        })
        .catch((cause) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load the session agenda.'); });
    };
    load();
    window.addEventListener('focus', load);
    return () => { reading.abort(); window.removeEventListener('focus', load); };
  }, [email, active, attempt]);

  useEffect(() => {
    const sendUnsaved = () => { for (const live of lives.current.values()) live.leave(); };
    window.addEventListener('pagehide', sendUnsaved);
    return () => {
      window.removeEventListener('pagehide', sendUnsaved);
      for (const live of lives.current.values()) live.dispose();
      lives.current.clear();
      started.current.clear();
    };
  }, [email]);

  // What the server listed, with each agenda worked on this page as its own latest copy. One the list leaves out (it caps closed ones) stays while it is on screen or holds an unsaved edit.
  const listedIds = new Set((listed ?? []).map((agenda) => agenda.agendaId));
  const worked = new Map([...lives.current]
    .filter(([agendaId, live]) => listedIds.has(agendaId) || agendaId === selectedId || live.view().dirty)
    .map(([agendaId, live]) => [agendaId, live.view().agenda]));
  const agendas = [...(listed ?? []).filter((agenda) => !worked.has(agenda.agendaId)), ...worked.values()];
  const open = agendas.filter((agenda) => agenda.status === 'active').sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate));
  // An agenda closed here stays on screen, so Reopen is one click away, until another is picked.
  const chosen = agendas.find((agenda) => agenda.agendaId === selectedId) ?? pickAgenda(open, date ?? coachDay());

  // The agenda it opened on stays the one on screen, whatever closes or is approved later.
  const chosenId = chosen?.agendaId ?? null;
  useEffect(() => { if (chosenId && !selectedId) setSelectedId(chosenId); }, [chosenId, selectedId]);

  // Made on first use and kept in the ref, so a render that asks again gets the same one. Nothing here renders under StrictMode; if that changes, make it in an effect, since the cleanup above disposes what a discarded render made.
  let live: LiveAgenda | null = null;
  if (chosen) {
    live = lives.current.get(chosen.agendaId) ?? null;
    if (!live) {
      live = new LiveAgenda(chosen, agendaTransport);
      live.subscribe(redraw);
      lives.current.set(chosen.agendaId, live);
    }
  }
  const selected: LiveAgendaView | null = live?.view() ?? null;

  const dirty = [...lives.current.values()].some((each) => each.view().dirty);
  useEffect(() => {
    if (dirty !== dirtyRef.current) { dirtyRef.current = dirty; onDirtyChange?.(dirty); }
  });
  // Every stored write moves its agenda's revision on, whatever else is still unsaved.
  const stored = [...lives.current.values()].reduce((sum, each) => sum + each.view().agenda.revision, 0);
  useEffect(() => { onStored?.(); }, [stored]);

  // A closed agenda with an edit still unsaved stays pickable, so its retry or conflict can be reached.
  const unsettled = agendas.filter((agenda) => agenda.status !== 'active' && agenda.agendaId !== chosenId && lives.current.get(agenda.agendaId)?.view().dirty);

  return {
    /** False until the first list has arrived. */
    loaded: listed !== null,
    error,
    reload: () => setAttempt((count) => count + 1),
    /** The agendas to switch between: every active one, plus the one on screen if it was just closed and any closed one with an unsaved edit. */
    choices: [...open, ...(chosen && chosen.status !== 'active' ? [chosen] : []), ...unsettled],
    selected,
    live,
    select: (agendaId: string) => { void live?.flush(); setSelectedId(agendaId); },
    /** Adds an agenda made here to the list and shows it. */
    add: (agenda: SessionAgenda) => {
      started.current.set(agenda.agendaId, agenda);
      setListed((current) => [...(current ?? []).filter((listedAgenda) => listedAgenda.agendaId !== agenda.agendaId), agenda]);
      setSelectedId(agenda.agendaId);
    },
  };
}
