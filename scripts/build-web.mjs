#!/usr/bin/env node
/** Assemble web-dist/ from electron-vite renderer + browser preload. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererOut = path.join(root, 'out', 'renderer');
const preloadJs = path.join(root, 'web-preload-dist', 'web-preload.js');
const webDist = path.join(root, 'web-dist');

if (!fs.existsSync(rendererOut)) {
  console.error('Missing out/renderer — run electron-vite build first.');
  process.exit(1);
}
if (!fs.existsSync(preloadJs)) {
  console.error('Missing web-preload-dist/web-preload.js — run vite --config web-preload.vite.config.ts first.');
  process.exit(1);
}

fs.rmSync(webDist, { recursive: true, force: true });
fs.cpSync(rendererOut, webDist, { recursive: true });
fs.copyFileSync(preloadJs, path.join(webDist, 'web-preload.js'));

const boot = `<script>
(function () {
  var p = window.location.pathname;
  if (/\\.html?$/.test(p)) p = p.slice(0, p.lastIndexOf('/'));
  window.__FRINK_BACKEND__ = '';
  var m = /[?&]token=([^&]+)/.exec(window.location.search);
  if (m) {
    window.__FRINK_TOKEN__ = decodeURIComponent(m[1]);
    try { history.replaceState({}, '', p || '/'); } catch (e) {}
  }
})();
</script>
<script src="./web-preload.js"></script>`;

const indexPath = path.join(webDist, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
html = html.replace(
  /connect-src 'self' ws:\/\/localhost:\* http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*/,
  "connect-src 'self' ws: wss: http: https: blob:",
);
if (!html.includes('web-preload.js')) {
  html = html.replace('<head>', `<head>\n    ${boot}`);
}
fs.writeFileSync(indexPath, html);
console.log('web-dist assembled at', webDist);
