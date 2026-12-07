/**
 * Browser stand-in for `electron` used when compiling the real preload for the web.
 * ipcRenderer talks to the Frink web bridge (HTTP + SSE).
 */

declare global {
  interface Window {
    __FRINK_BACKEND__?: string;
    __FRINK_TOKEN__?: string;
  }
}

const BASE: string = (typeof window !== 'undefined' && window.__FRINK_BACKEND__) || '';
const TOKEN: string = (typeof window !== 'undefined' && window.__FRINK_TOKEN__) || '';

type Listener = (...args: unknown[]) => void;

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...(extra || {}) };
  if (TOKEN) h['X-Frink-Token'] = TOKEN;
  return h;
}

function withToken(p: string): string {
  if (!TOKEN) return p;
  return p + (p.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
}

function b64encode(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64decode(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function replacer(this: unknown, key: string, value: unknown): unknown {
  const holder = this as Record<string, unknown> | undefined;
  if (holder && holder[key] instanceof Date) {
    return { __frink$: 'date', iso: (holder[key] as Date).toISOString() };
  }
  if (value instanceof Uint8Array) return { __frink$: 'u8', b64: b64encode(value) };
  if (value instanceof Map) return { __frink$: 'map', entries: Array.from(value.entries()) };
  if (value instanceof Set) return { __frink$: 'set', values: Array.from(value.values()) };
  return value;
}

function reviver(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && (value as { __frink$?: string }).__frink$) {
    const v = value as {
      __frink$: string;
      b64?: string;
      entries?: [unknown, unknown][];
      values?: unknown[];
      iso?: string;
    };
    switch (v.__frink$) {
      case 'u8':
        return b64decode(v.b64 ?? '');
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

function encode(obj: unknown): string {
  return JSON.stringify(obj, replacer);
}

function decode(text: string): unknown {
  return JSON.parse(text, reviver);
}

const listeners = new Map<string, Set<Listener>>();
let maxListeners = 10;
let cursor = 0;
let started = false;
let sseFailed = false;
let sseRetryDelay = 1000;

function openInUserBrowser(url: string): void {
  if (!url) return;
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {
    /* ignore */
  }
}

function dispatch(channel: string, args: unknown[]): void {
  if (channel === 'web:open-external') {
    openInUserBrowser(String(args?.[0] ?? ''));
    return;
  }
  const set = listeners.get(channel);
  if (!set || set.size === 0) return;
  const event = { senderId: 0, sender: fakeIpcRenderer, ports: [] };
  for (const fn of Array.from(set)) {
    try {
      fn(event, ...args);
    } catch (err) {
      console.error(`[web-ipc] listener for '${channel}' threw`, err);
    }
  }
}

function startEvents(): void {
  if (started) return;
  started = true;
  connectSSE();
}

function connectSSE(): void {
  if (sseFailed) {
    void startLongPoll();
    return;
  }
  try {
    const cursorQs = cursor > 0 ? `?cursor=${cursor}` : '';
    const es = new EventSource(withToken(`${BASE}/ipc/events${cursorQs}`));
    let opened = false;
    es.onopen = () => {
      opened = true;
      sseRetryDelay = 1000;
    };
    es.onmessage = (msg) => {
      try {
        const data = decode(msg.data) as { seq?: number; channel?: string; args?: unknown[] };
        if (typeof data.seq === 'number' && data.seq < cursor - 1) cursor = data.seq;
        if (typeof data.seq === 'number') cursor = Math.max(cursor, data.seq);
        if (data.channel && data.channel !== '__frink-hello__') {
          dispatch(data.channel, data.args ?? []);
        }
      } catch (err) {
        console.error('[web-ipc] bad SSE payload', err);
      }
    };
    es.onerror = () => {
      es.close();
      if (!opened) {
        sseFailed = true;
        void startLongPoll();
      } else {
        setTimeout(connectSSE, sseRetryDelay);
        sseRetryDelay = Math.min(sseRetryDelay * 2, 15000);
      }
    };
  } catch {
    sseFailed = true;
    void startLongPoll();
  }
}

async function startLongPoll(): Promise<void> {
  for (;;) {
    try {
      const res = await fetch(withToken(`${BASE}/ipc/poll?cursor=${cursor}`), {
        cache: 'no-store',
        headers: authHeaders(),
      });
      if (!res.ok) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const data = decode(await res.text()) as { events?: { seq: number; channel: string; args: unknown[] }[] };
      for (const evt of data.events ?? []) {
        cursor = Math.max(cursor, evt.seq);
        dispatch(evt.channel, evt.args ?? []);
      }
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

const fakeIpcRenderer = {
  invoke: async (channel: string, ...args: unknown[]): Promise<unknown> => {
    if (channel === 'open-external' && typeof args[0] === 'string') {
      openInUserBrowser(args[0]);
      return { success: true };
    }
    const res = await fetch(`${BASE}/ipc/invoke`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: encode({ channel, args }),
    });
    const data = decode(await res.text()) as { ok?: boolean; error?: string; value?: unknown };
    if (!data.ok) throw new Error(data.error ?? `invoke '${channel}' failed`);
    return data.value;
  },
  send: (channel: string, ...args: unknown[]): void => {
    fetch(`${BASE}/ipc/send`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: encode({ channel, args }),
    }).catch(() => undefined);
  },
  sendSync: (channel: string, ...args: unknown[]): unknown => {
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${BASE}/ipc/send-sync`, false);
      xhr.setRequestHeader('Content-Type', 'application/json');
      if (TOKEN) xhr.setRequestHeader('X-Frink-Token', TOKEN);
      xhr.send(encode({ channel, args }));
      if (xhr.status === 200) {
        const data = decode(xhr.responseText) as { value?: unknown };
        return data.value;
      }
    } catch (err) {
      console.warn(`[web-ipc] sendSync '${channel}' failed`, err);
    }
    return undefined;
  },
  on: (channel: string, handler: Listener) => {
    startEvents();
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel)!.add(handler);
    return fakeIpcRenderer;
  },
  once: (channel: string, handler: Listener) => {
    const wrapped: Listener = (...args: unknown[]) => {
      fakeIpcRenderer.removeListener(channel, wrapped);
      handler(...args);
    };
    return fakeIpcRenderer.on(channel, wrapped);
  },
  removeListener: (channel: string, handler: Listener) => {
    listeners.get(channel)?.delete(handler);
    return fakeIpcRenderer;
  },
  removeAllListeners: (channel?: string) => {
    if (channel) listeners.delete(channel);
    else listeners.clear();
    return fakeIpcRenderer;
  },
  listenerCount: (channel: string): number => listeners.get(channel)?.size ?? 0,
  getMaxListeners: (): number => maxListeners,
  setMaxListeners: (n: number) => {
    maxListeners = n;
    return fakeIpcRenderer;
  },
  postMessage: (channel: string, message: unknown) => {
    fakeIpcRenderer.send(channel, message);
  },
};

const fakeContextBridge = {
  exposeInMainWorld: (key: string, api: unknown): void => {
    (window as unknown as Record<string, unknown>)[key] = api;
  },
};

const fakeWebUtils = {
  getPathForFile: (file: File): string => (file as File & { path?: string }).path ?? file.name,
};

export const contextBridge = fakeContextBridge;
export const ipcRenderer = fakeIpcRenderer;
export const webUtils = fakeWebUtils;
export default { contextBridge, ipcRenderer, webUtils };
