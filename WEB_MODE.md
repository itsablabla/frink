# Web mode

Serve the Frink renderer in a browser while the real Electron main process
runs headless. Same pattern as `itsablabla/nimbalyst-web` (`WEB_MODE.md`):
the renderer is not rewritten; IPC is bridged.

Enabled only when `FRINK_WEB=1`. Desktop builds are unchanged.

## Pieces

1. `src/main/webBridge.ts` — patches `ipcMain.handle` and `WebContents.send`.
   Browser invokes go over `POST /ipc/invoke`; events stream over SSE.
2. `src/preload/webShim/electronShim.ts` — browser `electron` module so the
   real preload still builds and `window.desktopApi` keeps its shape.
3. `scripts/build-web.mjs` — packs `out/renderer` + browser preload into `web-dist/`.

## Build and run

```sh
npm install
NODE_OPTIONS='--max-old-space-size=8192' npx electron-vite build
npx vite build --config web-preload.vite.config.ts
node scripts/build-web.mjs
FRINK_WEB=1 FRINK_WEB_HOST=0.0.0.0 FRINK_WEB_PORT=3000 bash scripts/web-start.sh
```

Open `http://<host>:3000/`. Optional `FRINK_WEB_TOKEN` + `/?token=`.

Needs Xvfb for Electron, not for streaming pixels. No VNC.
