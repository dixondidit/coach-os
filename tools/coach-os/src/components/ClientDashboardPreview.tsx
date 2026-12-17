import { useState } from 'react';
import { formatMonthDay } from '../lib/todayDashboard';
import { Monitor, RotateCw, Smartphone } from 'lucide-react';

export default function ClientDashboardPreview({ clientEmail, clientName, date, onReturn }: { date?: string; onReturn: (date?: string) => void; clientEmail: string; clientName: string }) {
  const [size, setSize] = useState<'desktop' | 'mobile'>('desktop');
  const [revision, setRevision] = useState(0);
  return <section className="mx-auto max-w-6xl px-4 py-5" aria-label={`Dashboard preview for ${clientName}`}>
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-lg font-bold text-gray-900">{clientName}’s dashboard</h1><p className="mt-1 text-sm text-gray-500">Published client view · Read-only</p></div>
      <div className="flex items-center gap-2">
        <button type="button" aria-label="Desktop preview" aria-pressed={size === 'desktop'} onClick={() => setSize('desktop')} className={`rounded-md border p-2 ${size === 'desktop' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-300 bg-white text-gray-600'}`}><Monitor size={18} /></button>
        <button type="button" aria-label="Mobile preview" aria-pressed={size === 'mobile'} onClick={() => setSize('mobile')} className={`rounded-md border p-2 ${size === 'mobile' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-300 bg-white text-gray-600'}`}><Smartphone size={18} /></button>
        <button type="button" onClick={() => setRevision(value => value + 1)} className="inline-flex items-center gap-2 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-600"><RotateCw size={16} /> Refresh</button>
      </div>
    </div>
    <button className="mb-3 text-sm font-semibold text-coach-accent" onClick={() => onReturn(date)}>
      {date ? `Return to ${formatMonthDay(date)} in Cockpit` : 'Return to Cockpit'}
    </button>
    <div className="mx-auto overflow-hidden rounded-xl border border-gray-300 bg-white shadow-sm transition-[max-width]" style={{ maxWidth: size === 'mobile' ? 390 : '100%' }}>
      <iframe key={`${clientEmail}:${revision}`} src={`/client-dashboard/${encodeURIComponent(clientEmail)}${date ? `?date=${date}` : ''}`} title={`${clientName}'s client dashboard`} className="block w-full border-0" style={{ height: 'max(360px, calc(100dvh - 230px))' }} sandbox="allow-same-origin allow-scripts allow-popups allow-modals allow-downloads" />
    </div>
  </section>;
}
