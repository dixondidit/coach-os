import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { Move3D, Pencil, Pointer } from 'lucide-react';
import AnatomyRigPlayer from '../../../../src/components/anatomy/AnatomyRigPlayer';
import type { AnatomyStage } from '../../../../src/components/anatomy/AnatomyRigCanvas';
import TelestrationCanvas from '../../../../src/components/dashboard/TelestrationCanvas';
import { MARKUP_COLOURS } from '../../../../src/lib/frameMarkup';
import { TELESTRATION_MAX_SHAPES, type LiveShape, type LiveTool } from '../../../../src/lib/realtimeProtocol';
import { composeDemo } from '../lib/presentationVideo';
import type { Presentation } from './usePresentationVideo';
import LiveDrawingTools from './LiveDrawingTools';

const modes = [
  { name: 'Move', key: 'Z', icon: Move3D },
  { name: 'Point', key: 'P', icon: Pointer },
  { name: 'Draw', key: 'D', icon: Pencil },
] as const;
type Mode = typeof modes[number]['name'];

export default function LiveAnatomyPresentation({ media, panel, publishing, publish, onFailure, shortcut }: {
  media: Presentation;
  panel: HTMLElement | null;
  publishing: boolean;
  publish: (media: Presentation, output: HTMLCanvasElement) => Promise<void>;
  onFailure: (media: Presentation) => void;
  shortcut: Ref<(key: string) => void>;
}) {
  const [stage, setStage] = useState<AnatomyStage | null>(null);
  const [controls, setControls] = useState<HTMLDivElement | null>(null);
  const [mode, setMode] = useState<Mode>('Move');
  const [tool, setTool] = useState<LiveTool>('arrow');
  const [colour, setColour] = useState<string>(MARKUP_COLOURS[0].value);
  const [marks, setMarks] = useState<LiveShape[]>([]);
  const ink = useRef<HTMLCanvasElement>(null);
  const [output] = useState(() => document.createElement('canvas'));

  // These marks travel in the picture, never in the client's camera mark set.
  const clearView = useCallback(() => {
    setMarks(previous => previous.length ? [] : previous);
    setMode(current => current === 'Draw' ? 'Move' : current);
  }, []);
  useLayoutEffect(() => { clearView(); setMode('Move'); }, [media, clearView]);
  const failed = useCallback(() => onFailure(media), [media, onFailure]);

  useEffect(() => {
    if (!stage || !publishing) return;
    return composeDemo(output, stage.canvas, () => ink.current,
      () => { void publish(media, output).catch(failed); }, failed);
  }, [stage, media, output, publishing, publish, failed]);

  const choose = (next: Mode) => {
    if (next === 'Draw') stage?.pause();
    setMode(next);
  };
  useImperativeHandle(shortcut, () => key => {
    if (!stage) return;
    const selected = modes.find(mode => mode.key === key.toUpperCase());
    if (selected) choose(selected.name);
    else if (key.toLowerCase() === 'k') stage.togglePlay();
    else if (key === ',' || key === '.') stage.step(key === ',' ? -1 : 1);
  });

  return (
    <div className="live-presentation">
      <AnatomyRigPlayer
        title={media.name}
        anatomyDemo={{
          motionId: media.motionId,
          cameraPreset: media.cameraPreset ?? null,
          defaultPhase: media.defaultPhase ?? null,
          playbackConfig: {},
          poster: null,
        }}
        presentation={{ controls, onStage: setStage, onViewChange: clearView }}
        onPlayback={status => { if (status === 'failed') failed(); }}
      />
      {stage && (
        <TelestrationCanvas
          key={mode}
          canvasRef={ink}
          media={stage.canvas}
          fit="contain"
          label={mode === 'Draw' ? 'Draw on the demo' : mode === 'Point' ? 'Point at the demo' : undefined}
          shapes={marks}
          laser={mode === 'Point' ? '#ff304f' : undefined}
          draw={mode === 'Draw' ? {
            tool, colour, onStart: stage.pause,
            onShape: shape => setMarks(previous => [...previous, shape].slice(-TELESTRATION_MAX_SHAPES)),
          } : undefined}
        />
      )}
      {panel && createPortal(
        <>
          <div className="live-demo-modes" role="group" aria-label="3D tools">
            {modes.map(({ name, key, icon: Icon }) => (
              <button key={name} type="button" disabled={!stage} aria-pressed={mode === name} aria-keyshortcuts={key}
                title={name + ' (' + key + ')'} onClick={() => choose(name)}>
                <Icon aria-hidden size={16} />{name}
              </button>
            ))}
          </div>
          {mode === 'Draw' ? (
            <div className="live-draw" role="toolbar" aria-label="Draw on demo">
              <LiveDrawingTools tool={tool} setTool={setTool} colour={colour} setColour={setColour}
                canUndo={!!marks.length} canClear={!!marks.length}
                onUndo={() => setMarks(prev => prev.slice(0, -1))} onClear={() => setMarks([])} />
            </div>
          ) : (
            <p className="live-hint">{mode === 'Point' ? 'Move over the demo to point.' : 'Drag to rotate · Scroll to zoom · Right-drag to pan'}</p>
          )}
          <div ref={setControls} className="live-demo-controls" />
        </>, panel,
      )}
    </div>
  );
}
