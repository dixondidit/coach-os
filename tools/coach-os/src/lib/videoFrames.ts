import { execFile, spawn } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_FRAME_SECONDS } from '../../../../src/lib/frameMarkup';

/**
 * Frames of an archived client video, for an agent to look at and suggest
 * (issue #84). FFmpeg does the reading. A time always means the frame on
 * screen then, and is given back as the middle of that frame, so a browser
 * seeking to it shows the same one whatever its clock rounds to.
 */
const ffmpeg = () => process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = () => process.env.FFPROBE_PATH || 'ffprobe';

export type VideoFrames = {
  /** When each frame appears, in seconds, in order. */
  starts: number[];
  /** When the last frame ends. */
  end: number;
  /** One frame's length, for stepping: the average, which a rounded timestamp does not skew. Mark up's own default when the rate varies. */
  frameSeconds: number;
  /** What to add for FFmpeg's own clock, which a browser starts at zero when the file begins before it. */
  offset: number;
};
export type VideoFrame = { index: number; seconds: number };

export class FfmpegMissingError extends Error {}
function missing(error: unknown): never {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new FfmpegMissingError('This needs FFmpeg. Install it, or set FFMPEG_PATH and FFPROBE_PATH.');
  throw error;
}

export async function readVideoFrames(path: string): Promise<VideoFrames> {
  const { stdout } = await promisify(execFile)(ffprobe(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time,flags:format=start_time', '-of', 'json', path], { maxBuffer: 256 * 1024 * 1024 }).catch(missing);
  const { packets = [], format } = JSON.parse(stdout) as { packets?: { pts_time?: string; duration_time?: string; flags?: string }[]; format?: { start_time?: string } };
  const offset = Math.min(0, Number(format?.start_time) || 0);
  // A packet flagged D is decoded and never shown.
  const shown = packets.filter(({ pts_time, flags }) => pts_time !== undefined && !flags?.includes('D')).map(packet => ({ at: Number(packet.pts_time) - offset, lasts: Number(packet.duration_time) || 0 })).sort((a, b) => a.at - b.at);
  if (!shown.length) throw new Error('This file has no video frames');
  const starts = shown.map(({ at }) => at);
  const last = shown.at(-1)!;
  const frameSeconds = steadyFrame(starts) || DEFAULT_FRAME_SECONDS;
  return { starts, end: last.at + (last.lasts || frameSeconds), frameSeconds, offset };
}

/** The length nearly every frame has, or null when there is none. A dropped frame here and there does not count. */
export function steadyFrame(starts: readonly number[]): number | null {
  const gaps = starts.slice(1).map((start, index) => start - starts[index]);
  const middle = gaps.toSorted((a, b) => a - b)[Math.floor(gaps.length / 2)];
  // A container may round its times to the millisecond.
  const usual = gaps.filter(gap => Math.abs(gap - middle) < 0.002);
  return gaps.length && usual.length >= gaps.length * 0.9 ? usual.reduce((sum, gap) => sum + gap, 0) / usual.length : null;
}

/** The frame on screen at a time. Refused outside the video. */
export function frameOnScreen({ starts, end }: VideoFrames, seconds: number): VideoFrame {
  if (!(seconds >= 0 && seconds < end)) throw new Error(`The video is ${end.toFixed(2)} seconds long; ${seconds} is outside it`);
  const index = Math.max(0, starts.findLastIndex(start => start <= seconds + 1e-6));
  return { index, seconds: Math.round((starts[index] + (starts[index + 1] ?? end)) / 2 * 1000) / 1000 };
}

/** `count` frames evenly spaced in time from `start` to `end`, both included; fewer when the stretch has fewer. */
export function evenlySpaced(frames: VideoFrames, start: number, end: number, count: number): VideoFrame[] {
  if (end < start) throw new Error('The end must come after the start');
  // An end read from a copy of slightly different length still means the last frame.
  const last = end >= frames.end ? Math.max(start, frames.starts.at(-1)!) : end;
  const picked = Array.from({ length: count }, (_, position) => frameOnScreen(frames, count === 1 ? start : start + position * (last - start) / (count - 1)));
  return picked.filter(({ index }, position) => index !== picked[position - 1]?.index);
}

async function run(args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg(), ['-hide_banner', '-loglevel', 'error', ...(input ? [] : ['-nostdin']), ...args]);
    const out: Buffer[] = [];
    let problem = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { problem = (problem + String(chunk)).slice(-2000); });
    child.on('error', reject);
    child.on('close', code => { if (code === 0) resolve(Buffer.concat(out)); else reject(new Error(`FFmpeg could not read this video: ${problem.trim() || `exit ${code}`}`)); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  }).catch(missing) as Promise<Buffer>;
}

