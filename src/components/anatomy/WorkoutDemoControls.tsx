import { useId, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Lightbulb, Pause, Play, SlidersHorizontal } from 'lucide-react';
import type { CameraPreset, FrameState, MotionEntry } from 'anatomy-rig-viewer';
import { ANATOMY_CAMERA_LABELS, ANATOMY_CAMERA_PRESETS, anatomyPhaseIndex } from '../../lib/anatomyDemo';

type Props = {
  motion: MotionEntry;
  frame: FrameState;
  onTogglePlay: () => void;
  onPause: () => void;
  onSeek: (time: number) => void;
  speed: number;
  speedOptions: readonly number[];
  onSpeed: (speed: number) => void;
  camera: CameraPreset;
  onCamera: (camera: CameraPreset) => void;
  scrubber: ReactNode;
  expandButton?: ReactNode;
  renderMuscles?: () => ReactNode;
};

const action = 'inline-flex size-11 items-center justify-center rounded-full hover:bg-dash-ground active:bg-dash-line-soft';
const disclosure = 'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs font-semibold text-dash-muted hover:bg-dash-ground aria-expanded:bg-dash-accent-tint aria-expanded:text-dash-accent';
const select = 'mt-1 h-11 w-full rounded-lg border border-dash-line bg-dash-ground px-2 text-base font-medium text-dash-ink';

export default function WorkoutDemoControls({
  motion, frame, onTogglePlay, onPause, onSeek,
  speed, speedOptions, onSpeed, camera, onCamera, scrubber, expandButton, renderMuscles,
}: Props) {
  const tipsId = useId();
  const settingsId = useId();
  const [showTips, setShowTips] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { phases } = motion;
  const index = anatomyPhaseIndex(phases, frame.time);
  const canStep = phases.length > 1;
  const hasTips = phases.length ? phases.some((phase) => phase.cue.trim()) : Boolean(frame.cue);
  const step = (direction: -1 | 1) => {
    const next = (index + direction + phases.length) % phases.length;
    onSeek(phases[next].t);
  };

  return (
    <div className="@container px-1 pt-1.5 pb-2.5">
      <div
        className="flex min-h-10 items-center justify-between gap-2 px-2.5"
        aria-live={frame.playing ? 'off' : 'polite'}
        aria-atomic="true"
      >
        <h4 className="min-w-0 flex-1 text-[15px] leading-5 font-bold wrap-anywhere">{frame.phaseLabel}</h4>
        {canStep && (
          <span className="shrink-0 text-xs font-semibold text-dash-muted tabular-nums">
            <span className="sr-only">Position </span>{index + 1} / {phases.length}
          </span>
        )}
        {expandButton}
      </div>

      <div className="mt-1 grid grid-cols-[1fr_auto_1fr] items-center @min-[17.5rem]:px-1">
        <div>
          {hasTips && (
            <button
              type="button"
              aria-expanded={showTips}
              aria-controls={tipsId}
              onClick={() => {
                if (!showTips) onPause();
                setShowTips(!showTips);
              }}
              className={disclosure}
            >
              <Lightbulb size={18} aria-hidden="true" className="hidden @min-[17.5rem]:block" />
              Tips
            </button>
          )}
        </div>
        <div className="flex items-center @min-[17.5rem]:gap-1.5" role="group" aria-label="Movement playback">
          {canStep && (
            <button type="button" aria-label="Previous position" onClick={() => step(-1)} className={action}>
              <ChevronLeft size={24} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            aria-label={frame.playing ? 'Pause' : 'Play'}
            onClick={onTogglePlay}
            className="inline-flex size-12 items-center justify-center rounded-full bg-dash-accent text-white hover:bg-dash-accent-deep"
          >
            {frame.playing
              ? <Pause size={20} fill="currentColor" aria-hidden="true" />
              : <Play size={20} fill="currentColor" className="ml-0.5" aria-hidden="true" />}
          </button>
          {canStep && (
            <button type="button" aria-label="Next position" onClick={() => step(1)} className={action}>
              <ChevronRight size={24} aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="button"
          aria-label="Demo settings"
          title="Demo settings"
          aria-controls={settingsId}
          aria-expanded={settingsOpen}
          onClick={() => setSettingsOpen(!settingsOpen)}
          className={`${disclosure} justify-self-end`}
        >
          <SlidersHorizontal size={19} aria-hidden="true" />
        </button>
      </div>

      <p id={tipsId} hidden={!showTips} className="mx-2.5 mt-2 pb-1 text-sm leading-relaxed text-dash-ink">
        {showTips && (frame.cue || 'No tip for this position.')}
      </p>

      <div id={settingsId} hidden={!settingsOpen} className="mt-2.5 space-y-2 border-t border-dash-line px-2 pt-2">
        {settingsOpen && (
          <>
            <div className="flex items-center gap-2">{scrubber}</div>
            <div className="grid grid-cols-2 gap-2 text-xs font-semibold text-dash-muted">
              <label>
                Speed
                <select className={select} value={speed} onChange={(event) => onSpeed(Number(event.target.value))}>
                  {speedOptions.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
                </select>
              </label>
              <label>
                Camera
                <select className={select} value={camera} onChange={(event) => onCamera(event.target.value as CameraPreset)}>
                  {ANATOMY_CAMERA_PRESETS.map((preset) => (
                    <option key={preset} value={preset}>{ANATOMY_CAMERA_LABELS[preset]}</option>
                  ))}
                </select>
              </label>
              {canStep && (
                <label className="col-span-2 min-w-0">
                  Position
                  <select className={select} value={index} onChange={(event) => onSeek(phases[Number(event.target.value)].t)}>
                    {phases.map((phase, i) => <option key={phase.t} value={i}>{i + 1}. {phase.label}</option>)}
                  </select>
                </label>
              )}
            </div>
            {renderMuscles && (
              <details>
                <summary className="cursor-pointer py-3 text-sm font-semibold">Muscle highlights</summary>
                {renderMuscles()}
              </details>
            )}
          </>
        )}
      </div>
    </div>
  );
}
