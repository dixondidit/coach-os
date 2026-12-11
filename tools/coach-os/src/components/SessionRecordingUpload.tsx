import { useEffect, useRef, useState } from 'react';
import { nextSessionPollDelay, queuedJobMessage, sessionJobDetails, sessionPhaseLabels, workerMessage, type SessionProgressJob, type SessionWorker } from '../lib/sessionProgressUi';

type Job = SessionProgressJob & { id: string; sessionId: string; kind: 'session' | 'dictation'; error?: string; createdAt: number; updatedAt: number };
type Props = { email: string; disabled: boolean; onBusy: (busy: boolean) => void; onOpen: (id: string) => void; session?: { id: string; date: string; title: string } };
const button = 'rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40';
const field = 'mt-1 block w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink outline-hidden focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20';
async function result(response: Response) { const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Recording request failed.'); return data; }
export default function SessionRecordingUpload({email, disabled, onBusy, onOpen, session}: Props) {
  const [expanded, setExpanded] = useState(false);
  const [kind, setKind] = useState('session');
  const [date, setDate] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; });
  const [title, setTitle] = useState('Coaching session');
  const [file, setFile] = useState<File | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [worker, setWorker] = useState<SessionWorker | null>(null);
  const [loadedScope, setLoadedScope] = useState('');
  const [statusScope, setStatusScope] = useState('');
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const key = useRef(crypto.randomUUID());
  const mounted = useRef(true);
  const callback = useRef(onBusy);
  const scopeKey = `${email}\u0000${session?.id || ''}`;
  callback.current = onBusy;
  useEffect(() => { mounted.current = true; return () => { mounted.current=false; callback.current(false); }; }, []);
  useEffect(() => { callback.current(uploading); }, [uploading]);
  useEffect(() => { key.current=crypto.randomUUID(); }, [file, date, title, kind, email, session?.id]);
  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined; let polling = false;
    const scope = new URLSearchParams({ email });
    if (session?.id) scope.set('id', session.id);
    async function poll() {
      if (polling || document.hidden || abort.signal.aborted) return;
      polling = true;
      let delay = 10_000;
      try {
        const data = await result(await fetch(`/api/session-jobs?${scope}`, { signal: abort.signal })) as { jobs: Job[]; worker: SessionWorker };
        if (!abort.signal.aborted) { setJobs(data.jobs); setWorker(data.worker); setLoadedScope(scopeKey); setStatusError(''); setStatusScope(scopeKey); delay = nextSessionPollDelay(data.jobs, data.worker); }
      } catch(e) { if(!abort.signal.aborted) { setStatusError(e instanceof Error ? e.message : 'Unable to load processing status.'); setStatusScope(scopeKey); } }
      finally { polling = false; }
      if(!abort.signal.aborted && !document.hidden) timer=setTimeout(poll,delay);
    }
    function visibility() { if (timer) clearTimeout(timer); if (!document.hidden) void poll(); }
    document.addEventListener('visibilitychange', visibility);
    void poll(); return () => { abort.abort(); if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [email, session?.id, epoch, scopeKey]);
  async function upload(event: React.FormEvent) {
    event.preventDefault(); if(!file || disabled || uploading || (kind==='dictation'&&!session)) return;
    setUploading(true); setError('');
    const body = new FormData(); body.set('email',email); body.set('kind',kind); body.set('file',file); body.set('idempotencyKey',key.current);
    body.set('date',kind==='dictation' ? session!.date : date); body.set('title',kind==='dictation' ? session!.title : title);
    if(kind==='dictation') body.set('id',session!.id);
    try {
      const data=await result(await fetch('/api/session-jobs',{method:'POST',body}));
      if(!mounted.current)return;
      setEpoch(v=>v+1); setExpanded(false); setFile(null); key.current=crypto.randomUUID(); onOpen(data.sessionId);
    } catch(e) { if(mounted.current)setError(`${e instanceof Error ? e.message : 'Upload failed.'} Retry with the same file to recover the upload.`); }
    finally {if(mounted.current)setUploading(false);}
  }
  async function requeue(job:Job, action:'retry'|'regenerate') {
    setUploading(true);setError('');
    try { await result(await fetch('/api/session-jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,jobId:job.id,action})})); if(mounted.current)setEpoch(v=>v+1); }
    catch(e){if(mounted.current)setError(e instanceof Error?e.message:action==='retry'?'Retry failed.':'Regenerate failed.');}
    finally{if(mounted.current)setUploading(false);}
  }
  function regenerate(job:Job) {
    if(!window.confirm('Regenerate the private notes and client recap from this session\'s transcript? The current notes and recap are replaced and approvals are cleared; the previous content stays in the session history.')) return;
    void requeue(job,'regenerate');
  }
  const visibleJobs = loadedScope === scopeKey ? jobs : [];
  const visibleWorker = loadedScope === scopeKey ? worker : null;
  const visibleStatusError = statusScope === scopeKey ? statusError : '';
  const workerStatusMessage = visibleWorker ? workerMessage(visibleWorker) : null;
  const queuedStatusMessage = queuedJobMessage(visibleWorker, Boolean(visibleStatusError));
  return <section className="mb-4 rounded-xl border border-coach-accent/25 bg-coach-accent-soft/40 p-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-sm font-bold text-coach-ink">Recording intake</h2><p className="mt-1 text-xs text-coach-muted">Upload a recording to prepare a private draft for review.</p></div><button type="button" disabled={disabled||uploading} className={button} onClick={()=>setExpanded(!expanded)}>{expanded?'Close upload':'Upload recording'}</button></div>
    {visibleStatusError&&<p role="status" className="mt-3 text-sm text-amber-800">Processing status unavailable. {visibleStatusError}</p>}
    {!visibleStatusError&&visibleWorker&&workerStatusMessage&&<div role="status" className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"><p className="font-semibold">Processor attention needed</p><p className="mt-1">{workerStatusMessage}</p>{visibleWorker.lastSeenAt&&<p className="mt-1 text-xs">Last check-in {new Date(visibleWorker.lastSeenAt).toLocaleString()}</p>}</div>}
    {error&&<p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
    {expanded&&<form onSubmit={upload} className="mt-4"><fieldset disabled={disabled||uploading} className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm font-semibold text-coach-ink">Recording type<select className={field} value={kind} onChange={e=>setKind(e.target.value)}><option value="session">Client session</option><option value="dictation" disabled={!session}>Private dictation for selected session</option></select></label>
      {kind==='session'?<><label className="text-sm font-semibold text-coach-ink">Session date<input required type="date" className={field} value={date} onChange={e=>setDate(e.target.value)}/></label><label className="text-sm font-semibold text-coach-ink">Session label<input required className={field} value={title} onChange={e=>setTitle(e.target.value)}/></label></>:<p className="text-sm text-coach-muted">Private dictation for {session?.title} · {session?.date}. Its transcript stays in your private coach note.</p>}
      <label className="text-sm font-semibold text-coach-ink">Audio or video<input required type="file" accept="audio/*,video/*" className={field} onChange={e=>setFile(e.target.files?.[0]||null)}/></label>
      <div className="sm:col-span-2"><button className="rounded-lg bg-coach-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40" disabled={!file||uploading}>{uploading?'Uploading…':kind==='session'?'Transcribe & prepare recap':'Transcribe private dictation'}</button></div>
    </fieldset></form>}
    {visibleJobs.length>0&&<div className="mt-4 space-y-2">{visibleJobs.slice(0,8).map(job=><div key={job.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-coach-border bg-coach-card p-3"><div><p className="text-sm font-semibold text-coach-ink">{sessionPhaseLabels[job.state]}</p><p className="mt-1 text-xs text-coach-muted">{new Date(job.createdAt).toLocaleString()}</p>{sessionJobDetails(job).map(detail=><p key={detail} className="mt-1 text-xs text-coach-muted">{detail}</p>)}{job.error&&<p className="mt-1 text-xs text-red-700">{job.error}</p>}{job.state==='queued'&&queuedStatusMessage&&<p className="mt-1 text-xs text-coach-muted">{queuedStatusMessage}</p>}{job.state==='conflict'&&<p className="mt-1 text-xs text-amber-800">Generated material was retained because the review changed while processing.</p>}</div><div className="flex gap-2">{job.state==='conflict'&&<a className={button} href={`/api/session-jobs?email=${encodeURIComponent(email)}&artifact=${encodeURIComponent(job.id)}`} target="_blank" rel="noreferrer">Open retained material</a>}{job.state==='failed'&&<button disabled={uploading||disabled} className={button} onClick={()=>void requeue(job,'retry')}>Retry processing</button>}{(job.state==='completed'||job.state==='conflict')&&job.kind==='session'&&<button disabled={uploading||disabled} className={button} onClick={()=>regenerate(job)}>Regenerate recap</button>}<button disabled={uploading||disabled} className={button} onClick={()=>onOpen(job.sessionId)}>{job.state==='completed'?'Open draft':'Open session'}</button></div></div>)}</div>}
  </section>;
}
