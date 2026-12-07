/**
 * Frink web bridge — Nimbalyst pattern (itsablabla/nimbalyst-web WEB_MODE.md).
 * Electron main stays real; the renderer runs in a browser. IPC is HTTP POST + SSE.
 * Enabled only when FRINK_WEB=1. Desktop mode is unchanged otherwise.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

const ENABLED = process.env.FRINK_WEB === '1';
const PORT = Number(process.env.FRINK_WEB_PORT || process.env.PORT || 3000);
const HOST = process.env.FRINK_WEB_HOST || '0.0.0.0';
const AUTH_TOKEN = process.env.FRINK_WEB_TOKEN || '';
const WEB_DIST = process.env.FRINK_WEB_DIST
  ? path.resolve(process.env.FRINK_WEB_DIST)
  : path.resolve(__dirname, '../../web-dist');

type BridgeEvent = { seq: number; channel: string; args: unknown[] };
const RING_MAX = 5000;
const ring: BridgeEvent[] = [];
let seq = 0;
const sseClients = new Set<http.ServerResponse>();
const pollWaiters = new Set<() => void>();
const invokeHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
let electronMod: typeof import('electron') | null = null;

function replacer(this: unknown, key: string, value: unknown): unknown {
  const holder = this as Record<string, unknown> | undefined;
  if (holder && holder[key] instanceof Date) {
    return { __frink$: 'date', iso: (holder[key] as Date).toISOString() };
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return { __frink$: 'u8', b64: Buffer.from(value).toString('base64') };
  }
  if (value instanceof Map) return { __frink$: 'map', entries: Array.from(value.entries()) };
  if (value instanceof Set) return { __frink$: 'set', values: Array.from(value.values()) };
  return value;
}

function reviver(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && (value as { __frink$?: string }).__frink$) {
    const v = value as { __frink$: string; b64?: string; entries?: [unknown, unknown][]; values?: unknown[]; iso?: string };
    switch (v.__frink$) {
      case 'u8':
        return Buffer.from(v.b64 ?? '', 'base64');
      case 'map':
        return new Map(v.entries);
      case 'set':
        return new Set(v.values);
      case 'date':
        return new Date(v.iso ?? '');
    }
  }
  return value;
}

function safeStringify(obj: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(obj, function (key, value) {
    if (this && (this as Record<string, unknown>)[key] instanceof Date) {
      return { __frink$: 'date', iso: ((this as Record<string, unknown>)[key] as Date).toISOString() };
    }
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    if (typeof value === 'function') return undefined;
    return replacer.call(this, key, value);
  });
}

function broadcast(channel: string, args: unknown[]): void {
  seq += 1;
  const evt: BridgeEvent = { seq, channel, args };
  ring.push(evt);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  let payload: string;
  try {
    payload = safeStringify({ seq: evt.seq, channel, args });
  } catch {
    return;
  }
  for (const res of sseClients) {
    try {
      if (res.writableLength > 8 * 1024 * 1024) {
        sseClients.delete(res);
        try {
          res.destroy();
        } catch {
          /* gone */
        }
        continue;
      }
      res.write(`id: ${evt.seq}\ndata: ${payload}\n\n`);
    } catch {
      /* gone */
    }
  }
  for (const wake of pollWaiters) wake();
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = safeStringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function isAuthorized(req: http.IncomingMessage, url: URL): boolean {
  if (!AUTH_TOKEN) return true;
  const header = req.headers['x-frink-token'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const fromQuery = url.searchParams.get('token');
  return fromHeader === AUTH_TOKEN || fromQuery === AUTH_TOKEN;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function getPrimaryWebContents(): Electron.WebContents | null {
  try {
    const { BrowserWindow } = electronMod as typeof import('electron');
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    return win?.webContents ?? null;
  } catch {
    return null;
  }
}

function makeSyntheticEvent(): Record<string, unknown> {
  const wc = getPrimaryWebContents();
  const sender =
    wc ??
    ({
      send: (channel: string, ...args: unknown[]) => broadcast(channel, args),
      isDestroyed: () => false,
      id: -1,
      getURL: () => 'frink-web://client',
    } as unknown as Electron.WebContents);
  return {
    sender,
    senderFrame: wc?.mainFrame ?? null,
    frameId: 0,
    processId: 0,
    defaultPrevented: false,
    preventDefault: () => undefined,
    reply: (channel: string, ...args: unknown[]) => {
      try {
        sender.send(channel, ...args);
      } catch {
        broadcast(channel, args);
      }
    },
    returnValue: undefined,
  };
}

function installPatches(): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electron = require('electron') as typeof import('electron');
  electronMod = electron;
  const { ipcMain } = electron;
  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
    invokeHandlers.set(channel, handler);
    return originalHandle(channel, handler as never);
  }) as typeof ipcMain.handle;
  const originalRemove = ipcMain.removeHandler.bind(ipcMain);
  ipcMain.removeHandler = ((channel: string) => {
    invokeHandlers.delete(channel);
    return originalRemove(channel);
  }) as typeof ipcMain.removeHandler;

  const patchSend = (proto: { send: (...args: unknown[]) => unknown }) => {
    if (typeof proto.send !== 'function' || (proto.send as { __frinkPatched?: boolean }).__frinkPatched) return;
    const originalSend = proto.send;
    const patched = function (this: unknown, channel: string, ...args: unknown[]) {
      try {
        broadcast(channel, args);
      } catch {
        /* ignore */
      }
      return originalSend.call(this, channel, ...args);
    };
    (patched as { __frinkPatched?: boolean }).__frinkPatched = true;
    proto.send = patched;
  };

  try {
    const WC = (electron as unknown as { WebContents?: { prototype: { send: (...args: unknown[]) => unknown } } }).WebContents;
    if (WC?.prototype) patchSend(WC.prototype);
  } catch {
    /* late patch */
  }
  electron.app?.whenReady?.().then(() => {
    setTimeout(() => {
      const all = electron.webContents.getAllWebContents();
      if (all[0]) patchSend(Object.getPrototypeOf(all[0]));
      for (const w of electron.BrowserWindow.getAllWindows()) {
        try {
          w.hide();
        } catch {
          /* ignore */
        }
      }
    }, 500);
  });

  try {
    const { shell } = electron;
    if (shell && typeof shell.openExternal === 'function') {
      const original = shell.openExternal.bind(shell);
      shell.openExternal = (async (url: string, options?: Electron.OpenExternalOptions) => {
        try {
          broadcast('web:open-external', [url]);
        } catch {
          /* ignore */
        }
        try {
          return await original(url, options);
        } catch {
          return undefined as never;
        }
      }) as typeof shell.openExternal;
    }
  } catch {
    /* ignore */
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
};

