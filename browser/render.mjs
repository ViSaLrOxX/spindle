import { createInterface } from 'node:readline';
import * as nodeModule from 'node:module';
import { chromium } from 'playwright-core';
import { createSpare } from './spare.mjs';

let launch;
let browser;
let shutdown;
const parkBlankPage = process.argv.includes('--park-blank-page');
const boot = { node_before_helper: performance.now() };

async function launchBrowser(timeout) {
  if (process.env.NODE_COMPILE_CACHE && !nodeModule.getCompileCacheDir?.()) throw new Error('Node module cache could not be enabled; check Node version and directory permissions');
  if (process.platform === 'linux' && process.getuid?.() === 0) throw new Error('run the Chromium renderer as an unprivileged user');
  const defaultChrome = process.platform === 'linux' ? '/usr/bin/google-chrome' : undefined;
  const launchStart = performance.now();
  const candidate = await chromium.launch({
    executablePath: process.env.CHROME_BIN || defaultChrome,
    channel: process.env.CHROME_BIN || defaultChrome ? undefined : 'chrome',
    headless: true,
    chromiumSandbox: true,
    timeout,
    proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
    args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-component-update', '--disable-background-networking'],
  });
  boot.chromium_launch = performance.now() - launchStart;
  const probeStart = performance.now();
  try {
    if (process.platform === 'linux') {
      const check = await candidate.newContext();
      try {
        const page = await check.newPage();
        await page.goto('chrome://sandbox/', { timeout, waitUntil: 'domcontentloaded' });
        const state = await page.locator('body').innerText({ timeout });
        if (!/Seccomp-BPF sandbox\s+Yes/i.test(state) || !/adequately sandboxed/i.test(state)) {
          throw new Error('Chromium did not report an active Linux sandbox');
        }
      } finally { await check.close().catch(() => {}); }
    }
    boot.sandbox_probe = performance.now() - probeStart;
    return candidate;
  } catch (error) {
    await candidate.close().catch(() => {});
    throw error;
  }
}

async function getBrowser(timeout) {
  if (shutdown) throw new Error('renderer is shutting down');
  if (browser?.isConnected()) return browser;
  const activeLaunch = launch ??= launchBrowser(timeout);
  try {
    browser = await activeLaunch;
    return browser;
  } finally {
    if (launch === activeLaunch) launch = undefined;
  }
}

function newContext(engine, width, height) {
  return engine.newContext({
    acceptDownloads: false,
    serviceWorkers: 'block',
    viewport: { width, height },
  });
}

