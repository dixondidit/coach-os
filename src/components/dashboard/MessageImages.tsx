import { useEffect, useRef, useState } from 'react';
import { sourceTimeLabel, type MessageImageView } from '../../lib/coachReplyImageViews';

/** One image's signed links: `still` is the bounded frame the grid shows, `full` the upload itself. */
export type MessageImageDelivery = { position: number; full: { url: string }; still: { url: string } };

/** A still's source video: `jump` plays it from the still's frame, or is null when the video can no longer play (issue #290). */
export type MessageImageSource = { jump: (() => void) | null };

/**
 * The images on a coach reply (issue #287, ADR 0043). The ready ones are signed
 * together, once, when the message shows; there is no unsigned link to fall
 * back on, so a failure offers to try again. A tap opens the image in a native
 * dialog, which fills a phone screen without a route; inside it the image is a
 * bare <img> with nothing on it, so a long press in iOS Safari offers Save to
 * Photos. A still grabbed from the client's video carries a chip with the
 * frame time ("0:34 ▶") that plays that video from there; once the video can
 * no longer play, the chip shows the time alone.
 */
export default function MessageImages({ images, own, loadDelivery, sourceOf = () => ({ jump: null }) }: {
  images: MessageImageView[];
  own: boolean;
  loadDelivery: () => Promise<MessageImageDelivery[]>;
  sourceOf?: (source: NonNullable<MessageImageView['source']>) => MessageImageSource;
}) {
  const [delivery, setDelivery] = useState<MessageImageDelivery[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [viewing, setViewing] = useState<number | null>(null);
  const viewer = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const sorted = [...images].sort((a, b) => a.position - b.position);
  const ready = sorted.filter(image => image.status === 'ready');
  // Signs again only when another image becomes ready, not on every poll of the thread.
  const readyKey = ready.map(image => image.position).join(',');
  const links = ready.flatMap(image => delivery.filter(link => link.position === image.position));
  const load = () => {
    const current = ++generation.current;
    setState('loading');
    loadDelivery().then(
      signed => { if (current === generation.current) { setDelivery(signed); setState('ready'); } },
      () => { if (current === generation.current) setState('failed'); },
    );
  };
  useEffect(() => { if (readyKey) load(); }, [readyKey]);
  useEffect(() => { if (viewing !== null && viewer.current && !viewer.current.open) viewer.current.showModal(); }, [viewing]);
  const step = (by: number) => setViewing(current => current === null ? null : (current + by + links.length) % links.length);

  if (sorted.every(image => image.status === 'uploading')) {
    if (sorted.every(image => image.abandoned)) return <p className="comm-video-state" role="note">{own ? 'These images did not finish uploading. Send them again.' : 'These images did not finish uploading.'}</p>;
    return <p className="comm-video-state" role="status">Uploading images…</p>;
  }
  if (sorted.every(image => image.status === 'error')) return <p className="comm-video-state" role="note">{own ? 'The images could not be sent. Try again.' : 'The images could not be sent.'}</p>;
  if (state === 'failed') {
    return <div className="comm-images-state">
      <p className="comm-video-state" role="alert">Images could not load.</p>
      <button type="button" onClick={load}>Try again</button>
    </div>;
  }

  const columns = Math.min(4, Math.max(1, ready.length));
  const single = columns === 1;
  return <>
    <div className={`comm-images comm-images-${columns}`} aria-busy={state === 'loading'}>
      {sorted.filter(image => image.status !== 'uploading').map(image => {
        if (image.status === 'error') return <div key={image.position} className="comm-image comm-image-failed" role="note">Could not be sent</div>;
        const index = links.findIndex(link => link.position === image.position);
        if (state === 'loading' || index < 0) return <div key={image.position} className="comm-image comm-image-loading" aria-hidden="true" style={single ? { aspectRatio: String(image.aspect ?? 4 / 3) } : undefined} />;
        const open = <button key={image.position} type="button" className="comm-image" aria-label={`Open image ${index + 1} of ${links.length}`} style={single && image.aspect ? { aspectRatio: String(image.aspect) } : undefined} onClick={() => setViewing(index)}>
          <img src={links[index].still.url} alt="" loading="lazy" draggable={false} />
        </button>;
        if (!image.source) return open;
        const source = sourceOf(image.source);
        const time = sourceTimeLabel(image.source.time_ms);
        return <div key={image.position} className="comm-image-cell">
          {open}
          {source.jump
            ? <button type="button" className="comm-image-chip" aria-label={`Play the video from ${time}`} onClick={source.jump}>{time} ▶</button>
            : <span className="comm-image-chip">{time}</span>}
        </div>;
      })}
    </div>
    {/* Only a tap on the backdrop (the dialog itself) closes it; the image keeps its long press. */}
    {links.length > 0 && <dialog
      ref={viewer}
      className="comm-image-viewer"
      aria-label={viewing === null ? undefined : `Image ${viewing + 1} of ${links.length}`}
      onClose={() => setViewing(null)}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
      onKeyDown={event => {
        if (links.length < 2) return;
        if (event.key === 'ArrowLeft') { event.preventDefault(); step(-1); }
        if (event.key === 'ArrowRight') { event.preventDefault(); step(1); }
      }}
    >
      {viewing !== null && links[viewing] && <>
        <button type="button" className="comm-image-close" onClick={() => viewer.current?.close()}>Close</button>
        {links.length > 1 && <>
          <button type="button" className="comm-image-previous" aria-label="Previous image" onClick={() => step(-1)}>‹</button>
          <button type="button" className="comm-image-next" aria-label="Next image" onClick={() => step(1)}>›</button>
        </>}
        <img src={links[viewing].full.url} alt="" />
      </>}
    </dialog>}
  </>;
}
