// Captures the screenshots beside the three static mock pages.
// From the repository root, after `npm ci` and `npx playwright install chromium`:
//   node docs/ui-roadmap/navigation/capture.mjs
// The two `today-*.png` files came from the local demo (docs/local-demo.md) and are not redone here.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const shots = path.join(here, 'screenshots');

const options = [
  { key: 'a', file: 'option-a-mode-bar.html',
    phone: [['plan', 'Planning next week'], ['today', 'Session day, before the start'], ['run', 'Mid-session'], ['review', 'After a session']],
    desktop: [['plan', 'Planning next week'], ['run', 'Mid-session'], ['review', 'After a session']] },
  { key: 'b', file: 'option-b-client-home.html',
    phone: [['plan', 'Home, planning next week'], ['build', 'Program, one tap in'], ['run', 'Mid-session'], ['review', 'Home, after a session'], ['closeout', 'Closeout, one tap in']],
    desktop: [['plan', 'Planning next week'], ['run', 'Mid-session'], ['review', 'After a session']] },
  { key: 'c', file: 'option-c-session-strip.html',
    phone: [['plan', 'Planning next week'], ['today', 'Session day, before the start'], ['run', 'Mid-session'], ['review', 'After a session']],
    desktop: [['plan', 'Planning next week'], ['run', 'Mid-session'], ['review', 'After a session']] },
];
const sizes = { phone: { width: 390, height: 844, scale: 2, sheetWidth: 320 }, desktop: { width: 1280, height: 800, scale: 1, sheetWidth: 640 } };

const browser = await chromium.launch();
const scratch = mkdtempSync(path.join(tmpdir(), 'nav-sheets-'));
try {
  for (const option of options) {
    for (const [size, { width, height, scale, sheetWidth }] of Object.entries(sizes)) {
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
      const figures = [];
      for (const [moment, caption] of option[size]) {
        const page = await context.newPage();
        await page.goto(`${pathToFileURL(path.join(here, option.file))}#${moment}`);
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (sideways > 0) throw new Error(`${option.file}#${moment} scrolls sideways by ${sideways}px at ${width}px`);
        const file = path.join(shots, `option-${option.key}-${size}-${moment}.png`);
        await page.screenshot({ path: file });
        await page.close();
        figures.push(`<figure><figcaption>${caption}</figcaption><img src="${pathToFileURL(file)}" width="${sheetWidth}"></figure>`);
      }
      await context.close();

      // One sheet per option and size, for a quick side-by-side look.
      const sheet = path.join(scratch, `${option.key}-${size}.html`);
      writeFileSync(sheet, `<!doctype html><meta charset="utf-8"><style>
        body { margin: 0; display: inline-flex; gap: 20px; padding: 20px; background: #0f1624; font: 600 15px -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #f0f5fc; }
        figure { margin: 0; display: grid; gap: 10px; } img { display: block; border: 1px solid #3b4e66; border-radius: 10px; }
      </style>${figures.join('')}`);
      const sheetContext = await browser.newContext({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 1.5 });
      const page = await sheetContext.newPage();
      await page.goto(String(pathToFileURL(sheet)));
      await page.locator('body').screenshot({ path: path.join(shots, `option-${option.key}-${size}.png`) });
      await sheetContext.close();
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  await browser.close();
}
