import { useEffect, useRef, useState } from 'react';
import { PATH_STRIDES, drawStill, stillInBox, stillPoint, type PathPoint, type Point } from '../../lib/frameMarkup';
import { drawHandles } from '../../lib/markupAdjust';
import { recordingSize } from '../../lib/voiceOverRecording';

/** A still the path can go on. `timeMs` is its frame's, which finds it in a compare still too. */
export type PathChoice = { timeMs: number; label: string; thumb: string };

/**
 * Tracing a movement path inside frame markup (issue #87). The client's video
 * stays in the markup player, out of sight, as it does for a voice-over; this
 * canvas shows its frame with the path so far. The coach clicks one point, the
 * markup moves the video on, and the finished path goes on the still they
 * choose. Points are in the video's own pixels.
 */
export default function PathTracer({ video, points, undoable, atLast, colour, stride, busy, locked, choices, onPoint, onUndo, onStride, onPlace, onStop }: {
  video: HTMLVideoElement | null;
  points: readonly PathPoint[];
  undoable: boolean;
  /** The video's last frame is shown, and has its point. */
  atLast: boolean;
  colour: string;
  stride: number;
  /** The video is on its way to another frame. */
  busy: boolean;
  /** The stills cannot change now. */
  locked: boolean;
  choices: PathChoice[];
  onPoint: (at: Point) => void;
  onUndo: () => void;
  onStride: (frames: number) => void;
  /** Puts the path on the still of that frame, or without one on the frame shown. */
  onPlace: (timeMs?: number) => void;
  onStop: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // The pointer that is down, and where it is. A second finger drops it until all have lifted.
  const aim = useRef<{ id: number; at: Point; time: number; touch: boolean } | null>(null);
  const fingers = useRef(new Set<number>());
  const [size] = useState(() => recordingSize({ width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0 }));
  /** The video's pixels to one of the canvas's. */
  const share = { x: (video?.videoWidth || size.width) / size.width, y: (video?.videoHeight || size.height) / size.height };
  const drawn = useRef({ points, colour });
  drawn.current = { points, colour };

  // Paint every display frame, so what is clicked is what the video shows.
  useEffect(() => {
    let handle = 0;
    const paint = () => {
      handle = requestAnimationFrame(paint);
      const element = canvas.current;
      // Not while a still is shown instead.
      if (!element?.offsetParent || !video || video.readyState < 2) return;
      const context = element.getContext('2d')!;
      context.drawImage(video, 0, 0, element.width, element.height);
      const screen = 1 / (stillInBox(element.getBoundingClientRect(), element).scaleX || 1);
      const path = drawn.current.points.map(point => ({ ...point, x: point.x / share.x, y: point.y / share.y }));
      if (path.length) drawStill(context, [{ tool: 'path', colour: drawn.current.colour, points: path }], element);
      drawHandles(context, path, 3 * screen);
      const held = aim.current;
      if (!held) return;
      // A finger hides what it points at, so lines cross under it.
      if (held.touch) {
        context.fillStyle = drawn.current.colour;
        context.fillRect(0, held.at.y - screen / 2, element.width, screen);
        context.fillRect(held.at.x - screen / 2, 0, screen, element.height);
      }
      drawHandles(context, [held.at], 5 * screen);
    };
    handle = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(handle);
  }, [video]);

  function pointAt(event: React.PointerEvent<HTMLCanvasElement>) {
    const element = canvas.current!;
    const { x, y } = stillPoint({ x: event.clientX, y: event.clientY }, element.getBoundingClientRect(), element);
    return { inside: x >= 0 && y >= 0 && x <= element.width && y <= element.height, x: Math.min(element.width, Math.max(0, x)), y: Math.min(element.height, Math.max(0, y)) };
  }
  function pointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    const touch = event.pointerType === 'touch';
    if (touch) fingers.current.add(event.pointerId);
    if (fingers.current.size > 1) { aim.current = null; return; }
    if (aim.current || !video) return;
    // Aimed at a frame that is already on its way out.
    if (busy || video.seeking) return;
    if (!video.paused) { video.pause(); return; }
    const at = pointAt(event);
    // The bars beside the video on a phone are no part of it.
    if (!at.inside) return;
    aim.current = { id: event.pointerId, at, time: video.currentTime, touch };
  }
  function pointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    if (aim.current?.id === event.pointerId) aim.current.at = pointAt(event);
  }
  function pointerUp(event: React.PointerEvent<HTMLCanvasElement>) {
    fingers.current.delete(event.pointerId);
    const held = aim.current;
    if (held?.id !== event.pointerId) return;
    aim.current = null;
    const { x, y } = pointAt(event);
    // Not if a key moved the video on while it was down.
    if (event.type === 'pointerup' && video?.paused && !video.seeking && video.currentTime === held.time) onPoint({ x: x * share.x, y: y * share.y });
  }

  const ready = points.length > 1 && !locked;
  return <div className="comm-tracer">
    <div className="comm-markup-canvas">
      <canvas
        ref={canvas}
        width={size.width}
        height={size.height}
        aria-label="Client video. Click the point to follow."
        style={busy ? { cursor: 'progress' } : undefined}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
      />
    </div>
    <p className="comm-tracer-hint" role="status">
      {atLast ? 'That was the last frame. Put the path on a still, or click to move this point.'
        : points.length ? `${points.length} ${points.length === 1 ? 'point' : 'points'}. Click the same spot on each frame.`
          : 'Click one point, such as the end of the bar. The video then moves on.'}
      <strong> A path is only right if the camera stays still.</strong>
    </p>
    <div className="comm-tracer-bar">
      <span className="comm-markup-group" role="group" aria-label="Frames between points"><span className="comm-muted">Every</span>{PATH_STRIDES.map(frames => <button key={frames} type="button" aria-pressed={stride === frames} aria-label={frames === 1 ? '1 frame' : `${frames} frames`} onClick={() => onStride(frames)}>{frames}</button>)}<span className="comm-muted">frames</span></span>
      <button type="button" disabled={!undoable} title="Take back the last point (⌘Z or ⌫)" onClick={onUndo}>Undo</button>
      <button type="button" aria-label="Stop tracing" onClick={onStop}>Stop<span className="comm-markup-word"> tracing</span></button>
    </div>
    <div className="comm-tracer-bar comm-tracer-stills" role="group" aria-label="Put the path on">
      <button type="button" className="comm-primary" disabled={!ready || busy} onClick={() => onPlace()}>Put it on this frame</button>
      {choices.map(choice => <button key={choice.timeMs} type="button" disabled={!ready} aria-label={`Put it on ${choice.label}`} title={choice.label} onClick={() => onPlace(choice.timeMs)}><img src={choice.thumb} alt="" /><span>{choice.label}</span></button>)}
    </div>
  </div>;
}
