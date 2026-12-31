import type { ShoulderStructure, ShoulderView } from 'anatomy-rig-viewer';

const bones = {
  scapula: 'Scapula', clavicle: 'Clavicle', humerus: 'Humerus', ribs: 'Ribs',
};
const muscles = {
  supraspinatus: 'Supraspinatus', infraspinatus: 'Infraspinatus', teresMinor: 'Teres minor',
  subscapularis: 'Subscapularis', serratus: 'Serratus anterior',
};

type Props = {
  view: ShoulderView | null;
  onChange: (view: ShoulderView | null) => void;
  onRecenter: () => void;
};

export default function ShoulderControls({ view, onChange, onRecenter }: Props) {
  const button = (selected = false) => 'rounded-md border px-2 py-1 font-semibold ' + (selected
    ? 'border-dash-accent bg-dash-accent text-white'
    : 'border-dash-line bg-dash-ground text-dash-ink');
  const structures = {
    ...bones,
    ...(view?.layer === 'muscles' && muscles),
    ...(view?.showLat && { latissimus: 'Latissimus dorsi' }),
  };

  return (
    <div className="space-y-1.5" role="group" aria-label="Shoulder anatomy">
      <button type="button" className={button() + ' w-full'} aria-expanded={!!view}
        onClick={() => onChange(view ? null : { side: 'right', layer: 'bones' })}>
        {view ? 'Close shoulder cutaway' : 'Shoulder cutaway'}
      </button>
      {view && <>
        <div className="grid grid-cols-2 gap-1">
          {(['left', 'right'] as const).map(side => (
            <button key={side} type="button" className={button(view.side === side)} aria-pressed={view.side === side}
              onClick={() => onChange({ ...view, side })}>
              {side === 'right' ? 'Right shoulder' : 'Left shoulder'}
            </button>
          ))}
          {(['bones', 'muscles'] as const).map(layer => (
            <button key={layer} type="button" className={button(view.layer === layer)} aria-pressed={view.layer === layer}
              onClick={() => onChange({ ...view, layer,
                focus: layer === 'bones' && view.focus && view.focus in muscles ? undefined : view.focus })}>
              {layer === 'bones' ? 'Bones' : 'Muscles'}
            </button>
          ))}
          <button type="button" className={button(!!view.showLat)} aria-pressed={!!view.showLat}
            onClick={() => onChange({ ...view, showLat: !view.showLat,
              focus: view.focus === 'latissimus' ? undefined : view.focus })}>Lat</button>
          <button type="button" className={button()} onClick={onRecenter}>Recenter</button>
        </div>
        <select aria-label="Focus on structure" value={view.focus ?? ''}
          onChange={event => onChange({ ...view, focus: (event.target.value || undefined) as ShoulderStructure | undefined })}>
          <option value="">All structures</option>
          {Object.entries(structures).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </>}
    </div>
  );
}