async function newBlank(engine, width, height) {
  const context = await newContext(engine, width, height);
  try {
    const page = await context.newPage();
    const blank = { context, page, crashed: false };
    page.once('crash', () => { blank.crashed = true; });
    return blank;
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

const spare = parkBlankPage ? createSpare({ open: newBlank }) : undefined;

async function capture(options, startup) {
  let context;
  let engine;
  let page;
  const begin = performance.now();
  const phase = {};
  let initialServed = false;
  let laterNavigationBlocked = false;
  let served = 0;
  let blocked = 0;
  const active = new AbortController();
  const deadline = Date.now() + options.timeout_ms;
  const remaining = () => Math.max(1, deadline - Date.now());
  const canonical = new URL(options.url);
  const sourceOrigin = canonical.origin;
  const resourceOrigins = new Set([sourceOrigin, ...(options.resource_origins || []).map(value => new URL(value).origin)]);
  const timer = setTimeout(() => {
    active.abort();
    if (context) void context.close().catch(() => {});
  }, options.timeout_ms);
  try {
    if (startup) {
      const failure = await startup;
      if (failure) throw failure;
    }
    if (active.signal.aborted) throw Object.assign(new Error('capture timed out'), { name: 'TimeoutError' });
    engine = await getBrowser(remaining());
    const ready = performance.now();
    phase.startup_after_job_received = ready - begin;
    if (spare) {
      const blank = await spare.take(engine, options.viewport_width, options.viewport_height);
      context = blank.context;
      page = blank.page;
    } else {
      context = await newContext(engine, options.viewport_width, options.viewport_height);
    }
    if (active.signal.aborted) throw Object.assign(new Error('capture timed out'), { name: 'TimeoutError' });
    await context.routeWebSocket('**/*', ws => { blocked++; ws.close(); });
    await context.route('**/*', async route => {
      const request = route.request();
      try {
        const u = new URL(request.url());
        const permitted = request.isNavigationRequest() ? u.origin === sourceOrigin : resourceOrigins.has(u.origin);
        if (request.method() !== 'GET' || !permitted || !['http:', 'https:'].includes(u.protocol)) {
          blocked++;
          await route.abort('blockedbyclient');
          return;
        }
        const mainFrame = request.isNavigationRequest() && page && request.frame() === page.mainFrame();
        const primary = Boolean(mainFrame && !initialServed && u.href === canonical.href);
        if (mainFrame && !primary) {
          laterNavigationBlocked = true;
          blocked++;
          await route.abort('blockedbyclient');
          return;
        }
        if (primary) initialServed = true;
        const reply = await fetch(options.bridge, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ url: u.href, navigation: request.isNavigationRequest(), initial: Boolean(primary) }),
          signal: active.signal,
          redirect: 'error',
        });
        if (!reply.ok) {
          blocked++;
          await route.abort('blockedbyclient');
          return;
        }
        const resource = await reply.json();
        const requestOrigin = (await request.headerValue('origin'))?.trim();
        const corsNeeded = (requestOrigin && u.origin !== requestOrigin) || (u.origin !== sourceOrigin && ['fetch', 'xhr', 'font'].includes(request.resourceType()));
        if (corsNeeded && !['*', requestOrigin || sourceOrigin].includes(resource.headers['access-control-allow-origin'])) {
          blocked++;
          await route.abort('blockedbyclient');
          return;
        }
        await route.fulfill({ status: resource.status, headers: resource.headers, body: Buffer.from(resource.body, 'base64') });
        served++;
      } catch {
        blocked++;
        await route.abort('failed').catch(() => {});
      }
    });
    page ??= await context.newPage();
    page.on('popup', popup => void popup.close().catch(() => {}));
    page.on('dialog', dialog => void dialog.dismiss().catch(() => {}));
    const navigationStart = performance.now();
    phase.capture_setup = navigationStart - ready;
    const response = await page.goto(options.url, { waitUntil: options.wait, timeout: remaining() });
    if (!response?.ok()) throw new Error('navigation did not return success');
    if (options.ready_at) await page.locator(`css=${options.ready_at}`).first().waitFor({ state: options.ready_state || 'visible', timeout: remaining() });
    if (new URL(page.url()).origin !== sourceOrigin) throw new Error('document left the allowed origin');
    const serializing = performance.now();
    phase.navigation_and_ready = serializing - navigationStart;
    const actualURL = page.url();
    const html = await page.content();
    phase.document_serialization = performance.now() - serializing;
    const observedAt = new Date().toISOString();
    if (Buffer.byteLength(html) > options.max_dom_bytes) throw new Error('rendered HTML exceeds limit');
    let screenshotAt, pdfAt, domChanged;
    if (options.screenshot) {
      await page.screenshot({ path: options.screenshot, timeout: remaining(), animations: 'disabled' });
      screenshotAt = new Date().toISOString();
    }
    if (options.pdf) {
      await page.pdf({ path: options.pdf, printBackground: true, format: 'A4', timeout: remaining() });
      pdfAt = new Date().toISOString();
    }
    if (laterNavigationBlocked) throw new Error('document navigated during capture');
    const urlChanged = page.url() !== actualURL;
    if (screenshotAt || pdfAt) domChanged = await page.content() !== html;
    return { url: actualURL, html, status: response.status(), engine: `Chromium ${engine.version()}`, requests_served: served, requests_blocked: blocked, observed_at: observedAt, screenshot_at: screenshotAt, pdf_at: pdfAt, dom_changed_during_export: domChanged, url_changed_during_capture: urlChanged, timings_ms: options.timings ? { ...boot, ...phase } : undefined };
  } finally {
    active.abort();
    try { if (context) await context.close(); } catch {}
    clearTimeout(timer);
    if (spare && engine && !shutdown) spare.park(engine, options.viewport_width, options.viewport_height);
  }
}

function close() {
  return shutdown ??= (async () => {
    const dispose = spare?.clear();
    const activeBrowser = launch ? await launch.catch(() => undefined) : browser;
    if (activeBrowser) await activeBrowser.close().catch(() => {});
    await dispose;
  })();
}

function brief(error) {
  return `${error.name}: ${error.message}`.split('\n')[0];
}

process.on('SIGTERM', () => { void close().finally(() => process.exit(124)); });

const warmupAt = process.argv.indexOf('--warmup');
let startup = warmupAt < 0 ? undefined : getBrowser(Number(process.argv[warmupAt + 1])).then(() => null, error => error);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  for await (const line of input) {
    let reply;
    try { reply = { result: await capture(JSON.parse(line), startup) }; }
    catch (error) { reply = { error: brief(error), timed_out: error.name === 'TimeoutError' }; }
    startup = undefined;
    if (!process.stdout.write(`${JSON.stringify(reply)}\n`)) {
      await new Promise(resolve => process.stdout.once('drain', resolve));
    }
  }
} finally { await close(); }
