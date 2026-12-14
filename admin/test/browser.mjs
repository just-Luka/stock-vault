// Helpers for driving the admin page in a real browser, without dependencies:
// a static file server for the repository and a small Chrome DevTools client.

import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, createReadStream, statSync, writeFileSync } from 'node:fs';

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' };

/**
 * Serves the named top-level folders of `root` on 127.0.0.1 only, read-only,
 * and never anything outside them.
 */
export function serve(root, folders = ['admin', 'broadcast']) {
  const base = path.resolve(root);
  const server = http.createServer((request, response) => {
    let file;
    try {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      file = path.resolve(base, '.' + pathname);
    } catch {
      file = null;
    }
    const inside =
      file &&
      folders.some((folder) => {
        const allowed = path.join(base, folder);
        return file === allowed || file.startsWith(allowed + path.sep);
      });
    if (!inside || request.method !== 'GET') {
      response.writeHead(403).end();
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    createReadStream(file).pipe(response);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: 'http://127.0.0.1:' + server.address().port, close: () => {
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

export function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ];
  return candidates.find((file) => file && existsSync(file)) || null;
}

/** Starts headless Chrome with a throwaway profile and returns a page to drive. */
export async function launch(chromePath, { width = 1180, height = 1500 } = {}) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'stock-vault-admin-'));
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--window-size=' + width + ',' + height,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not start')), 20000);
    child.stderr.on('data', (chunk) => {
      seen += chunk;
      const match = seen.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.on('exit', () => reject(new Error('Chrome exited early')));
  });

  const port = new URL(wsUrl).port;
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const target = targets.find((t) => t.type === 'page');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const waiting = new Map();
  const consoleErrors = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value ?? a.description).join(' '));
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');

  const page = {
    consoleErrors,
    send,
    /** Runs `source` before any script of every page that is opened from now on. */
    preload: (source) => send('Page.addScriptToEvaluateOnNewDocument', { source }),
    async goto(url) {
      await send('Page.navigate', { url });
      await page.waitFor('document.readyState === "complete"');
    },
    /** Evaluates an expression in the page and returns its JSON value. */
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      }
      return result.result.value;
    },
    async waitFor(expression, { timeout = 15000, describe } = {}) {
      const deadline = Date.now() + timeout;
      for (;;) {
        if (await page.evaluate('!!(' + expression + ')')) return;
        if (Date.now() > deadline) throw new Error('Timed out waiting for: ' + (describe || expression));
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    },
    /** Text of the whole page, or of one element. */
    text: (selector) =>
      page.evaluate(selector ? `document.querySelector(${JSON.stringify(selector)}).innerText` : 'document.body.innerText'),
    /** Clicks the first visible button with exactly this label, optionally inside `within`. */
    click: (label, within) =>
      page.evaluate(`(() => {
        const root = ${within ? `document.querySelector(${JSON.stringify(within)})` : 'document'};
        const hit = [...root.querySelectorAll('button')].find(
          (b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.hidden && !b.disabled && b.getClientRects().length);
        if (!hit) throw new Error('No button "' + ${JSON.stringify(label)} + '"');
        hit.click();
      })()`),
    /** Types into an input the way a person would, so the page's own listeners run. */
    fill: (selector, value) =>
      page.evaluate(`(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        if (!input) throw new Error('No input ' + ${JSON.stringify(selector)});
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`),
    async screenshot(file) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    setDark: (dark) =>
      send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }),
    setViewport: (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 }),
    async close() {
      try {
        socket.close();
      } catch {}
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
      // Chrome's helper processes can still be writing to the profile for a moment.
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {}
    },
  };
  return page;
}
