import { MARKUP_COLOURS } from '../../../../src/lib/frameMarkup';
import type { LiveTool } from '../../../../src/lib/realtimeProtocol';

/** The marks the coach can draw over the client's video (#582); text stays in frame markup, where there is time to type. */
const LIVE_TOOLS: { tool: LiveTool; label: string }[] = [
  { tool: 'arrow', label: 'Arrow' },
  { tool: 'line', label: 'Line' },
  { tool: 'ellipse', label: 'Circle' },
  { tool: 'pen', label: 'Freehand' },
];

export default function LiveDrawingTools({ tool, setTool, colour, setColour, disabled, canUndo, canClear, onUndo, onClear }: {
  tool: LiveTool;
  setTool: (tool: LiveTool) => void;
  colour: string;
  setColour: (colour: string) => void;
  disabled?: boolean;
  canUndo: boolean;
  canClear: boolean;
  onUndo: () => void;
  onClear: () => void;
}) {
  return (
    <>
      <span role="group" aria-label="Drawing tool">
        {LIVE_TOOLS.map((item) => (
          <button key={item.tool} type="button" className="ledger-button" data-small aria-pressed={tool === item.tool} disabled={disabled} onClick={() => setTool(item.tool)}>{item.label}</button>
        ))}
      </span>
      <span role="group" aria-label="Colour">
        {MARKUP_COLOURS.map((item) => (
          <button key={item.value} type="button" className="ledger-button live-colour" data-small aria-pressed={colour === item.value} disabled={disabled} aria-label={item.name} title={item.name} onClick={() => setColour(item.value)}>
            <span style={{ background: item.value }} />
          </button>
        ))}
      </span>
      <button type="button" className="ledger-button" data-small disabled={!canUndo} onClick={onUndo}>Undo</button>
      <button type="button" className="ledger-button" data-small disabled={!canClear} onClick={onClear}>Clear</button>
    </>
  );
}
