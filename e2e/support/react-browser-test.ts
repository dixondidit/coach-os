import { expect, test as base } from '@playwright/test';

// Install before navigation so SSR hydration failures cannot disappear behind
// an otherwise functional client-side re-render.
export const test = base.extend<{ reactBrowserErrors: void }>({
  reactBrowserErrors: [async ({ page }, use) => {
    const failures: string[] = [];
    page.on('pageerror', error => failures.push(`pageerror: ${error.message}`));
    page.on('console', message => {
      if (['error', 'warning'].includes(message.type()) &&
          /hydrat|invalid hook|hooks can only|react error|react-dom/i.test(message.text())) {
        failures.push(`console: ${message.text()}`);
      }
    });
    await use();
    expect(failures, 'React hydration or browser runtime errors').toEqual([]);
  }, { auto: true }],
});

export { expect };
