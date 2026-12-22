import { useEffect, useRef, useState, type RefObject } from 'react';
import { drawLiveShapes, frameRect, isLiveMark, toFrame, type FrameRect, type VideoFit } from '../../lib/liveTelestration';
import type { LiveShape, LiveTool } from '../../lib/realtimeProtocol';

/**
 * A transparent canvas laid exactly over a video, image or 3D stage:
 * it draws live telestration marks where they belong on the frame or picture,
 * and, given `draw`, turns pointer drags on it into new marks. Render it as a
 * sibling of the media inside the same positioned parent; it follows the
 * element's box, its intrinsic size and its fit. `mirrored` flips it with a
 * mirrored self view, so a mark stays on the same body part.
 */
export default function TelestrationCanvas({ media, fit, shapes, mirrored = false, draw, label, canvasRef, laser }: {
  media: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement | null;
  fit: VideoFit;
  shapes: readonly LiveShape[];
  mirrored?: boolean;
  draw?: { tool: LiveTool; colour: string; onStart?: () => void; onShape: (shape: LiveShape) => void };
  canvasRef?: RefObject<HTMLCanvasElement | null>;
  laser?: string;
  label?: string;
}) {
  const localCanvas = useRef<HTMLCanvasElement>(null);
  const canvas = canvasRef ?? localCanvas;
  const drawing = useRef<LiveShape | null>(null);
  const [measured, setLayout] = useState<{ media: HTMLElement; box: { left: number; top: number; width: number; height: number }; rect: FrameRect } | null>(null);
  // A layout counts only for the element it was measured on, so a new element is never drawn on through the old one's box.
  const layout = measured?.media === media ? measured : null;

  // Track the element's box and intrinsic size: the element resizes with the layout, a video's frame with the sender's camera and orientation, and an image once it loads.
  useEffect(() => {
    if (!media) { setLayout(null); return; }
    const measure = () => {
      const box = { left: media.offsetLeft, top: media.offsetTop, width: media.offsetWidth, height: media.offsetHeight };
      const size = media instanceof HTMLImageElement
        ? { width: media.naturalWidth, height: media.naturalHeight }
        : media instanceof HTMLCanvasElement ? box : { width: media.videoWidth, height: media.videoHeight };
      const rect = frameRect(box, size, fit);
      setLayout((previous) => {
        if (!rect) return null;
        const same = previous && previous.media === media && previous.box.left === box.left && previous.box.top === box.top && previous.box.width === box.width && previous.box.height === box.height
          && previous.rect.width === rect.width && previous.rect.height === rect.height;
        return same ? previous : { media, box, rect };
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(media);
    const events = media instanceof HTMLImageElement ? ['load'] : ['resize', 'loadedmetadata'];
    events.forEach((event) => media.addEventListener(event, measure));
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      events.forEach((event) => media.removeEventListener(event, measure));
      window.removeEventListener('resize', measure);
    };
  }, [media, fit]);

  const redraw = () => {
    const element = canvas.current;
    if (!element || !layout) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(layout.box.width * ratio);
    const height = Math.round(layout.box.height * ratio);
    if (element.width !== width) element.width = width;
    if (element.height !== height) element.height = height;
    const context = element.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, width, height);
    drawLiveShapes(context, drawing.current ? [...shapes, drawing.current] : shapes, layout.rect, ratio);
  };
  useEffect(redraw, [layout, shapes]);

  if (!layout) return null;

  const at = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return toFrame({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, layout.rect);
  };
  const pointLaser = (event: React.PointerEvent<HTMLCanvasElement>) => {
    redraw();
    const context = event.currentTarget.getContext('2d');
    if (!context || !laser) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    context.save();
    context.scale(event.currentTarget.width / bounds.width, event.currentTarget.height / bounds.height);
    context.beginPath();
    context.arc(event.clientX - bounds.left, event.clientY - bounds.top, 7, 0, 2 * Math.PI);
    context.shadowBlur = 10;
    context.shadowColor = laser;
    context.fillStyle = laser;
    context.fill();
    context.lineWidth = 2;
    context.strokeStyle = '#fff';
    context.stroke();
    context.restore();
  };
  const handlers = laser ? {
    onPointerMove: pointLaser,
    onPointerDown: pointLaser,
    onPointerLeave: redraw,
    onPointerCancel: redraw,
    onPointerUp: (event: React.PointerEvent<HTMLCanvasElement>) => { if (event.pointerType !== 'mouse') redraw(); },
  } : draw ? {
    onPointerDown: (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      draw.onStart?.();
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
      const point = at(event);
      drawing.current = draw.tool === 'pen' ? { tool: 'pen', colour: draw.colour, points: [point] } : { tool: draw.tool, colour: draw.colour, from: point, to: point };
      redraw();
    },
    onPointerMove: (event: React.PointerEvent<HTMLCanvasElement>) => {
      const shape = drawing.current;
      if (!shape) return;
      if (shape.tool === 'pen') shape.points.push(at(event));
      else shape.to = at(event);
      redraw();
    },
    onPointerUp: () => {
      const shape = drawing.current;
      drawing.current = null;
      if (shape && isLiveMark(shape, layout.rect)) draw.onShape(shape);
      else redraw();
    },
    onPointerCancel: () => { drawing.current = null; redraw(); },
  } : {};

  return (
    <canvas
      ref={canvas}
      className="telestration-canvas"
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-marks={shapes.length}
      style={{
        position: 'absolute',
        left: layout.box.left,
        top: layout.box.top,
        width: layout.box.width,
        height: layout.box.height,
        transform: mirrored ? 'scaleX(-1)' : undefined,
        pointerEvents: draw || laser ? 'auto' : 'none',
        touchAction: draw || laser ? 'none' : undefined,
        cursor: laser ? 'none' : draw ? 'crosshair' : undefined,
      }}
      {...handlers}
    />
  );
}
