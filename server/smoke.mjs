/*
 * 自架版煙霧測試：真的啟動 server/index.mjs，打真的 HTTP，驗證
 *   1. 健康檢查（SQLite + 檔案儲存都就緒）
 *   2. 商品匯入 → bootstrap 讀得回來
 *   3. 上傳 .wdfx → 類型不是 PDF、檔名保留副檔名
 *   4. 下載標籤檔案 → content-type / content-disposition 正確
 *   5. 前端首頁與 Service Worker 有正常提供
 *   6. 重開伺服器資料還在（SQLite 有落地）
 *
 * 執行：node server/smoke.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(import.meta.url), '..');
const PORT = 8123;
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const dataDir = await mkdtemp(join(tmpdir(), 'labelapp-'));
let child = null;

function start() {
  return new Promise((resolveStart, rejectStart) => {
    child = spawn(process.execPath, [join(here, 'index.mjs')], {
      env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    const onData = chunk => {
      output += chunk.toString();
      if (/已啟動/.test(output)) resolveStart();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', chunk => { output += chunk.toString(); process.stderr.write(chunk); });
    child.on('exit', code => { if (!/已啟動/.test(output)) rejectStart(new Error(`server 結束（code ${code}）：${output}`)); });
    setTimeout(() => rejectStart(new Error(`啟動逾時：${output}`)), 15000);
  });
}

async function stop() {
  if (!child) return;
  child.kill('SIGTERM');
  await new Promise(done => child.once('exit', done));
  child = null;
}

console.log('=== 自架版（SQLite + 本機檔案）煙霧測試 ===');
await start();
console.log('  server 已啟動');

/* 1. health */
let res = await fetch(`${BASE}/api/health`);
let health = await res.json();
check('/api/health 回 ok', res.status === 200 && health.ok === true, JSON.stringify(health).slice(0, 120));
check('D1 相容層（SQLite）就緒', health.d1 === true, String(health.d1));
check('R2 相容層（本機資料夾）就緒', health.r2 === true, String(health.r2));

/* 2. 商品匯入 */
const products = [
  { id: 1, name: '達利園瑞士卷 草莓味 240g', barcode: '690000000001', barcode2: '' },
  { id: 2, name: '佳得樂 600ml', barcode: '690000000002', barcode2: '' }
];
res = await fetch(`${BASE}/api/products/bulk`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ products })
});
check('商品批次匯入成功', res.status === 200, String(res.status));
const boot = await (await fetch(`${BASE}/api/bootstrap`)).json();
check('bootstrap 讀得回 2 個商品', boot.products.length === 2, `${boot.products.length}`);

/* 3. 上傳 .wdfx */
const form = new FormData();
const bytes = new Uint8Array([0x57, 0x44, 0x46, 0x58, 0x00, 0x01, 0x02]);
form.append('file', new File([bytes], '草莓卷_標籤_7x4cm.wdfx', { type: 'application/pdf' }), '草莓卷_標籤_7x4cm.wdfx');
form.append('id', 'smoke-wdfx-1');
form.append('hash', 'smoke-hash-1');
form.append('filename', '草莓卷_標籤_7x4cm.wdfx');
form.append('nameFromFile', '草莓卷 標籤');
form.append('mime', 'application/pdf');   // 故意送錯，伺服器要依副檔名修正
form.append('ext', 'wdfx');
form.append('size', String(bytes.length));
res = await fetch(`${BASE}/api/labels`, { method: 'POST', body: form });
check('.wdfx 上傳成功', res.status === 200, String(res.status));

const labels = await (await fetch(`${BASE}/api/labels`)).json();
const row = (labels.labels || [])[0];
check('標籤清單有 1 筆', labels.labels.length === 1, `${labels.labels.length}`);
check('類型是 octet-stream（不是 PDF）', row && row.mime === 'application/octet-stream', row && row.mime);

/* 4. 下載檔案 */
res = await fetch(`${BASE}/api/labels/smoke-wdfx-1/file`);
const disposition = res.headers.get('content-disposition') || '';
check('下載 content-type 不是 PDF', res.headers.get('content-type') === 'application/octet-stream',
  res.headers.get('content-type'));
check('下載檔名保留 .wdfx', /wdfx/i.test(decodeURIComponent(disposition)), disposition.slice(0, 90));
const downloaded = new Uint8Array(await res.arrayBuffer());
check('檔案內容一致', downloaded.length === bytes.length && downloaded[0] === 0x57, `${downloaded.length} bytes`);

/* 5. 前端靜態檔 */
res = await fetch(`${BASE}/`);
const page = await res.text();
check('首頁正常提供（含掃碼台）', res.status === 200 && /掃碼台/.test(page), `${res.status}`);
res = await fetch(`${BASE}/sw-v6.js`);
check('Service Worker 正常提供', res.status === 200 && /VERSION = 'v\d+'/.test(await res.text()), `${res.status}`);
res = await fetch(`${BASE}/js/app.js`);
check('app.js 正常提供', res.status === 200, `${res.status}`);
res = await fetch(`${BASE}/../etc/passwd`);
check('路徑穿越被擋掉', res.status === 404 || res.status === 403, `${res.status}`);

/* 6. 重開後資料還在 */
await stop();
await start();
const boot2 = await (await fetch(`${BASE}/api/bootstrap`)).json();
check('重開後商品還在（SQLite 有落地）', boot2.products.length === 2, `${boot2.products.length}`);
const labels2 = await (await fetch(`${BASE}/api/labels`)).json();
check('重開後標籤還在', labels2.labels.length === 1, `${labels2.labels.length}`);
res = await fetch(`${BASE}/api/labels/smoke-wdfx-1/file`);
check('重開後檔案還在', res.status === 200 && (await res.arrayBuffer()).byteLength === bytes.length, `${res.status}`);

await stop();
await rm(dataDir, { recursive: true, force: true });

const failed = results.filter(item => !item.ok);
console.log(`\n=== 結果：${results.length - failed.length} / ${results.length} 通過 ===`);
if (failed.length) {
  console.log('失敗：', failed.map(item => `${item.name}（${item.detail}）`).join(' | '));
  process.exit(1);
}
