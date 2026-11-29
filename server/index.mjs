/*
 * 自架版伺服器：在 NAS（例如 fnOS / Docker）上跑跟 Cloudflare 一模一樣的 API。
 *
 * 重點：`functions/api/[[path]].js` 一行都不用改。
 * 這裡只做三件事：
 *   1. 把 Node 的 request 包成標準 Web Request，交給既有的 handler
 *   2. 提供 D1 / R2 相容層（本地 SQLite 檔 + 本地資料夾）
 *   3. 順便提供前端靜態檔（index.html、js/、sw-v6.js…）
 *
 * 啟動：node server/index.mjs
 * 環境變數：
 *   PORT      監聽埠（預設 8080）
 *   DATA_DIR  資料放哪裡（預設 server/data；Docker 內請指向 volume）
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, extname, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { createD1 } from './lib/d1.mjs';
import { createR2 } from './lib/r2.mjs';

const here = resolve(fileURLToPath(import.meta.url), '..');
const REPO_ROOT = resolve(here, '..');
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || join(here, 'data');

await mkdir(DATA_DIR, { recursive: true });

const db = createD1(join(DATA_DIR, 'labels.sqlite'));
const r2 = createR2(join(DATA_DIR, 'files'));
const env = { DB: db, LABELS: r2 };

/** 冷啟動時先把資料表建好（等同 migrations / D1 的 schema） */
async function applySchema() {
  const schema = await readFile(join(REPO_ROOT, 'schema.sql'), 'utf8');
  const statements = schema
    .split(';')
    .map(chunk => chunk.replace(/--[^\n]*/g, '').trim())
    .filter(Boolean);
  for (const statement of statements) db._raw.exec(statement);
  console.log(`[db] schema 已確認（${statements.length} 條敘述）`);
}
await applySchema();

/* 盡量沿用同一支 API 模組（Cloudflare 與自架共用同一份程式碼） */
const api = await import(pathToFileURL(join(REPO_ROOT, 'functions/api/[[path]].js')).href);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8'
};

const readNodeBody = req => new Promise((resolveBody, rejectBody) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => resolveBody(chunks.length ? Buffer.concat(chunks) : null));
  req.on('error', rejectBody);
});

/** 靜態檔：只允許讀 repo 內的檔案，擋掉 ../ 之類的路徑穿越 */
async function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const target = normalize(join(REPO_ROOT, relative));
  if (!target.startsWith(REPO_ROOT + sep)) {
    res.writeHead(403).end('Forbidden');
    return true;
  }
  try {
    const info = await stat(target);
    if (!info.isFile()) return false;
    const body = await readFile(target);
    const type = MIME[extname(target).toLowerCase()] || 'application/octet-stream';
    const noCache = /(^|\/)(index\.html|sw-[^/]*\.js)$/.test(relative);
    res.writeHead(200, {
      'content-type': type,
      'content-length': body.length,
      'cache-control': noCache ? 'no-cache' : 'public, max-age=300'
    });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const method = req.method || 'GET';

  try {
    if (url.pathname.startsWith('/api/')) {
      const handler = {
        GET: api.onRequestGet,
        HEAD: api.onRequestGet,
        POST: api.onRequestPost,
        PATCH: api.onRequestPatch,
        DELETE: api.onRequestDelete
      }[method];

      if (!handler) {
        res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      const body = method === 'GET' || method === 'HEAD' ? undefined : await readNodeBody(req);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value == null) continue;
        if (Array.isArray(value)) value.forEach(item => headers.append(key, item));
        else headers.set(key, value);
      }

      const request = new Request(url.toString(), { method, headers, body, duplex: 'half' });
      const context = {
        waitUntil: promise => Promise.resolve(promise).catch(err => console.warn('[waitUntil]', err))
      };
      const response = await handler({ request, env, context });

      const outHeaders = {};
      response.headers.forEach((value, key) => { outHeaders[key] = value; });
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!outHeaders['content-length']) outHeaders['content-length'] = String(buffer.length);
      res.writeHead(response.status, outHeaders);
      res.end(buffer);
      return;
    }

    if (await serveStatic(res, url.pathname)) return;
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
  } catch (err) {
    console.error('[server] 未處理的錯誤', err);
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ error: String((err && err.message) || err) }));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] 已啟動：http://0.0.0.0:${PORT}`);
  console.log(`[server] 資料目錄：${DATA_DIR}`);
  console.log(`[server] 商品／標籤：SQLite（labels.sqlite）；標籤檔案：files/objects/`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`[server] 收到 ${signal}，關閉中…`);
    server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      process.exit(0);
    });
  });
}
