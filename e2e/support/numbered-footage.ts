import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** The size of one bar. Nine side by side make the picture. */
const BAR = 20;
export const NUMBERED = { width: BAR * 9, height: 120 };

/**
 * Synthetic footage in which every frame carries its own number: nine bars,
 * white for a one and black for a zero, lowest bit first. Frame 0 is all black.
 */
export async function numberedFootage(path: string, { fps, seconds, codec = ['-c:v', 'libvpx', '-b:v', '1M', '-f', 'webm'] }: { fps: number; seconds: number; codec?: string[] }) {
  await promisify(execFile)(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
    '-i', `color=black:s=${NUMBERED.width}x${NUMBERED.height}:r=${fps}:d=${seconds},format=gray,geq=lum='if(mod(floor(N/pow(2,floor(X/${BAR}))),2),255,0)',format=yuv420p`, ...codec, path]);
}

/** The number a picture shows, from the brightness at a point of it. */
export const numberShown = (brightness: (x: number, y: number) => number) =>
  Array.from({ length: 9 }, (_, bit) => brightness(BAR * (bit + 0.5) / NUMBERED.width, 0.6) > 128 ? 2 ** bit : 0).reduce((sum, value) => sum + value, 0);
