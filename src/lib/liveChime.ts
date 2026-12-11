/**
 * The chime a finished countdown plays on both ends of a live session (#600),
 * synthesized with Web Audio so there is no sound file to ship. Call
 * `primeChime()` inside a tap or key press (Safari only starts audio from a
 * user gesture), then `playChime()` whenever a timer ends; it does nothing
 * until a gesture has unlocked the sound, or where Web Audio is missing.
 */

let context: AudioContext | null = null;

/** Creates or resumes the shared audio context. Call it inside a user gesture. */
export function primeChime(): void {
  const Context = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) return;
  try {
    context ??= new Context();
    if (context.state === 'suspended') void context.resume().catch(() => {});
  } catch {
    // No audio on this device: the timer still shows 0:00.
  }
}

/** Three short clear beeps, about a second in all. */
export function playChime(): void {
  if (!context) return;
  if (context.state === 'running') return beeps(context);
  // A call starting can interrupt an unlocked context (iPhone and iPad Safari), so try to resume it.
  // A context that only resumes much later, at the next tap, stays silent: the timer ended long before.
  const audio = context;
  const asked = Date.now();
  void audio.resume().then(() => { if (Date.now() - asked < 1000) beeps(audio); }).catch(() => {});
}

function beeps(audio: AudioContext): void {
  const start = audio.currentTime + 0.02;
  for (let index = 0; index < 3; index += 1) {
    const at = start + index * 0.33;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.type = 'sine';
    tone.frequency.value = 880;
    volume.gain.setValueAtTime(0.0001, at);
    volume.gain.exponentialRampToValueAtTime(0.35, at + 0.02);
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
    tone.connect(volume).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.25);
  }
}
