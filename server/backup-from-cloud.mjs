/*
 * 每天自動把 Cloudflare 上的資料備份到 NAS（方案 4：混合模式）
 *
 * 為什麼不用「搬家」而用「備份」：
 *   - 服務照舊跑在 Cloudflare（免費、HTTPS、手機在外面也連得到、不用自己養）
 *   - 資料每天自動落到你的 NAS（SQLite + 每個標籤檔案本體）
 *   - 雲端若因額度／政策／意外停擺，直接用這份備份啟動自架版（server/index.mjs）即可
 *
 * 特性：
 *   1. 只下載「本機沒有的檔案」，每天第二次之後幾乎不耗流量
 *   2. 每天留一份 SQLite 快照（預設 30 天），可還原到任何一天
 *   3. 雲端讀不到時「不會」破壞上一份備份，只記錄失敗並回傳非 0 結束碼
 *
 * 用法：
 *   node server/backup-from-cloud.mjs
 *   CLOUD_URL=https://xxx.pages.dev DATA_DIR=/vol1/label-app/data node server/backup-from-cloud.mjs
 *   SNAPSHOT_KEEP=60 node server/backup-from-cloud.mjs
 *
 * 結束碼：0 = 成功；2 = 雲端暫時讀不到（保留舊備份）；1 = 其他錯誤
 */
import { mkdir, readFile, writeFile, readdir, unlink, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createD1 } from './lib/d1.mjs';
import { createR2 } from './lib/r2.mjs';

const here = resolve(fileURLToPath(import.meta.url), '..');
const REPO_ROOT = resolve(here, '..');
const CLOUD_URL = (process.env.CLOUD_URL || 'https://product-label-app.pages.dev').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || join(here, 'data');
const SNAPSHOT_KEEP = Math.max(1, Number(process.env.SNAPSHOT_KEEP || 30));
const SNAPSHOT_DIR = join(DATA_DIR, 'snapshots');

const startedAt = new Date();
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (...args) => console.log(`[${stamp()}]`, ...args);
const day = startedAt.toISOString().slice(0, 10);

const extFromName = name => {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return match ? match[1].toLowerCase() : 'pdf';
};

await mkdir(DATA_DIR, { recursive: true });
await mkdir(SNAPSHOT_DIR, { recursive: true });

const db = createD1(join(DATA_DIR, 'labels.sqlite'));
const r2 = createR2(join(DATA_DIR, 'files'));

const schemaText = await readFile(join(REPO_ROOT, 'schema.sql'), 'utf8');
for (const statement of schemaText.split(';').map(s => s.replace(/--[^\n]*/g, '').trim()).filter(Boolean)) {
  db._raw.exec(statement);
}

/* ---------- 1. 抓資料（雲端讀不到就乾淨收工，不破壞舊備份） ---------- */
log(`來源 ${CLOUD_URL} → 備份到 ${DATA_DIR}`);
let boot = null;
try {
  const res = await fetch(`${CLOUD_URL}/api/bootstrap`, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) {
    const raw = await res.text();
    // 雲端有時回的是 HTML 錯誤頁，直接印出來對維運沒幫助 → 先翻成人話
    let reason = '';
    if (/exceeded D1|row read limit/i.test(raw)) reason = 'D1 每日讀取額度用完（香港時間 08:00 重置）';
    else if (/rows written|daily write/i.test(raw)) reason = 'D1 每日寫入額度用完（香港時間 08:00 重置）';
    else if (/^\s*</.test(raw)) reason = '雲端回傳錯誤頁（多半是資料庫額度用完或暫時故障）';
    else reason = raw.replace(/<[^>]*>/g, ' ').trim().slice(0, 160);
    log(`⚠️ 雲端暫時讀不到（HTTP ${res.status}）：${reason}`);
    log('   → 保留上一份備份不動，這次不算失敗，也不要刪任何東西');
    process.exit(2);
  }
  boot = await res.json();
} catch (err) {
  log(`⚠️ 連不上雲端：${err.message}`);
  log('   → 保留上一份備份不動');
  process.exit(2);
}

const products = boot.products || [];
const labels = boot.labels || [];
log(`雲端：${products.length} 個商品、${labels.length} 個標籤（rev ${boot.productsRevision || '?'}/${boot.labelsRevision || '?'}）`);

/* ---------- 2. 商品 → SQLite ---------- */
const productSql = `INSERT INTO products (id, name, barcode, barcode2, label_id, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET name=excluded.name, barcode=excluded.barcode,
    barcode2=excluded.barcode2, updated_at=excluded.updated_at`;
const upsertProducts = db._raw.transaction(rows => {
  const statement = db._raw.prepare(productSql);
  for (const product of rows) {
    statement.run(product.id, product.name, product.barcode || '', product.barcode2 || '',
      product.labelId ?? null, product.updatedAt || new Date().toISOString());
  }
});
for (let i = 0; i < products.length; i += 500) upsertProducts(products.slice(i, i + 500));