/** Everything before the output for one frame: a seek to just before it, then the first frame from there. */
function frameInput(path: string, { starts, offset }: VideoFrames, { index }: VideoFrame) {
  const seek = index ? ['-seek_timestamp', '1', '-ss', String((starts[index - 1] + starts[index]) / 2 + offset)] : [];
  return [...seek, '-i', path, '-map', '0:v:0', '-frames:v', '1'];
}

/** Written beside its final name first, and private like the archive before any footage is in it. */
async function writeImage(path: string, write: (partial: string) => Promise<unknown>) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const partial = `${path}.${process.pid}.part`;
  try {
    await writeFile(partial, '', { mode: 0o600 });
    await write(partial);
    await rename(partial, path);
  } finally { await rm(partial, { force: true }); }
}
const JPEG = ['-c:v', 'mjpeg', '-q:v', '2', '-pix_fmt', 'yuvj420p', '-f', 'image2', '-update', '1', '-y'];

/** One frame at the video's own size, as a JPEG. */
export const saveFrame = (path: string, frames: VideoFrames, frame: VideoFrame, to: string) =>
  writeImage(to, partial => run([...frameInput(path, frames, frame), ...JPEG, partial]));

/** One frame at the video's own size, as a PNG: stored without loss, as Mark up stores the ones it grabs. */
export async function grabFrame(path: string, frames: VideoFrames, frame: VideoFrame) {
  const png = await run([...frameInput(path, frames, frame), '-c:v', 'png', '-pix_fmt', 'rgb24', '-f', 'image2pipe', '-']);
  // The header names the size, which FFmpeg has already turned upright.
  return { png, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Five rows of three for each character of a time. Drawn here because FFmpeg often comes without a font. */
const DIGITS: Record<string, string> = {
  0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001',
  5: '111100111001111', 6: '111100111101111', 7: '111001001001001', 8: '111101111101111', 9: '111101111001111', '.': '000000000000010',
};
const DOT = 3;
const TILE = 320;

/** `text` in white on black, at the tile's top left corner. */
function drawTime(picture: Buffer, stride: number, left: number, top: number, text: string) {
  const fill = (x: number, y: number, width: number, height: number, value: number) => {
    for (let row = y; row < y + height; row++) picture.fill(value, row * stride + x * 3, row * stride + (x + width) * 3);
  };
  fill(left, top, (text.length * 4 + 1) * DOT, 7 * DOT, 0);
  [...text].forEach((character, position) => [...DIGITS[character]].forEach((on, dot) => {
    if (on === '1') fill(left + (position * 4 + 1 + dot % 3) * DOT, top + (1 + Math.floor(dot / 3)) * DOT, DOT, DOT, 255);
  }));
}

/** The frames in one JPEG, left to right and down, each with its time in seconds. */
export async function saveContactSheet(path: string, frames: VideoFrames, picked: readonly VideoFrame[], to: string) {
  // The first tile, as a PPM, says what size a turned or stretched picture really is.
  const size = `scale='trunc(iw*sar*min(1,${TILE}/max(iw*sar,ih)))':'trunc(ih*min(1,${TILE}/max(iw*sar,ih)))',setsar=1`;
  const tiles: { width: number; height: number; pixels: Buffer }[] = [];
  for (const frame of picked) {
    const ppm = await run([...frameInput(path, frames, frame), '-vf', size, '-c:v', 'ppm', '-f', 'image2pipe', '-']);
    const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString('latin1', 0, 64));
    if (!header) throw new Error(`The frame at ${frame.seconds} seconds could not be read`);
    tiles.push({ width: Number(header[1]), height: Number(header[2]), pixels: ppm.subarray(header[0].length) });
  }
  // A time needs its own width, however narrow the video.
  const label = (Math.max(...picked.map(({ seconds }) => seconds.toFixed(3).length)) * 4 + 1) * DOT;
  const cell = { width: Math.max(label, ...tiles.map(tile => tile.width)), height: Math.max(7 * DOT, ...tiles.map(tile => tile.height)) };
  const columns = Math.min(tiles.length, Math.max(1, Math.round(Math.sqrt(tiles.length * cell.height / cell.width))));
  const rows = Math.ceil(tiles.length / columns);
  const gap = 4;
  const width = columns * (cell.width + gap) - gap, height = rows * (cell.height + gap) - gap;
  const sheet = Buffer.alloc(width * height * 3, 40);
  tiles.forEach((tile, position) => {
    const left = position % columns * (cell.width + gap), top = Math.floor(position / columns) * (cell.height + gap);
    for (let row = 0; row < tile.height; row++) tile.pixels.copy(sheet, ((top + row) * width + left) * 3, row * tile.width * 3, (row + 1) * tile.width * 3);
    drawTime(sheet, width * 3, left, top, picked[position].seconds.toFixed(3));
  });
  await writeImage(to, partial => run(['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', '-', ...JPEG, partial], sheet));
}
