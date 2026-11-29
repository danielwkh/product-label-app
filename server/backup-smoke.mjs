/*
 * 備份功能的完整測試：
 *   1. 雲端讀不到時 → 回結束碼 2、不動舊備份
 *   2. 第一次備份 → 下載標籤檔案本體、寫 SQLite、產生每日快照
 *   3. 第二次備份 → 不重複下載（只補缺的）
 *   4. 備份內容與「雲端」一致（商品數／標籤數）
 *   5. 真的能還原：拿快照啟動自架版，資料一模一樣
 *
 * 執行：node server/backup-smoke.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, cp, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const here = resolve(fileURLToPath(import.meta.url), '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const cloudDir = await mkdtemp(join(tmpdir(), 'cloud-'));
const backupDir = await mkdtemp(join(tmpdir(), 'backup-'));
const restoreDir = await mkdtemp(join(tmpdir(), 'restore-'));
const CLOUD_PORT = 8131;
const RESTORE_PORT = 8132;

function startServer({ port, dataDir }) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [join(here, 'index.mjs')], {
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (/已啟動/.test(output)) resolveStart(child);
    });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('exit', code => rejectStart(new Error(`server 結束（${code}）：${output}`)));
    setTimeout(() => rejectStart(new Error(`啟動逾時：${output}`)), 15000);
  });
}

function runBackup(cloudUrl, dataDir) {
  return new Promise(resolveRun => {
    const child = spawn(process.execPath, [join(here, 'backup-from-cloud.mjs')], {
      env: { ...process.env, CLOUD_URL: cloudUrl, DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('exit', code => resolveRun({ code, output }));
  });
}

const stop = child => new Promise(done => { child.once('exit', done); child.kill('SIGTERM'); });

console.log('=== 每日備份（Cloudflare → NAS）測試 ===');

/* 假雲端：自架版 + 3 商品 + 2 標籤（含檔案） */
let cloud = await startServer({ port: CLOUD_PORT, dataDir: cloudDir });
const CLOUD = `http://127.0.0.1:${CLOUD_PORT}`;

await fetch(`${CLOUD}/api/products/bulk`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ products: [
    { id: 1, name: '達利園瑞士卷 草莓味 240g', barcode: '6900', barcode2: '' },
    { id: 2, name: '佳得樂 600ml', barcode: '6901', barcode2: '' },
    { id: 3, name: '佳得樂 330ml', barcode: '6902', barcode2: '' }
  ] })
});

for (const [id, filename, bytes] of [
  ['L-pdf', '草莓卷.pdf', [0x25, 0x50, 0x44, 0x46]],
  ['L-wdfx', '佳得樂_標籤_7x4cm.wdfx', [0x57, 0x44, 0x46, 0x58]]
]) {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], filename), filename);
  form.append('id', id);
  form.append('hash', `h-${id}`);
  form.append('filename', filename);
  form.append('ext', filename.split('.').pop());
  form.append('mime', filename.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
  const res = await fetch(`${CLOUD}/api/labels`, { method: 'POST', body: form });
  if (res.status !== 200) throw new Error(`上傳 ${filename} 失敗：${res.status}`);
}
console.log('  假雲端已備妥：3 商品、2 標籤');

/* 1. 雲端讀不到 → 結束碼 2，不破壞 */
const dead = await runBackup('http://127.0.0.1:9', backupDir);
check('連不上雲端時回結束碼 2（不是崩潰）', dead.code === 2, `code=${dead.code}`);
check('連不上時有清楚說明「保留上一份備份」', /保留上一份備份/.test(dead.output),
  (dead.output.split('\n').find(line => /保留/.test(line)) || '').trim().slice(0, 60));

/* 2. 第一次備份 */
const first = await runBackup(CLOUD, backupDir);
check('第一次備份成功', first.code === 0, `code=${first.code}`);
check('有下載標籤檔案本體', /新下載 2 個/.test(first.output),
  (first.output.split('\n').find(line => /新下載/.test(line)) || '').trim());

const dbFile = join(backupDir, 'labels.sqlite');
const snapshot = new Database(dbFile, { readonly: true });
const productCount = snapshot.prepare('SELECT COUNT(*) AS n FROM products').get().n;
const labelCount = snapshot.prepare('SELECT COUNT(*) AS n FROM labels').get().n;
snapshot.close();
check('備份的 SQLite 有 3 個商品', productCount === 3, `${productCount}`);
check('備份的 SQLite 有 2 個標籤', labelCount === 2, `${labelCount}`);

const day = new Date().toISOString().slice(0, 10);
const manifest = JSON.parse(await readFile(join(backupDir, 'snapshots', `manifest-${day}.json`), 'utf8'));
check('有產生每日快照與 manifest', manifest.products === 3 && manifest.labels === 2,
  `${manifest.products}/${manifest.labels}`);

/* 3. 第二次備份：不重複下載 */
const second = await runBackup(CLOUD, backupDir);
check('第二次備份成功', second.code === 0, `code=${second.code}`);
check('第二次不重複下載檔案（只補缺的）', /新下載 0 個、本來就有 2 個/.test(second.output),
  (second.output.split('\n').find(line => /新下載/.test(line)) || '').trim());

/* 4. 還原：拿快照啟動自架版，資料要一樣 */
await mkdir(join(restoreDir, 'data'), { recursive: true });
await cp(join(backupDir, 'snapshots', `labels-${day}.sqlite`), join(restoreDir, 'labels.sqlite'));
await cp(join(backupDir, 'files'), join(restoreDir, 'files'), { recursive: true });
const restored = await startServer({ port: RESTORE_PORT, dataDir: restoreDir });
const restBoot = await (await fetch(`http://127.0.0.1:${RESTORE_PORT}/api/bootstrap`)).json();
check('用快照還原後：商品數一致', restBoot.products.length === 3, `${restBoot.products.length}`);
check('用快照還原後：標籤數一致', restBoot.labels.length === 2, `${restBoot.labels.length}`);
const wdfxRow = restBoot.labels.find(label => label.filename.endsWith('.wdfx'));
check('還原後 .wdfx 類型仍是 octet-stream（不是 PDF）', wdfxRow && wdfxRow.mime === 'application/octet-stream',
  wdfxRow && wdfxRow.mime);

const fileRes = await fetch(`http://127.0.0.1:${RESTORE_PORT}/api/labels/L-wdfx/file`);
const downloaded = new Uint8Array(await fileRes.arrayBuffer());
check('還原後標籤檔案還下載得到', fileRes.status === 200 && downloaded.length === 4,
  `${fileRes.status} / ${downloaded.length} bytes`);

await stop(restored);
await stop(cloud);
await rm(cloudDir, { recursive: true, force: true });
await rm(backupDir, { recursive: true, force: true });
await rm(restoreDir, { recursive: true, force: true });

const failed = results.filter(item => !item.ok);
console.log(`\n=== 結果：${results.length - failed.length} / ${results.length} 通過 ===`);
if (failed.length) {
  console.log('失敗：', failed.map(item => `${item.name}（${item.detail}）`).join(' | '));
  process.exit(1);
}
