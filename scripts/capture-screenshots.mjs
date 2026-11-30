#!/usr/bin/env node
// Captures the README screenshots from a running preview server.
//
//   npm run build
//   npm run preview -- --port 4173
//   npm run screenshots
//
// It drives a headless Chrome through the DevTools protocol so the page can be
// laid out at exactly 1440x900 and scrolled to the bookmarks section before the
// capture. Plain `chrome --screenshot` cannot do that reliably.
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const base = process.env.LANDER_BASE_URL ?? 'http://localhost:4173/lander/';
const chromePath =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const outDir = new URL('../docs/', import.meta.url);
const debugPort = 9333;
const width = 1440;
const height = 900;

const profile = await mkdtemp(join(tmpdir(), 'lander-shots-'));
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    base,
  ],
  { stdio: 'ignore' },
);

let socket;
try {
  const page = await findPage();
  socket = await connect(page.webSocketDebuggerUrl);
  await socket.send('Page.enable');
  await socket.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // Skip the cascade and smooth scrolling so the capture is deterministic.
  await socket.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });

  await socket.evaluate('document.fonts.ready');
  await sleep(800);
  await socket.evaluate('window.scrollTo(0, 0)');
  await sleep(200);
  await socket.capture(join(outDir.pathname, 'screenshot.png'));

  await socket.evaluate(
    "document.querySelector('.home-bookmarks').scrollIntoView({ behavior: 'instant', block: 'start' })",
  );
  await sleep(400);
  await socket.capture(join(outDir.pathname, 'bookmarks.png'));

  console.log(`Screenshots written to ${outDir.pathname}`);
} finally {
  socket?.close();
  chrome.kill();
}

/** Polls the DevTools endpoint until the app page is available. */
async function findPage() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const pages = await response.json();
      const match = pages.find((item) => item.type === 'page' && item.url.startsWith(base));
      if (match) return match;
    } catch {
      // Chrome has not started listening yet.
    }
    await sleep(100);
  }
  throw new Error(`Chrome did not expose ${base} on port ${debugPort}`);
}

/** Minimal promise-based CDP client. */
async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    const entry = message.id ? pending.get(message.id) : undefined;
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });

  function send(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? 'Evaluation failed');
    }
    return result.result?.value;
  }

  async function capture(path) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path, Buffer.from(shot.data, 'base64'));
  }

  return { send, evaluate, capture, close: () => ws.close() };
}