function serveStatic(res: http.ServerResponse, filePath: string): void {
  let resolved = path.resolve(WEB_DIST, filePath.replace(/^\/+/, ''));
  if (!resolved.startsWith(WEB_DIST)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    resolved = path.join(WEB_DIST, 'index.html');
  }
  if (!fs.existsSync(resolved)) {
    res.writeHead(404);
    res.end('missing web-dist — run scripts/build-web.mjs');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
  });
  fs.createReadStream(resolved).pipe(res);
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = url.pathname;

  if (pathname.startsWith('/ipc/') && !isAuthorized(req, url)) {
    json(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Frink-Token',
    });
    res.end();
    return;
  }

  if (pathname === '/healthz') {
    json(res, 200, { ok: true, app: 'frink', handlers: invokeHandlers.size, seq });
    return;
  }

  if (pathname === '/ipc/invoke' && req.method === 'POST') {
    let parsed: { channel?: string; args?: unknown[] };
    try {
      parsed = JSON.parse(await readBody(req), reviver);
    } catch (e) {
      json(res, 400, { ok: false, error: String((e as Error).message) });
      return;
    }
    const channel = parsed.channel ?? '';
    const args = parsed.args ?? [];
    const handler = invokeHandlers.get(channel);
    if (!handler) {
      json(res, 404, { ok: false, error: `No handler registered for '${channel}'` });
      return;
    }
    try {
      const value = await handler(makeSyntheticEvent(), ...args);
      json(res, 200, { ok: true, value });
    } catch (e) {
      const err = e as Error;
      json(res, 200, { ok: false, error: err.message ?? String(e) });
    }
    return;
  }

  if (pathname === '/ipc/send' && req.method === 'POST') {
    try {
      const { channel, args = [] } = JSON.parse(await readBody(req), reviver) as { channel: string; args?: unknown[] };
      electronMod?.ipcMain.emit(channel, makeSyntheticEvent(), ...args);
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
      res.end();
    } catch (e) {
      json(res, 400, { ok: false, error: String((e as Error).message) });
    }
    return;
  }

  if (pathname === '/ipc/send-sync' && req.method === 'POST') {
    try {
      const { channel, args = [] } = JSON.parse(await readBody(req), reviver) as { channel: string; args?: unknown[] };
      const evt = makeSyntheticEvent();
      electronMod?.ipcMain.emit(channel, evt, ...args);
      json(res, 200, { ok: true, value: evt.returnValue });
    } catch (e) {
      json(res, 400, { ok: false, error: String((e as Error).message) });
    }
    return;
  }

  if (pathname === '/ipc/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    const lastHeader = req.headers['last-event-id'];
    const lastId =
      Number(url.searchParams.get('cursor')) ||
      Number(Array.isArray(lastHeader) ? lastHeader[0] : lastHeader) ||
      0;
    if (lastId > 0) {
      for (const evt of ring) {
        if (evt.seq <= lastId) continue;
        try {
          res.write(`id: ${evt.seq}\ndata: ${safeStringify({ seq: evt.seq, channel: evt.channel, args: evt.args })}\n\n`);
        } catch {
          /* skip */
        }
      }
    }
    res.write(`data: ${JSON.stringify({ seq, channel: '__frink-hello__', args: [] })}\n\n`);
    sseClients.add(res);
    const keepalive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(keepalive);
      sseClients.delete(res);
    });
    return;
  }

  if (pathname === '/ipc/poll' && req.method === 'GET') {
    const cursor = Number(url.searchParams.get('cursor') || 0);
    const wait = () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          pollWaiters.delete(wake);
          resolve();
        }, 25000);
        const wake = () => {
          clearTimeout(timer);
          pollWaiters.delete(wake);
          resolve();
        };
        pollWaiters.add(wake);
      });
    const pending = ring.filter((e) => e.seq > cursor);
    if (pending.length === 0) await wait();
    json(res, 200, { ok: true, events: ring.filter((e) => e.seq > cursor) });
    return;
  }

  if (req.method === 'GET') serveStatic(res, pathname);
  else {
    res.writeHead(405);
    res.end();
  }
}

if (ENABLED) {
  installPatches();
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((e: Error) => {
      try {
        json(res, 500, { ok: false, error: e?.message });
      } catch {
        /* ignore */
      }
    });
  });
  server.listen(PORT, HOST, () => {
    console.log(`[WebBridge] frink web bridge on http://${HOST}:${PORT} (dist: ${WEB_DIST})`);
  });
}

export {};