/* ---------- 3. 標籤 → SQLite + 檔案（只補缺的） ---------- */
const labelSql = `INSERT INTO labels (id, filename, name_from_file, product_id, matched_product_name,
    match_source, match_score, match_confidence, match_gap, match_why, r2_key, content_hash, size, mime,
    deferred, uploaded_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET filename=excluded.filename, name_from_file=excluded.name_from_file,
    product_id=excluded.product_id, matched_product_name=excluded.matched_product_name,
    match_source=excluded.match_source, match_score=excluded.match_score,
    match_confidence=excluded.match_confidence, match_gap=excluded.match_gap, match_why=excluded.match_why,
    r2_key=excluded.r2_key, content_hash=excluded.content_hash, size=excluded.size, mime=excluded.mime,
    deferred=excluded.deferred, updated_at=excluded.updated_at`;
const upsertLabel = db._raw.prepare(labelSql);

let downloaded = 0;
let alreadyHad = 0;
let failedFiles = 0;

for (const label of labels) {
  const ext = extFromName(label.filename);
  const key = `labels/${label.id}.${ext}`;
  const existing = await r2.head(key);
  let size = label.size || 0;

  if (existing) {
    alreadyHad += 1;
    size = existing.size || size;
  } else {
    try {
      const res = await fetch(`${CLOUD_URL}/api/labels/${encodeURIComponent(label.id)}/file`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      size = buffer.length;
      await r2.put(key, buffer, {
        httpMetadata: { contentType: label.mime || 'application/octet-stream' },
        customMetadata: { filename: label.filename || '', hash: label.hash || '', ext }
      });
      downloaded += 1;
    } catch (err) {
      failedFiles += 1;
      log(`⚠️ 檔案下載失敗 ${label.filename || label.id}：${err.message}`);
    }
  }

  upsertLabel.run(
    label.id, label.filename || '', label.nameFromFile || label.filename || '', label.productId ?? null,
    label.matchedProductName || null, label.matchSource || null, label.matchScore ?? null,
    label.matchConfidence || null, label.matchGap ?? null, label.matchWhy || null, key,
    label.hash || null, size, label.mime || null, label.deferred ? 1 : 0,
    label.uploadedAt || new Date().toISOString(), label.updatedAt || new Date().toISOString()
  );
}

/* ---------- 4. 版本號（讓備份本身可以直接當自架版的資料） ---------- */
const setMeta = db._raw.prepare(`INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
const nowStamp = new Date().toISOString();
setMeta.run('products_revision', String(boot.productsRevision || '0'), nowStamp);
setMeta.run('labels_revision', String(boot.labelsRevision || '0'), nowStamp);
setMeta.run('mime_fix_0006', '1', nowStamp);
setMeta.run('last_backup_at', nowStamp, nowStamp);

/* ---------- 5. 每日 SQLite 快照（可還原到任何一天） ---------- */
const snapshotPath = join(SNAPSHOT_DIR, `labels-${day}.sqlite`);
await db._raw.backup(snapshotPath);
const snapshotSize = (await stat(snapshotPath)).size;

const manifest = {
  createdAt: nowStamp,
  source: CLOUD_URL,
  products: products.length,
  labels: labels.length,
  filesDownloaded: downloaded,
  filesAlreadyPresent: alreadyHad,
  filesFailed: failedFiles,
  revisions: { products: boot.productsRevision, labels: boot.labelsRevision },
  snapshot: { file: `snapshots/labels-${day}.sqlite`, bytes: snapshotSize }
};
await writeFile(join(SNAPSHOT_DIR, `manifest-${day}.json`), JSON.stringify(manifest, null, 2));

/* ---------- 6. 只保留最近 N 份快照（不動檔案、不動資料庫） ---------- */
const snapshots = (await readdir(SNAPSHOT_DIR))
  .filter(name => /^labels-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name))
  .sort();
const removed = [];
while (snapshots.length > SNAPSHOT_KEEP) {
  const name = snapshots.shift();
  await unlink(join(SNAPSHOT_DIR, name)).catch(() => {});
  await unlink(join(SNAPSHOT_DIR, name.replace('.sqlite', '').replace('labels-', 'manifest-') + '.json')).catch(() => {});
  removed.push(name);
}

log(`商品 ${products.length} 筆、標籤 ${labels.length} 筆`);
log(`檔案：新下載 ${downloaded} 個、本來就有 ${alreadyHad} 個、失敗 ${failedFiles} 個`);
log(`快照：${snapshotPath}（${(snapshotSize / 1048576).toFixed(1)} MB）`);
if (removed.length) log(`輪替：移除 ${removed.length} 份舊快照（保留 ${SNAPSHOT_KEEP} 份）`);
log(failedFiles ? `⚠️ 有 ${failedFiles} 個檔案沒抓到，下次會自動重試（資料列已備份）` : '✅ 備份完成');

db.close();
process.exit(failedFiles ? 1 : 0);
