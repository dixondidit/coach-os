import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const DOT = { width: 320, height: 240, fps: 30, frames: 30, radius: 8 };

/**
 * Where the dot's middle is in a frame: up and to the right like a bar that
 * drifts, slower at first, over a dark picture.
 */
export const dotAt = (frame: number) => ({ x: 80 + 4 * frame, y: 200 - 0.18 * frame * frame });

/** Synthetic footage of a white dot on that known path: a second of it, or less at a higher frame rate. */
export async function movingDotFootage(path: string, fps: number = DOT.fps) {
  const { width, height, frames, radius } = DOT;
  await promisify(execFile)(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `color=black:s=${width}x${height}:r=${fps}:d=${frames / fps},format=gray,geq=lum='if(lte(hypot(X+0.5-(80+4*N),Y+0.5-(200-0.18*N*N)),${radius}),255,20)',format=yuv420p`,
    '-c:v', 'libvpx', '-b:v', '2M', '-g', '10', '-f', 'webm', path]);
}
