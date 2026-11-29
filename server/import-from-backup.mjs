/*
 * 從 App 內建的「完整備份 JSON」匯入自架版（不需要連雲端）。
 *
 * 用途：雲端暫時讀不到（例如 D1 額度用完）時，先在電腦上按
 *       「🧰 備份／診斷 → 匯出完整備份」，把 JSON 拿到 NAS 匯入，
 *       商品與標籤的配對資料就全部搬過來了（檔案之後再補）。
 *
 * 用法：
 *   node server/import-from-backup.mjs 完整備份_20261129.json
 *   DATA_DIR=/data node server/import-from-backup.mjs /backup/x.json
 *
 * 注意：JSON 備份只有「資料」，沒有標籤檔案本體。
 *       檔案可以用 import-from-cloud.mjs 補，或在網頁上重新上傳 .wdfx。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createD1 } from './lib/d1.mjs';
import { createR2 } from './lib/r2.mjs';

const here = resolve(fileURLToPath(import.meta.url), '..');
const REPO_ROOT = resolve(here, '..');
const DATA_DIR = process.env.DATA_DIR || join(here, 'data');
const backupPath = process.argv[2];

if (!backupPath) {
  console.error('用法：node server/import-from-backup.mjs <完整備份.json>');
  process.exit(1);
}

const backup = JSON.parse(await readFile(backupPath, 'utf8'));
if (backup.format !== 'product-label-app-backup') {
  console.error(`這不是 App 匯出的備份檔（format = ${backup.format}）`);
  process.exit(1);
}

await mkdir(DATA_DIR, { recursive: true });
const db = createD1(join(DATA_DIR, 'labels.sqlite'));
const r2 = createR2(join(DATA_DIR, 'files'));

const schemaText = await readFile(join(REPO_ROOT, 'schema.sql'), 'utf8');
for (const statement of schemaText.split(';').map(s => s.replace(/--[^\n]*/g, '').trim()).filter(Boolean)) {
  db._raw.exec(statement);
}

const extFromName = name => {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return match ? match[1].toLowerCase() : 'pdf';
};
const mimeFor = ext => (ext === 'pdf' ? 'application/pdf' : 'application/octet-stream');

const products = backup.products || [];
const labels = backup.labels || [];
console.log(`[backup] 匯入 ${products.length} 個商品、${labels.length} 個標籤（備份時間 ${backup.exportedAt || '未知'}）`);

const productSql = `INSERT INTO products (id, name, barcode, barcode2, label_id, updated_at)
  VALUES (?, ?, ?, ?, NULL, ?)
  ON CONFLICT(id) DO UPDATE SET name=excluded.name, barcode=excluded.barcode,
    barcode2=excluded.barcode2, updated_at=excluded.updated_at`;
const insertProducts = db._raw.transaction(rows => {
  const statement = db._raw.prepare(productSql);
  const stamp = new Date().toISOString();
  for (const product of rows) {
    statement.run(product.id, product.name, product.barcode || '', product.barcode2 || '', stamp);
  }
});
for (let i = 0; i < products.length; i += 500) insertProducts(products.slice(i, i + 500));
console.log(`[backup] 商品完成`);

const labelSql = `INSERT INTO labels (id, filename, name_from_file, product_id, matched_product_name,
    match_source, match_score, match_confidence, match_gap, match_why, r2_key, content_hash, size, mime,
    deferred, uploaded_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET filename=excluded.filename, name_from_file=excluded.name_from_file,
    product_id=excluded.product_id, matched_product_name=excluded.matched_product_name,
    match_source=excluded.match_source, match_score=excluded.match_score,
    match_confidence=excluded.match_confidence, r2_key=excluded.r2_key,
    content_hash=excluded.content_hash, size=excluded.size, mime=excluded.mime,
    deferred=excluded.deferred, updated_at=excluded.updated_at`;
const insertLabels = db._raw.transaction(rows => {
  const statement = db._raw.prepare(labelSql);
  const stamp = new Date().toISOString();
  for (const label of rows) {
    const ext = label.ext || extFromName(label.filename);
    statement.run(
      label.id, label.filename || '', label.nameFromFile || label.filename || '',
      label.productId ?? null, label.matchedProductName || null, label.matchSource || null,
      label.matchScore ?? null, label.matchConfidence || null,
      `labels/${label.id}.${ext}`, label.hash || null, label.size || 0, mimeFor(ext),
      label.deferred ? 1 : 0, label.uploadedAt || stamp, stamp
    );
  }
});
for (let i = 0; i < labels.length; i += 200) insertLabels(labels.slice(i, i + 200));
console.log('[backup] 標籤完成（檔案本體不在 JSON 裡，之後可用 import-from-cloud 或重新上傳補齊）');

// 讓手機第一次連線就會重抓
const setMeta = db._raw.prepare(`INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
const stamp = new Date().toISOString();
setMeta.run('products_revision', String(Date.now()), stamp);
setMeta.run('labels_revision', String(Date.now()), stamp);
setMeta.run('mime_fix_0006', '1', stamp);
setMeta.run('backup_imported_at', backup.exportedAt || stamp, stamp);

console.log('[backup] 完成。接下來：node server/index.mjs');
db.close();
