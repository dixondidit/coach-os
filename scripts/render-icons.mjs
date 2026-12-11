// Renders every raster icon from the two source marks: public/favicon.svg
// (Client Dashboard) and tools/coach-os/public/favicon.svg (Coach OS).
// Run `npm run icons` after editing either source and commit the outputs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const targetRoot = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : process.cwd();

// `bleed` fills the square behind the rounded tile, so home-screen masks never
// show transparent corners. `scale` shrinks the mark into the maskable safe zone.
const apps = [
  {
    source: 'public/favicon.svg',
    defaultBleed: '#1e3a32',
    outputs: [
      { file: 'public/icons/icon-192.png', size: 192 },
      { file: 'public/icons/icon-512.png', size: 512 },
      { file: 'public/icons/icon-maskable-512.png', size: 512, scale: 0.76 },
      { file: 'public/icons/apple-touch-icon.png', size: 180 },
    ],
  },
  {
    source: 'tools/coach-os/public/favicon.svg',
    defaultBleed: '#f7f4ef',
    outputs: [{ file: 'tools/coach-os/public/apple-touch-icon.png', size: 180 }],
    ico: { file: 'tools/coach-os/public/favicon.ico', sizes: [16, 32, 48] },
  },
];

function backgroundBleed(sourceSvg, fallback) {
  const match = /<rect\b[^>]*\bwidth=["']512["'][^>]*\bfill=["'](#[0-9a-fA-F]{3,8})["']/.exec(sourceSvg);
  return match?.[1] || fallback;
}

const png = (svg, size) => sharp(Buffer.from(svg), { density: 72 * (size / 512) * 4 }).resize(size, size).png().toBuffer();

// Full-bleed square of `bleed` with the source drawn on top, optionally scaled about the centre.
function tile(source, bleed, scale = 1) {
  const inner = source.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  const offset = 256 * (1 - scale);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="${bleed}"/><g transform="translate(${offset} ${offset}) scale(${scale})">${inner}</g></svg>`;
}

// An ICO holding one PNG per size, which every current browser and Windows reads.
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size % 256, entry);
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map(({ data }) => data)]);
}

for (const app of apps) {
  const source = readFileSync(path.join(targetRoot, app.source), 'utf8');
  const bleed = backgroundBleed(source, app.defaultBleed);
  for (const { file, size, scale } of app.outputs) {
    const outPath = path.join(targetRoot, file);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, await png(tile(source, bleed, scale), size));
    console.log(`${file} ${size}px`);
  }
  if (app.ico) {
    const outIco = path.join(targetRoot, app.ico.file);
    mkdirSync(path.dirname(outIco), { recursive: true });
    const images = await Promise.all(app.ico.sizes.map(async (size) => ({ size, data: await png(source, size) })));
    writeFileSync(outIco, ico(images));
    console.log(`${app.ico.file} ${app.ico.sizes.join('/')}px`);
  }
}
