/*
 * 把 Cloudflare 上的資料整包搬到自架版（NAS）。
 *
 * 做的事：
 *   1. 抓 /api/bootstrap（商品 + 標籤）→ 寫進本機 SQLite
 *   2. 逐一下載每個標籤檔案 → 寫進本機檔案庫
 *   3. 把版本號也帶過來（避免每支手機第一次開頁又全部重抓）
 *
 * 用法：
 *   node server/import-from-cloud.mjs                 # 從正式站搬
 *   CLOUD_URL=https://xxx.pages.dev node server/import-from-cloud.mjs
 *   DATA_DIR=/data node server/import-from-cloud.mjs   # 指定資料目錄（Docker 內）
 *
 * 安全性：只「讀」雲端，不會刪或改雲端的任何資料。
 */
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createD1 } from './lib/d1.mjs';
import { createR2 } from './lib/r2.mjs';

const here = resolve(fileURLToPath(import.meta.url), '..');
const REPO_ROOT = resolve(here, '..');
const CLOUD_URL = (process.env.CLOUD_URL || 'https://product-label-app.pages.dev').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || join(here, 'data');

await mkdir(DATA_DIR, { recursive: true });
const db = createD1(join(DATA_DIR, 'labels.sqlite'));
const r2 = createR2(join(DATA_DIR, 'files'));

// schema

const schemaText = await (await import('node:fs/promises')).readFile(join(REPO_ROOT, 'schema.sql'), 'utf8');
for (const statement of schemaText.split(';').map(s => s.replace(/--[^\n]*/g, '').trim()).filter(Boolean)) {
  db._raw.exec(statement);
}

const extFromName = name => {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return match ? match[1].toLowerCase() : 'pdf';
};

console.log(`[import] 來源：${CLOUD_URL}`);
console.log(`[import] 目的地：${DATA_DIR}`);

const bootstrapRes = await fetch(`${CLOUD_URL}/api/bootstrap`);
if (!bootstrapRes.ok) throw new Error(`讀取 bootstrap 失敗：HTTP ${bootstrapRes.status}`);
const boot = await bootstrapRes.json();
const products = boot.products || [];
const labels = boot.labels || [];
console.log(`[import] 雲端有 ${products.length} 個商品、${labels.length} 個標籤`);

/* ---- 商品（一次 500 筆，用交易） ---- */
const productSql = `INSERT INTO products (id, name, barcode, barcode2, label_id, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET name=excluded.name, barcode=excluded.barcode,
    barcode2=excluded.barcode2, updated_at=excluded.updated_at`;
let imported = 0;
for (let i = 0; i < products.length; i += 500) {
  const slice = products.slice(i, i + 500);
  db._raw.transaction(() => {
    const statement = db._raw.prepare(productSql);
    for (const product of slice) {
      statement.run(product.id, product.name, product.barcode || '', product.barcode2 || '',
        product.labelId ?? null, product.updatedAt || new Date().toISOString());
    }
  })();
  imported += slice.length;
  if (imported % 5000 === 0 || imported === products.length) console.log(`[import] 商品 ${imported}/${products.length}`);
}

/* ---- 標籤 + 檔案 ---- */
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

let files = 0;
for (const label of labels) {
  const ext = extFromName(label.filename);
  const r2Key = `labels/${label.id}.${ext}`;
  let size = label.size || 0;

  try {
    const fileRes = await fetch(`${CLOUD_URL}/api/labels/${encodeURIComponent(label.id)}/file`);
    if (fileRes.ok) {
      const buffer = Buffer.from(await fileRes.arrayBuffer());
      size = buffer.length;
      await r2.put(r2Key, buffer, {
        httpMetadata: { contentType: label.mime || 'application/octet-stream' },
        customMetadata: { filename: label.filename || '', hash: label.hash || '', ext }
      });
      files += 1;
    } else {
      console.warn(`[import] 取不到檔案 ${label.id}（HTTP ${fileRes.status}），先只搬資料列`);
    }
  } catch (err) {
    console.warn(`[import] 下載失敗 ${label.id}：${err.message}`);
  }

  db._raw.prepare(labelSql).run(
    label.id, label.filename || '', label.nameFromFile || label.filename || '', label.productId ?? null,
    label.matchedProductName || null, label.matchSource || null, label.matchScore ?? null,
    label.matchConfidence || null, label.matchGap ?? null, label.matchWhy || null, r2Key,
    label.hash || null, size, label.mime || null, label.deferred ? 1 : 0,
    label.uploadedAt || new Date().toISOString(), label.updatedAt || new Date().toISOString()
  );
}
console.log(`[import] 標籤 ${labels.length} 筆，已下載檔案 ${files} 個`);

/* ---- 版本號 ---- */
const setMeta = db._raw.prepare(`INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
const stamp = new Date().toISOString();
setMeta.run('products_revision', String(boot.productsRevision || '0'), stamp);
setMeta.run('labels_revision', String(boot.labelsRevision || '0'), stamp);
setMeta.run('mime_fix_0006', '1', stamp);

console.log('[import] 完成。接下來：node server/index.mjs（或 docker compose up -d）');
db.close();
