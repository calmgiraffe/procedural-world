/**
 * Shared Playwright helpers: start Vite (dev or preview) programmatically and
 * launch Chrome with GPU-friendly flags.
 */
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, preview } from 'vite';
import type { WorldDebugApi } from '../src/core/debugTypes.ts';

import { ROOT } from './paths.ts';

export { ROOT };

/**
 * Extra URL parameters for a script's page. The scripts' presets and checks
 * were written for the infinite world (alpine peaks, marsh, 24 km searches),
 * so they run with `island=0` unless the extra parameters choose an island.
 */
export function worldQuery(extra: string | null): string {
  const parts = extra ? [extra] : [];
  if (!/(^|&)island=/.test(extra ?? '')) parts.unshift('island=0');
  return parts.map((p) => `&${p}`).join('');
}

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

export async function startServer(kind: 'dev' | 'preview'): Promise<RunningServer> {
  if (kind === 'dev') {
    const server = await createServer({
      root: ROOT,
      logLevel: 'error',
      server: { port: 5190, strictPort: false },
    });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('Vite dev server did not report a local URL');
    return { url, close: () => server.close() };
  }
  const server = await preview({
    root: ROOT,
    logLevel: 'error',
    preview: { port: 5290, strictPort: false },
  });
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error('Vite preview server did not report a local URL');
  return { url, close: () => server.close() };
}

/**
 * Uses the locally installed Google Chrome by default (no browser download).
 * Set PW_CHANNEL=bundled to use Playwright's own Chromium instead.
 */
export async function launchBrowser(headless: boolean, unthrottled = false): Promise<Browser> {
  const channel = process.env['PW_CHANNEL'] ?? 'chrome';
  const args = [
    '--ignore-gpu-blocklist',
    '--enable-gpu',
    '--use-angle=metal',
    '--enable-unsafe-swiftshader',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  // Frames as fast as the GPU allows, to measure the real cost per frame
  // (with vsync every frame reads 16.7 ms on a 60 Hz display).
  if (unthrottled) args.push('--disable-frame-rate-limit', '--disable-gpu-vsync');
  return chromium.launch({ channel: channel === 'bundled' ? undefined : channel, headless, args });
}

export interface PageLog {
  errors: string[];
  warnings: string[];
}

/** Collects console errors/warnings and uncaught exceptions from the page. */
export function watchConsole(page: Page): PageLog {
  const log: PageLog = { errors: [], warnings: [] };
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') log.errors.push(text);
    else if (msg.type() === 'warning') log.warnings.push(text);
  });
  page.on('pageerror', (err) => log.errors.push(`pageerror: ${err.message}`));
  return log;
}

export async function waitReady(page: Page, timeoutMs = 60_000): Promise<void> {
  await page.waitForFunction(() => window.__world?.ready() === true, undefined, { timeout: timeoutMs });
}

export async function waitSettled(page: Page, timeoutMs = 240_000): Promise<void> {
  await page.waitForFunction(() => window.__world?.settled() === true, undefined, {
    timeout: timeoutMs,
    polling: 250,
  });
}

/** Resolves after `n` animation frames have been presented. */
export async function waitFrames(page: Page, n: number): Promise<void> {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let left = count;
        const tick = (): void => {
          left--;
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    n,
  );
}

/** Runs `fn` against the page's debug API. */
export async function withWorld<A, R>(page: Page, fn: (api: WorldDebugApi, arg: A) => R, arg: A): Promise<R> {
  const source = fn.toString();
  return page.evaluate(
    ({ src, a }) => {
      const api = window.__world;
      if (!api) throw new Error('window.__world is not installed (missing ?debug=1?)');
      const f = new Function(`return (${src});`)() as (api: WorldDebugApi, arg: unknown) => unknown;
      return f(api, a);
    },
    { src: source, a: arg },
  ) as Promise<R>;
}
