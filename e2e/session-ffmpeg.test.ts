import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FfmpegMediaPreparer } from '../tools/coach-os/src/lib/sessionProcessingWorker';
import type { SessionJobRecord } from '../tools/coach-os/src/lib/sessionProcessing';

test('real FFmpeg prepares synthetic audio into a reusable private chunk', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coach-ffmpeg-'));
  try {
    const sourcePath = join(directory, 'synthetic.wav');
    const samples = 16_000;
    const wave = Buffer.alloc(44 + samples * 2);
    wave.write('RIFF', 0);
    wave.writeUInt32LE(wave.length - 8, 4);
    wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(16_000, 24);
    wave.writeUInt32LE(32_000, 28);
    wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write('data', 36);
    wave.writeUInt32LE(samples * 2, 40);
    for (let sample = 0; sample < samples; sample++) {
      wave.writeInt16LE(Math.round(Math.sin(sample * 2 * Math.PI * 440 / 16_000) * 3000), 44 + sample * 2);
    }
    await writeFile(sourcePath, wave);

    const outputDir = join(directory, 'prepared');
    const preparer = new FfmpegMediaPreparer();
    const job = { sourcePath } as SessionJobRecord;
    const chunks = await preparer.prepare(job, outputDir);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].offset, 0);
    assert.ok((await stat(chunks[0].path)).size > 0);
    assert.deepEqual(await preparer.prepare(job, outputDir), chunks);
    assert.deepEqual(JSON.parse(await readFile(join(outputDir, 'complete.json'), 'utf8')), { chunks });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
