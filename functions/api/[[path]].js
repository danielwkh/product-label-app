/*
 * Cloudflare Pages Functions — 商品標籤助手 API
 *
 * 與舊版的主要差異（資料不會被刪除）：
 *
 * 1. POST /api/products/bulk 預設為「合併」。舊版每批第一次呼叫都帶 replace=true，
 *    伺服器端會先 DELETE FROM products 再寫入；只要前端拿到的商品清單是空的或
 *    只有部分（例如 Excel 只匯入一小部分），整個雲端商品表就會被清空。
 *    現在必須明確傳 { mode: "replace", confirm: "REPLACE_ALL" } 才會清空。
 *
 * 2. 新增 content_hash / size 欄位：同一份 PDF 重複上傳時直接沿用，
 *    不重寫 R2 物件，也不會在 labels 表產生重複列。
 *
 * 3. 新增 POST /api/labels/sync：批次更新配對結果。
 *    舊版前端要為 174 個標籤逐一 PATCH，慢又容易中途失敗。
 *
 * 4. /api/labels/:id/file 支援 HTTP Range，PDF.js 在手機上載入大檔更穩定。
 */

function json(data, status = 200, extraHeaders = null) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(data), { status, headers });
}

function now() {
  return new Date().toISOString();
}

function segments(url) {
  return url.pathname.split('/').filter(Boolean);
}

function labelIdFromPath(url) {
  const parts = segments(url);
  const index = parts.indexOf('labels');
  return index >= 0 ? parts[index + 1] || null : null;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

const D1_BATCH_SIZE = 50;

let schemaReady = false;
let schemaError = null;

const BUILD = 'usage-5';

const isQuotaError = message => /exceeded|free tier|row read|daily|1101|quota/i.test(String(message || ''));

async function ensureMetaTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
  )`).run();
}

/** 讀取少數幾筆 meta 資料（每次只讀 1~3 列，避免全表掃描） */
async function readMeta(env, keys) {
  const placeholders = keys.map(() => '?').join(',');
  const rows = await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN (${placeholders})`).bind(...keys).all();
  const out = {};
  for (const row of rows.results || []) out[row.key] = row.value;
  return out;
}

/** 內容變動時把 revision 往上加，前端就能用「4 列讀取」判斷是否需要重抓 */
async function bumpRevision(env, key) {
  // 版本號只是「省讀取」的優化：即使寫不進去，資料本身仍然正確，
  // 不要因此讓商品/標籤的寫入失敗。
  try {
    const timestamp = now();
    await env.DB.prepare(`INSERT INTO meta (key, value, updated_at) VALUES (?, '1', ?)
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at`)
      .bind(key, timestamp).run();
    return true;
  } catch (err) {
    schemaError = String((err && err.message) || err);
    console.warn('bumpRevision failed', key, schemaError);
    return false;
  }
}

/**
 * 只做「新增欄位 / 新增索引」的自動遷移，不會刪除或改寫任何既有資料。
 * 這樣就算忘記先跑 migrations，部署後第一次請求也會自動補上欄位。
 */
async function ensureSchema(env) {
  if (schemaReady || !env.DB) return;
  try {
    const info = await env.DB.prepare("PRAGMA table_info('labels')").all();
    const columns = new Set((info.results || []).map(row => row.name));
    if (!columns.has('content_hash')) {
      await env.DB.prepare('ALTER TABLE labels ADD COLUMN content_hash TEXT').run();
    }
    if (!columns.has('size')) {
      await env.DB.prepare('ALTER TABLE labels ADD COLUMN size INTEGER DEFAULT 0').run();
    }
    if (!columns.has('deferred')) {
      // 「稍後處理」：商品資料庫還沒有這個商品時，先把標籤壓到清單最後面
      await env.DB.prepare('ALTER TABLE labels ADD COLUMN deferred INTEGER DEFAULT 0').run();
    }
    if (!columns.has('mime')) {
      // 支援 PDF 以外的檔案（例如 WePrint 用的 .wdfx）：記錄真正的 Content-Type
      await env.DB.prepare("ALTER TABLE labels ADD COLUMN mime TEXT DEFAULT 'application/pdf'").run();
    }
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_labels_content_hash ON labels(content_hash)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_labels_uploaded ON labels(uploaded_at)').run();
    await ensureMetaTable(env);
    // 一次性資料修正（對應 migrations/0006）：早期 .wdfx 的 mime 被存成 application/pdf，
    // 手機就會把它當 PDF 下載、微打也打不開。只改 mime 欄位，不動檔案、不動配對。
    // 用 meta 旗標確保只跑一次；額度用完時會失敗，等額度恢復後第一次請求會自動補做。
    try {
      const flag = await readMeta(env, ['mime_fix_0006']);
      if (flag.mime_fix_0006 !== '1') {
        await env.DB.prepare(`UPDATE labels SET mime = 'application/octet-stream'
          WHERE filename IS NOT NULL AND lower(filename) NOT LIKE '%.pdf'
            AND (mime IS NULL OR mime <> 'application/octet-stream')`).run();
        await env.DB.prepare(`UPDATE labels SET mime = 'application/pdf'
          WHERE filename IS NOT NULL AND lower(filename) LIKE '%.pdf'
            AND (mime IS NULL OR mime <> 'application/pdf')`).run();
        await env.DB.prepare(`INSERT INTO meta (key, value, updated_at) VALUES ('mime_fix_0006', '1', ?)
          ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`)
          .bind(now()).run();
      }
    } catch (err) {
      // 不影響主流程（讀檔的端點已經改用副檔名判斷類型），下次啟動再試
      console.warn('mime fix 0006 skipped', String((err && err.message) || err));
    }
    schemaReady = true;
    schemaError = null;
  } catch (err) {
    schemaError = String((err && err.message) || err);
    console.warn('ensureSchema failed', schemaError);
  }
}

/**
 * D1 免費額度用完（或資料庫暫時不可用）的錯誤判斷。
 * 這種情況不該讓整個 App 不能用：快取還在，就繼續用快取服務（唯讀）。
 */
function isQuotaOrDbError(err) {
  const msg = String((err && err.message) || err || '');
  return /exceeded D1|daily row read|daily row write|daily storage|D1_ERROR/i.test(msg);
}

/**
 * 額度用完後，60 秒內不要再打 D1：
 * 每次失敗的 D1 往返要 0.5 秒左右，額度用完的那天每個請求都會被拖慢，
 * 而且再試也不會成功。用 WeakMap 綁在「這個 DB binding」上（測試可以各自獨立）。
 */
const QUOTA_BACKOFF_MS = 60 * 1000;
const quotaTrips = new WeakMap();

function quotaTripped(env) {
  const at = env && env.DB ? quotaTrips.get(env.DB) : 0;
  return Boolean(at) && Date.now() - at < QUOTA_BACKOFF_MS;
}

function tripQuota(env, err) {
  if (env && env.DB && isQuotaOrDbError(err)) quotaTrips.set(env.DB, Date.now());
}

/** readMeta 的安全版：額度剛用完就直接走降級，不再等 D1 失敗 */
async function readMetaSafe(env, keys) {
  if (quotaTripped(env)) return { meta: null, error: new Error('D1_ERROR: daily row read limit (backoff)') };
  try {
    return { meta: await readMeta(env, keys), error: null };
  } catch (err) {
    tripQuota(env, err);
    return { meta: null, error: err };
  }
}

/**
 * 用量統計（只寫 R2，完全不碰 D1）。
 * 目的：下一次「D1 免費額度又被燒完」時，能直接看到是哪個端點、哪個小時、讀了幾列。
 *
 * 設計（省 R2 操作、也不拖慢使用者）：
 *   1. 先在記憶體累加（每個 isolate 一份），每 8 次請求或隔 15 秒才寫一次 R2
 *   2. 寫入的是「每小時一份彙總」stats/hours/<YYYY-MM-DDTHH>.json（讀-改-寫）
 *      ⇒ 一小時只有 1 個物件，查詢時 24 小時只要讀 24 次，不會像逐筆記錄那樣慢到不能用
 *   3. 併發時偶爾會少算幾筆（診斷用途，不打緊），但絕不影響主要回應
 */
const USAGE_PREFIX = 'stats/hours/';

function usagePathOf(pathname) {
  // 已知的動作名稱保留原樣，其他才當成 id（否則 /api/products/bulk 會被誤記成 /api/products/:id）
  const known = new Set(['bulk', 'delete', 'sync', 'file', 'usage', 'health', 'meta', 'bootstrap', 'labels', 'products']);
  return pathname
    .split('/')
    .map((seg, i, arr) => (i > 1 && arr[1] === 'api' && seg && !known.has(seg) && !/^\d+$/.test(seg) ? ':id' : seg))
    .join('/');
}

const usageStates = new WeakMap();

function usageState(env) {
  let st = usageStates.get(env.LABELS);
  if (!st) {
    st = { byPath: new Map(), byUa: new Map(), count: 0, since: Date.now() };
    usageStates.set(env.LABELS, st);
  }
  return st;
}

const usageFlushing = new WeakMap();

async function flushUsage(env) {
  if (!env.LABELS) return;
  if (usageFlushing.get(env.LABELS)) return;   // 已經有一輪在寫，等其他請求累加完再一次寫
  const st = usageState(env);
  if (!st.count) return;
  usageFlushing.set(env.LABELS, true);
  try {
    await flushUsageOnce(env, st);
  } finally {
    usageFlushing.delete(env.LABELS);
  }
}

async function flushUsageOnce(env, st) {
  const pending = { paths: [...st.byPath.values()], uas: [...st.byUa.values()] };
  st.byPath = new Map();
  st.byUa = new Map();
  st.count = 0;
  st.since = Date.now();

  const hours = new Set(pending.paths.map(row => row.hour));
  for (const hour of hours) {
    const key = `${USAGE_PREFIX}${hour}.json`;
    try {
      const existing = await env.LABELS.get(key);
      const data = existing
        ? JSON.parse(await existing.text())
        : { hour, byPath: [], byUa: [], savedAt: null };
      const pathIndex = new Map((data.byPath || []).map(row => [row.path, row]));
      for (const row of pending.paths.filter(r => r.hour === hour)) {
        const cur = pathIndex.get(row.path) || { path: row.path, requests: 0, rowsRead: 0, rowsWritten: 0, degraded: 0 };
        cur.requests += row.requests;
        cur.rowsRead += row.rowsRead;
        cur.rowsWritten += row.rowsWritten;
        cur.degraded += row.degraded;
        pathIndex.set(row.path, cur);
      }
      const uaIndex = new Map((data.byUa || []).map(row => [row.ua, row]));
      for (const row of pending.uas.filter(r => r.hour === hour)) {
        const cur = uaIndex.get(row.ua) || { ua: row.ua, requests: 0, rowsRead: 0 };
        cur.requests += row.requests;
        cur.rowsRead += row.rowsRead;
        uaIndex.set(row.ua, cur);
      }
      const payload = {
        hour,
        savedAt: new Date().toISOString(),
        byPath: [...pathIndex.values()],
        byUa: [...uaIndex.values()]
      };
      await env.LABELS.put(key, JSON.stringify(payload), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' }
      });
    } catch (err) {
      console.warn('flushUsage failed', hour, String((err && err.message) || err));
    }
  }
}

/** 記錄一次請求（累加在記憶體，滿了才寫 R2） */
function recordUsage(env, request, info) {
  if (!env.LABELS) return Promise.resolve();
  const st = usageState(env);
  const hour = new Date().toISOString().slice(0, 13);
  const key = `${hour}|${info.path}`;
  const row = st.byPath.get(key) || { hour, path: info.path, requests: 0, rowsRead: 0, rowsWritten: 0, degraded: 0 };
  row.requests += 1;
  row.rowsRead += info.rowsRead || 0;
  row.rowsWritten += info.rowsWritten || 0;
  if (info.degraded) row.degraded += 1;
  st.byPath.set(key, row);

  const ua = (request.headers.get('user-agent') || '(unknown)').slice(0, 70);
  const ukey = `${hour}|${ua}`;
  const u = st.byUa.get(ukey) || { hour, ua, requests: 0, rowsRead: 0 };
  u.requests += 1;
  u.rowsRead += info.rowsRead || 0;
  st.byUa.set(ukey, u);

  st.count += 1;
  // 每小時一份彙總、而且每次請求都送出去（背景執行不影響回應）：
  // 免費方案的 isolate 隨時會被回收，留在記憶體裡的量很容易掉，
  // 「少算」就失去診斷價值，所以寧可多花 1 次 R2 讀寫。
  return flushUsage(env);
}

/** 讀回最近 N 小時的用量，彙總成「端點 / 小時 / 來源」三種視角 */
async function readUsage(env, hours = 24, { keepHours = 168 } = {}) {
  if (!env.LABELS) return { enabled: false };
  await flushUsage(env);   // 先把這個 isolate 還沒寫出去的量補上
  const nowMs = Date.now();
  const wanted = new Set();
  for (let i = 0; i < Math.min(Math.max(hours, 1), 72); i += 1) {
    wanted.add(new Date(nowMs - i * 3600 * 1000).toISOString().slice(0, 13));
  }
  const totals = { requests: 0, rowsRead: 0, rowsWritten: 0, degraded: 0 };
  const byPath = new Map();
  const byHour = new Map();
  const byUa = new Map();

  const listed = await env.LABELS.list({ prefix: USAGE_PREFIX, limit: 1000 }).catch(() => null);
  const keys = ((listed && listed.objects) || [])
    .map(item => item.key)
    .filter(key => wanted.has(key.slice(USAGE_PREFIX.length, USAGE_PREFIX.length + 13)));

  const docs = await Promise.all(keys.map(async key => {
    try {
      const object = await env.LABELS.get(key);
      return object ? JSON.parse(await object.text()) : null;
    } catch { return null; }
  }));

  for (const doc of docs) {
    if (!doc) continue;
    const hour = doc.hour;
    const h = byHour.get(hour) || { hour, requests: 0, rowsRead: 0, rowsWritten: 0 };
    for (const row of doc.byPath || []) {
      totals.requests += row.requests || 0;
      totals.rowsRead += row.rowsRead || 0;
      totals.rowsWritten += row.rowsWritten || 0;
      totals.degraded += row.degraded || 0;
      const p = byPath.get(row.path) || { path: row.path, requests: 0, rowsRead: 0, rowsWritten: 0, degraded: 0 };
      p.requests += row.requests || 0;
      p.rowsRead += row.rowsRead || 0;
      p.rowsWritten += row.rowsWritten || 0;
      p.degraded += row.degraded || 0;
      byPath.set(row.path, p);
      h.requests += row.requests || 0;
      h.rowsRead += row.rowsRead || 0;
      h.rowsWritten += row.rowsWritten || 0;
    }
    byHour.set(hour, h);
    for (const row of doc.byUa || []) {
      const u = byUa.get(row.ua) || { ua: row.ua, requests: 0, rowsRead: 0 };
      u.requests += row.requests || 0;
      u.rowsRead += row.rowsRead || 0;
      byUa.set(row.ua, u);
    }
  }

  // 順手清掉舊統計（避免 R2 一直長大）
  try {
    const cutoff = new Date(nowMs - keepHours * 3600 * 1000).toISOString().slice(0, 13);
    let pruned = 0;
    for (const item of (listed && listed.objects) || []) {
      const hour = item.key.slice(USAGE_PREFIX.length, USAGE_PREFIX.length + 13);
      if (hour && hour < cutoff && pruned < 300) {
        await env.LABELS.delete(item.key).catch(() => {});
        pruned += 1;
      }
    }
  } catch { /* 清理失敗不影響統計 */ }

  const sortByRead = list => list.sort((a, b) => b.rowsRead - a.rowsRead || b.requests - a.requests);
  return {
    enabled: true,
    hours,
    scannedObjects: keys.length,
    totals,
    byPath: sortByRead([...byPath.values()]),
    byHour: [...byHour.values()].sort((a, b) => (a.hour < b.hour ? 1 : -1)),
    topSources: sortByRead([...byUa.values()]).slice(0, 5)
  };
}

/*
 * 大表快取（R2）：把「整個商品表 / 標籤表」的查詢結果存成一份 JSON，
 * 用 revision 驗證是否還新鮮。這樣就算邊緣快取失效、換了資料中心，
 * 也只花 1 次 R2 讀取，而不是 22,481 次 D1 列讀取。
 * 沒有 R2 binding 時自動退回直接查 D1（功能不受影響，只是比較貴）。
 */
const PRODUCTS_CACHE_KEY = 'cache/products.json';
const LABELS_CACHE_KEY = 'cache/labels.json';

async function readTableCache(env, key, expectedRevision, options = {}) {
  if (!env.LABELS) return null;
  try {
    const object = await env.LABELS.get(key);
    if (!object) return null;
    const parsed = JSON.parse(await object.text());
    // anyRevision：D1 額度用完時無法確認版本，寧可給「最後一份」也不要整個不能用
    if (!options.anyRevision && String(parsed.revision) !== String(expectedRevision)) return null;
    return Array.isArray(parsed.rows) ? parsed.rows : null;
  } catch (err) {
    console.warn('readTableCache failed', key, String((err && err.message) || err));
    return null;
  }
}

/**
 * 寫回 R2 快取。
 * ⚠️ 一定要 await：先前用 context.waitUntil() 在正式環境「看起來有寫、其實沒寫成」，
 *    結果 /api/health 的 cache.products.exists 一直是 false ——
 *    等於每次開頁都真的掃了 22,481 列，免費額度就是這樣燒完的。
 * 這裡改成同步等待；只有「快取沒有、真的掃了一次 D1」的路徑才會付出這個延遲。
 */
async function writeTableCache(env, key, revision, rows) {
  if (!env.LABELS) return false;
  try {
    const stamp = now();
    await env.LABELS.put(key, JSON.stringify({ revision: String(revision), rows, savedAt: stamp }), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      // revision 也放進 metadata：健康檢查只要 head() 就知道快取新不新，不必下載 3MB
      customMetadata: { revision: String(revision), rows: String(rows.length), savedAt: stamp }
    });
    return true;
  } catch (err) {
    console.warn('writeTableCache failed', key, String((err && err.message) || err));
    return false;
  }
}

const PRODUCTS_SQL = 'SELECT id, name, barcode, barcode2, label_id AS labelId, updated_at AS updatedAt FROM products ORDER BY id';
const LABELS_SQL = `SELECT id, filename, name_from_file AS nameFromFile, product_id AS productId,
        matched_product_name AS matchedProductName, match_source AS matchSource, match_score AS matchScore,
        match_confidence AS matchConfidence, match_gap AS matchGap, match_why AS matchWhy,
        content_hash AS hash, size, mime, deferred, uploaded_at AS uploadedAt, updated_at AS updatedAt
      FROM labels ORDER BY uploaded_at`;

/** 讀商品表：先看 R2 快取，沒有才真的掃 D1（掃完順手寫回快取） */
async function loadProducts(env, revision, stats, options = {}) {
  const cached = await readTableCache(env, PRODUCTS_CACHE_KEY, revision, options);
  if (cached) {
    if (stats) stats.fromCache.push('products');
    return cached;
  }
  const result = await env.DB.prepare(PRODUCTS_SQL).all();
  const rows = result.results || [];
  if (stats) stats.rowsRead += Number((result.meta && result.meta.rows_read) || rows.length);
  await writeTableCache(env, PRODUCTS_CACHE_KEY, revision, rows);
  return rows;
}

/** 讀標籤表：同上 */
async function loadLabels(env, revision, stats, options = {}) {
  const cached = await readTableCache(env, LABELS_CACHE_KEY, revision, options);
  if (cached) {
    if (stats) stats.fromCache.push('labels');
    return cached;
  }
  const result = await env.DB.prepare(LABELS_SQL).all();
  const rows = result.results || [];
  if (stats) stats.rowsRead += Number((result.meta && result.meta.rows_read) || rows.length);
  await writeTableCache(env, LABELS_CACHE_KEY, revision, rows);
  return rows;
}

/** 診斷用：快取物件是否存在、裡面記的 revision 是多少（只用 R2 head，不碰 D1） */
async function cacheStatus(env, expectedProductsRev, expectedLabelsRev) {
  const out = {};
  const inspect = async (key, expected, name) => {
    if (!env.LABELS) { out[name] = { exists: false, reason: 'no-r2-binding' }; return; }
    try {
      const head = await env.LABELS.head(key);
      if (!head) { out[name] = { exists: false }; return; }
      const meta = head.customMetadata || {};
      out[name] = {
        exists: true,
        revision: meta.revision || null,
        rows: meta.rows || null,
        match: expected == null ? null : String(meta.revision) === String(expected)
      };
    } catch (err) {
      out[name] = { exists: false, error: String((err && err.message) || err) };
    }
  };
  await inspect(PRODUCTS_CACHE_KEY, expectedProductsRev, 'products');
  await inspect(LABELS_CACHE_KEY, expectedLabelsRev, 'labels');
  return out;
}

/* --------------------------------------------------------------- GET */

async function handleGet({ request, env, context }) {
  const url = new URL(request.url);

  if (url.pathname.endsWith('/api/health')) {
    // 注意：這裡刻意不用 COUNT(*)（會全表掃描，22,481 列的商品表每次要燒 22,481 次 row read）。
    // 只讀 revision 這種單列資料，成本固定。
    const out = { ok: true, build: BUILD, d1: Boolean(env.DB), r2: Boolean(env.LABELS), time: now() };
    if (env.DB) {
      try {
        await ensureSchema(env);
        await ensureSchema(env);
        const meta = await readMeta(env, ['products_revision', 'labels_revision', 'mime_fix_0006']);
        out.cache = await cacheStatus(env, meta.products_revision || '0', meta.labels_revision || '0');
        out.productsRevision = meta.products_revision || '0';
        out.labelsRevision = meta.labels_revision || '0';
        out.metaTable = Boolean(meta.products_revision);
        // 舊資料 mime 是否已修正（migrations/0006）：done / pending
        out.mimeFix = meta.mime_fix_0006 === '1' ? 'done' : 'pending';
      } catch (err) {
        // 分兩種情況：
        //   1) 只是 meta 表還沒建立（例如額度不足導致 DDL 失敗）→ 服務仍可用，bootstrap 照常
        //   2) D1 完全讀不到（額度用完 / 逾時）→ 要誠實回報 ok:false，避免又被誤判成「沒啟用」
        out.metaTable = false;
        out.schemaError = schemaError || String((err && err.message) || err);
        out.cache = await cacheStatus(env, null, null);   // revision 未知，只看有沒有物件
        if (isQuotaError(out.schemaError)) {
          out.ok = false;
          out.error = out.schemaError;
        }
        console.warn('health: readMeta failed', out.schemaError);
      }
    }
    return json(out, out.ok ? 200 : 500);
  }

  if (!env.DB) return json({ error: 'D1 binding DB is not configured' }, 503);

  /* 便宜版本檢查：只回 revision，前端據此決定是否要抓全量 bootstrap */
  if (url.pathname.endsWith('/api/meta')) {
    await ensureSchema(env);
    let meta = null;
    let degraded = false;
    try {
      meta = await readMeta(env, ['products_revision', 'labels_revision']);
    } catch (err) {
      degraded = true;
      schemaError = String((err && err.message) || err);
    }
    return new Response(JSON.stringify({
      cloud: true,
      degraded,
      schemaError: degraded ? schemaError : undefined,
      productsRevision: meta ? (meta.products_revision || '0') : null,
      labelsRevision: meta ? (meta.labels_revision || '0') : null,
      revision: meta ? `${meta.products_revision || '0'}.${meta.labels_revision || '0'}` : null
    }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-d1-rows-read': '2'
      }
    });
  }

  /* 只取標籤清單：先看 R2 快取（用 labels_revision 驗證），沒有才掃 D1 */
  if (url.pathname.endsWith('/api/labels')) {
    const stats = { rowsRead: 1, fromCache: [] };   // readMeta 本身讀 1 列
    let labelsRev = '0';
    let degraded = false;
    const labelMeta = await readMetaSafe(env, ['labels_revision']);
    if (labelMeta.error) {
      if (!isQuotaOrDbError(labelMeta.error)) throw labelMeta.error;
      degraded = true;   // 額度用完／D1 掛掉：版本不明，但快取可以用
    } else {
      labelsRev = String(labelMeta.meta.labels_revision || '0');
    }
    const labels = await loadLabels(env, labelsRev, stats, { anyRevision: degraded });
    return new Response(JSON.stringify({ labels, cloud: true, degraded, labelsRevision: labelsRev }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-table-cache': degraded ? 'stale-fallback' : 'revision-verified',
        'x-d1-rows-read': String(degraded ? 0 : stats.rowsRead),
        'x-cache-hit': stats.fromCache.join(',') || 'none',
        'x-degraded': degraded ? '1' : '0'
      }
    });
  }

  if (url.pathname.endsWith('/api/bootstrap')) {
    await ensureSchema(env);

    // 以 revision 當 ETag / 邊緣快取 key：
    //   同一個 revision 只會真的查一次 D1，其他請求由 Cloudflare 邊緣直接回應
    const requestedRevision = url.searchParams.get('rev');
    const ifNoneMatch = request.headers.get('if-none-match');
    let meta = null;
    let degraded = false;
    const bootMeta = await readMetaSafe(env, ['products_revision', 'labels_revision']);
    if (bootMeta.error) {
      if (!isQuotaOrDbError(bootMeta.error)) throw bootMeta.error;
      degraded = true;   // 額度用完／D1 掛掉：改由「最後一份快取」服務，App 至少能繼續看
    } else {
      meta = bootMeta.meta;
    }
    const revisionParts = {
      products: String((meta && meta.products_revision) || '0'),
      labels: String((meta && meta.labels_revision) || '0')
    };
    let revision = requestedRevision || `${revisionParts.products}.${revisionParts.labels}`;
    const etag = `W/"bootstrap-${revision}"`;
    if (ifNoneMatch && ifNoneMatch === etag) {
      return new Response(null, { status: 304, headers: { etag, 'cache-control': 'public, max-age=60' } });
    }

    const edgeCache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const cacheKey = edgeCache ? new Request(`${url.origin}/api/bootstrap?rev=${encodeURIComponent(revision)}`, { method: 'GET' }) : null;
    if (edgeCache && cacheKey) {
      try {
        const hit = await edgeCache.match(cacheKey);
        if (hit) return hit;
      } catch { /* 快取不可用就照常查詢 */ }
    }

    // 兩張大表都先看 R2 快取：換了資料中心 / 快取過期時，只花 R2 讀取，
    // 不會再掃 22,481 列商品把 D1 每日額度燒掉。
    const stats = { rowsRead: 2, fromCache: [] };   // readMeta 讀 2 列（商品/標籤版本）
    const products = await loadProducts(env, revisionParts.products, stats, { anyRevision: degraded });
    const labels = await loadLabels(env, revisionParts.labels, stats, { anyRevision: degraded });
    if (degraded && (!products.length || !labels.length)) {
      // 連快取都沒有 → 誠實回報，不要讓前端以為拿到空資料（會被當成「全部刪除」）
      return json({
        cloud: true,
        degraded: true,
        error: 'D1 今日額度用完，且 R2 快取不存在；請等額度重置或升級方案',
        products: null,
        labels: null
      }, 503);
    }
    const payload = {
      products,
      labels,
      cloud: true,
      degraded,
      stale: degraded,
      version: 2,
      revision,
      productsRevision: revisionParts.products,
      labelsRevision: revisionParts.labels
    };
    const response = new Response(JSON.stringify(payload), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=60',
        'x-data-revision': revision,
        'x-d1-rows-read': String(degraded ? 0 : stats.rowsRead),
        'x-cache-hit': stats.fromCache.join(',') || 'none',
        'x-degraded': degraded ? '1' : '0',
        etag
      }
    });
    if (edgeCache && cacheKey && !degraded) {
      try {
        context.waitUntil(edgeCache.put(cacheKey, response.clone()));
      } catch { /* ignore */ }
    }
    return response;
  }

  if (url.pathname.includes('/api/labels/') && url.pathname.endsWith('/file')) {
    if (!env.LABELS) return json({ error: 'R2 binding LABELS is not configured' }, 503);
    const id = labelIdFromPath(url);
    if (!id) return json({ error: 'Label id is required' }, 400);
    let row = null;
    let d1Error = null;
    if (!quotaTripped(env)) {
      try {
        row = await env.DB.prepare('SELECT r2_key, filename, mime FROM labels WHERE id = ?').bind(id).first();
      } catch (err) {
        // 額度用完／D1 掛掉 → 還是要能預覽：改從 R2 用 key 前綴找檔案本體
        tripQuota(env, err);
        d1Error = err;
      }
    } else {
      d1Error = new Error('D1_ERROR: quota exhausted (backoff)');
    }
    if (!row || !row.r2_key) {
      const listed = await env.LABELS.list({ prefix: `labels/${id}.`, limit: 1 }).catch(() => null);
      const found = listed && listed.objects && listed.objects[0];
      if (!found) {
        if (d1Error && !isQuotaOrDbError(d1Error)) throw d1Error;
        return json({ error: 'Label not found' }, 404);
      }
      row = {
        r2_key: found.key,
        filename: url.searchParams.get('filename') || found.key.split('/').pop(),
        mime: ''
      };
    }

    // ⚠️ 類型一律以「檔名副檔名」為準：
    //    早期 .wdfx 被存成 mime=application/pdf，手機下載會變成 PDF 或打不開，
    //    所以這裡修正（不再信任資料表裡的 mime，除非檔名真的是 .pdf）。
    const filename = row.filename || 'label.pdf';
    const hasExt = filename.includes('.');
    const ext = hasExt ? filename.split('.').pop().toLowerCase() : '';
    const pdfFile = ext === 'pdf' || (!hasExt && (row.mime || '').includes('pdf'));
    const storedMime = pdfFile
      ? 'application/pdf'
      : /^(png|jpe?g|webp|gif)$/.test(ext)
        ? `image/${ext.replace('jpg', 'jpeg')}`
        : 'application/octet-stream';
    const wantsDownload = url.searchParams.get('download') === '1';
    const rangeHeader = request.headers.get('range');
    const headers = new Headers();
    headers.set('content-type', storedMime);
    headers.set('accept-ranges', 'bytes');
    // 副檔名一定要保留，否則 Android / WePrint 認不出檔案類型
    headers.set('content-disposition',
      `${wantsDownload || !pdfFile ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}; filename="${encodeURIComponent(filename)}"`);
    headers.set('cache-control', 'private, max-age=3600');

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const endRaw = match[2] ? Number(match[2]) : null;
        const object = await env.LABELS.get(row.r2_key, { range: endRaw == null ? { offset: start } : { offset: start, length: endRaw - start + 1 } });
        if (!object) return json({ error: 'PDF object not found' }, 404);
        const total = object.size;
        const offset = object.range ? object.range.offset || 0 : start;
        const length = object.range && object.range.length != null ? object.range.length : Math.max(0, total - offset);
        headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${total}`);
        headers.set('content-length', String(length));
        return new Response(object.body, { status: 206, headers });
      }
    }

    const object = await env.LABELS.get(row.r2_key);
    if (!object) return json({ error: '檔案不存在於雲端儲存（R2）' }, 404);
    const metadata = object.httpMetadata || {};
    headers.set('content-type', metadata.contentType || 'application/pdf');
    headers.set('content-length', String(object.size));
    if (object.httpEtag) headers.set('etag', object.httpEtag);
    return new Response(object.body, { headers });
  }

  return json({ error: 'Not found' }, 404);
}

/* ------------------------------------------------ 用量統計端點 + 包裝 */

function wrapWithUsage(handler) {
  return async ctx => {
    const started = Date.now();
    const response = await handler(ctx);
    try {
      const url = new URL(ctx.request.url);
      const job = recordUsage(ctx.env, ctx.request, {
        path: usagePathOf(url.pathname),
        status: response.status,
        rowsRead: Number(response.headers.get('x-d1-rows-read') || 0),
        rowsWritten: Number(response.headers.get('x-d1-rows-written') || 0),
        degraded: response.headers.get('x-degraded') === '1',
        cache: response.headers.get('x-cache-hit') || response.headers.get('x-table-cache') || '',
        ms: Date.now() - started
      });
      // 統計只是診斷用：能背景寫就背景寫（不拖慢使用者），不能就等它寫完
      if (ctx.context && typeof ctx.context.waitUntil === 'function') ctx.context.waitUntil(job);
      else await job;
    } catch { /* 統計失敗絕不影響主要回應 */ }
    return response;
  };
}

export const onRequestPost = wrapWithUsage(async ctx => handlePost(ctx));
export const onRequestPatch = wrapWithUsage(async ctx => handlePatch(ctx));
export const onRequestDelete = wrapWithUsage(async ctx => handleDelete(ctx));

export const onRequestGet = wrapWithUsage(async ctx => {
  const url = new URL(ctx.request.url);
  if (url.pathname.endsWith('/api/usage')) {
    const hours = Number(url.searchParams.get('hours') || 24);
    const summary = await readUsage(ctx.env, Number.isFinite(hours) ? hours : 24);
    if (!summary.enabled) return json({ error: 'R2 binding LABELS is not configured' }, 503);
    return json(summary);
  }
  return handleGet(ctx);
});

/* --------------------------------------------------------------- POST */

async function handlePost({ request, env }) {
  const url = new URL(request.url);
  if (!env.DB) return json({ error: 'D1 binding DB is not configured' }, 503);

  /* 商品：合併（預設）或明確要求才整表取代 */
  if (url.pathname.endsWith('/api/products/bulk')) {
    const body = await readJson(request);
    if (!body || !Array.isArray(body.products)) return json({ error: 'products array is required' }, 400);
    const replace = body.mode === 'replace' && body.confirm === 'REPLACE_ALL';
    const rows = body.products.filter(p => p && p.name);
    const timestamp = now();
    let written = 0;

    if (replace) {
      await env.DB.prepare('DELETE FROM products').run();
    }

    await ensureSchema(env);
    for (const group of chunk(rows, D1_BATCH_SIZE)) {
      const statements = group.map(p => env.DB.prepare(`INSERT INTO products (id, name, barcode, barcode2, label_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, barcode=excluded.barcode, barcode2=excluded.barcode2,
          label_id=COALESCE(excluded.label_id, products.label_id), updated_at=excluded.updated_at`).bind(
        Number(p.id), String(p.name), String(p.barcode || ''), String(p.barcode2 || ''),
        p.labelId || null, timestamp
      ));
      await env.DB.batch(statements);
      written += statements.length;
    }
    if (written || replace) await bumpRevision(env, 'products_revision');
    return json({ ok: true, count: written, mode: replace ? 'replace' : 'merge' },
      200, { 'x-d1-rows-written': String(written) });
  }

  /* 刪除指定商品（Excel 增量匯入：只送「已從 Excel 移除」的那幾筆） */
  if (url.pathname.endsWith('/api/products/delete')) {
    await ensureSchema(env);
    const body = await readJson(request);
    const raw = body && Array.isArray(body.ids) ? body.ids : null;
    if (!raw) return json({ error: 'ids array is required' }, 400);
    const ids = raw.map(Number).filter(n => Number.isFinite(n));
    if (!ids.length) return json({ error: 'ids array is required' }, 400);
    if (ids.length > 300) return json({ error: 'too many ids in one request (max 300)' }, 400);

    const timestamp = now();
    let deletedProducts = 0;
    let unlinkedLabels = 0;
    for (const group of chunk(ids, 100)) {
      const placeholders = group.map(() => '?').join(',');
      const res = await env.DB.prepare(`DELETE FROM products WHERE id IN (${placeholders})`).bind(...group).run();
      deletedProducts += (res.meta && res.meta.changes) || 0;
      const unlink = await env.DB.prepare(`UPDATE labels SET product_id=NULL, matched_product_name=NULL,
          match_source=NULL, match_score=NULL, match_confidence=NULL, match_gap=NULL, match_why=NULL, updated_at=?
        WHERE product_id IN (${placeholders})`).bind(timestamp, ...group).run();
      unlinkedLabels += (unlink.meta && unlink.meta.changes) || 0;
    }
    if (deletedProducts || unlinkedLabels) {
      await bumpRevision(env, 'products_revision');
    }
    if (unlinkedLabels) await bumpRevision(env, 'labels_revision');
    return json({ ok: true, deletedProducts, unlinkedLabels },
      200, { 'x-d1-rows-written': String(deletedProducts + unlinkedLabels) });
  }

  /* 批次更新配對結果 */
  if (url.pathname.endsWith('/api/labels/sync')) {
    const body = await readJson(request);
    if (!body || !Array.isArray(body.labels)) return json({ error: 'labels array is required' }, 400);
    const rows = body.labels.slice(0, 300);
    const timestamp = now();
    let written = 0;

    for (const group of chunk(rows, D1_BATCH_SIZE)) {
      const statements = [];
      for (const l of group) {
        if (!l || !l.id) continue;
        statements.push(env.DB.prepare(`UPDATE labels SET product_id=?, matched_product_name=?, match_source=?,
          match_score=?, match_confidence=?, match_gap=?, match_why=?,
          name_from_file=COALESCE(?, name_from_file),
          deferred=COALESCE(?, deferred), updated_at=? WHERE id=?`).bind(
          l.productId == null ? null : Number(l.productId),
          l.matchedProductName || null,
          l.matchSource || null,
          l.matchScore == null ? null : Number(l.matchScore),
          l.matchConfidence || null,
          l.matchGap == null ? null : Number(l.matchGap),
          l.matchWhy || null,
          l.nameFromFile ? String(l.nameFromFile).slice(0, 300) : null,
          l.deferred == null ? null : (l.deferred ? 1 : 0),
          timestamp,
          String(l.id)
        ));
      }
      if (statements.length) {
        await env.DB.batch(statements);
        written += statements.length;
      }
    }

    // 商品 label_id 以「這批有配對的標籤」為準重算，不動其他商品
    const linked = rows.filter(l => l && l.id && l.productId != null);
    for (const group of chunk(linked, D1_BATCH_SIZE)) {
      const statements = group.map(l => env.DB.prepare(
        'UPDATE products SET label_id = ?, updated_at = ? WHERE id = ?'
      ).bind(String(l.id), timestamp, Number(l.productId)));
      if (statements.length) await env.DB.batch(statements);
    }
    const unlinked = rows.filter(l => l && l.id && l.productId == null);
    for (const group of chunk(unlinked, D1_BATCH_SIZE)) {
      const statements = group.map(l => env.DB.prepare(
        'UPDATE products SET label_id = NULL, updated_at = ? WHERE label_id = ?'
      ).bind(timestamp, String(l.id)));
      if (statements.length) await env.DB.batch(statements);
    }

    if (written) await bumpRevision(env, 'labels_revision');
    // 注意：這裡刻意「不」遞增 products_revision。
    // 商品與標籤的連結由 labels 表決定，前端會自己用 labels 推出 product.labelId；
    // 若在這裡遞增，使用者每配對一次，所有裝置下次開頁就要重讀 22,481 列商品，
    // 一天幾百次就會把 D1 免費額度燒光（2026-11-25 就是這樣發生的）。
    return json({ ok: true, count: written });
  }

  /* 上傳 PDF（multipart） */
  /* 清除雲端資料（危險操作：必須輸入「清除」才會執行） */
  if (url.pathname.endsWith('/api/cloud/clear')) {
    await ensureSchema(env);
    const body = await readJson(request);
    const scope = String((body && body.scope) || '');
    const confirmText = String((body && body.confirm) || '').trim();
    if (!['labels', 'products', 'all'].includes(scope)) {
      return json({ error: 'scope 必須是 labels / products / all' }, 400);
    }
    if (confirmText !== '清除') {
      return json({ error: '需要輸入「清除」兩個字才會執行' }, 400);
    }

    let deletedLabels = 0;
    let deletedObjects = 0;
    let deletedProducts = 0;

    if (scope === 'labels' || scope === 'all') {
      // 1) R2：先刪檔案（分批 list，避免一次拉太多）
      if (env.LABELS) {
        let cursor;
        do {
          const options = { prefix: 'labels/', limit: 1000 };
          if (cursor) options.cursor = cursor;
          const listed = await env.LABELS.list(options);
          const keys = (listed.objects || []).map(object => object.key);
          if (keys.length) {
            await env.LABELS.delete(keys);
            deletedObjects += keys.length;
          }
          cursor = listed.truncated ? listed.cursor : undefined;
        } while (cursor);
      }
      // 2) D1
      const labelCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM labels').first();
      deletedLabels = labelCount ? labelCount.n : 0;
      if (scope === 'labels') {
        await env.DB.prepare('UPDATE products SET label_id = NULL, updated_at = ?').bind(now()).run();
      }
      await env.DB.prepare('DELETE FROM labels').run();
    }

    if (scope === 'products' || scope === 'all') {
      const productCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM products').first();
      deletedProducts = productCount ? productCount.n : 0;
      await env.DB.prepare('DELETE FROM products').run();
    }

    await bumpRevision(env, 'labels_revision');
    await bumpRevision(env, 'products_revision');
    return json({ ok: true, scope, deletedLabels, deletedProducts, deletedObjects });
  }

  /* 批次刪除：重複標籤一次清掉，不用送幾十個 DELETE */
  if (url.pathname.endsWith('/api/labels/bulk-delete')) {
    await ensureSchema(env);
    const body = await readJson(request);
    const ids = Array.isArray(body && body.ids) ? body.ids.map(String).filter(Boolean) : [];
    if (!ids.length) return json({ error: 'ids array is required' }, 400);
    if (ids.length > 300) return json({ error: '一次最多刪除 300 筆' }, 400);

    const rows = await env.DB.prepare(
      `SELECT id, r2_key AS r2Key FROM labels WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all();
    const found = rows.results || [];
    if (env.LABELS) {
      for (const row of found) {
        if (row.r2Key) await env.LABELS.delete(row.r2Key).catch(() => {});
      }
    }
    const timestamp = now();
    const statements = [
      env.DB.prepare(`UPDATE products SET label_id = NULL, updated_at = ? WHERE label_id IN (${ids.map(() => '?').join(',')})`)
        .bind(timestamp, ...ids),
      env.DB.prepare(`DELETE FROM labels WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids)
    ];
    await env.DB.batch(statements);
    await bumpRevision(env, 'labels_revision');
    // 不遞增 products_revision：避免刪一個 PDF 就讓所有裝置重讀 22,481 列商品
    return json({ ok: true, deleted: found.length, ids: found.map(row => row.id) });
  }

  if (url.pathname.endsWith('/api/labels')) {
    await ensureSchema(env);
    if (!env.LABELS) return json({ error: 'R2 binding LABELS is not configured' }, 503);
    const form = await request.formData();
    const file = form.get('file');
    const id = String(form.get('id') || '');
    if (!(file instanceof File) || !id) return json({ error: 'id and PDF file are required' }, 400);

    const hash = String(form.get('hash') || '');
    const size = Number(form.get('size') || file.size || 0);
    const originalName = String(form.get('filename') || file.name || '');
    const ext = String(form.get('ext') || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase().slice(0, 8) || 'pdf';
    // 一律依副檔名決定 mime（表單送什麼都不信），否則 .wdfx 會被存成 PDF
    const mimeFromExt = ext === 'pdf'
      ? 'application/pdf'
      : /^(png|jpe?g|webp|gif)$/.test(ext)
        ? `image/${ext.replace('jpg', 'jpeg')}`
        : 'application/octet-stream';
    const mime = mimeFromExt;
    const key = `labels/${id}.${ext}`;

    // 同一個 id（= 內容 + 檔名 hash）且 R2 已有物件 → 不重寫
    const existing = await env.DB.prepare('SELECT id, content_hash, r2_key FROM labels WHERE id = ?').bind(id).first();
    let deduped = false;
    if (existing && existing.r2_key) {
      const head = await env.LABELS.head(existing.r2_key);
      if (head && (!hash || !existing.content_hash || existing.content_hash === hash)) {
        deduped = true;
      }
    }

    if (!deduped) {
      // 直接傳 File（Blob）給 R2：表單解析後已有實際長度，
      // 比 file.stream() 更可靠（串流沒有固定長度時 R2 會拒絕）。
      await env.LABELS.put(key, file, {
        httpMetadata: { contentType: mime },
        customMetadata: { hash: hash || '', filename: originalName, ext, mime }
      });
      // 「同一個標籤換檔案」：副檔名變了（例如 pdf → wdfx）就會是新 key，
      // 舊物件要順手刪掉，否則 R2 會留下沒人參考的孤兒檔。
      if (existing && existing.r2_key && existing.r2_key !== key) {
        await env.LABELS.delete(existing.r2_key).catch(() => {});
      }
    }

    const timestamp = now();
    const uploadedAt = String(form.get('uploadedAt') || timestamp);
    await env.DB.prepare(`INSERT INTO labels (id, filename, name_from_file, product_id, matched_product_name, match_source,
        match_score, match_confidence, match_gap, match_why, r2_key, content_hash, size, mime, uploaded_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET filename=excluded.filename, name_from_file=excluded.name_from_file,
        product_id=excluded.product_id, matched_product_name=excluded.matched_product_name, match_source=excluded.match_source,
        match_score=excluded.match_score, match_confidence=excluded.match_confidence, match_gap=excluded.match_gap,
        match_why=excluded.match_why, r2_key=excluded.r2_key, content_hash=excluded.content_hash,
        size=excluded.size, mime=excluded.mime, updated_at=excluded.updated_at`).bind(
      id,
      String(form.get('filename') || file.name),
      String(form.get('nameFromFile') || file.name),
      form.get('productId') ? Number(form.get('productId')) : null,
      form.get('matchedProductName') || null,
      form.get('matchSource') || null,
      form.get('matchScore') ? Number(form.get('matchScore')) : null,
      form.get('matchConfidence') || null,
      form.get('matchGap') ? Number(form.get('matchGap')) : null,
      form.get('matchWhy') || null,
      key,
      hash || null,
      size,
      mime,
      uploadedAt,
      timestamp
    ).run();

    await bumpRevision(env, 'labels_revision');
    const productId = form.get('productId');
    if (productId) {
      await env.DB.prepare('UPDATE products SET label_id = ?, updated_at = ? WHERE id = ?')
        .bind(id, timestamp, Number(productId)).run();
    }

    return json({ ok: true, id, deduped });
  }

  return json({ error: 'Not found' }, 404);
}

/* --------------------------------------------------------------- PATCH */

async function handlePatch({ request, env }) {
  const url = new URL(request.url);
  if (!env.DB) return json({ error: 'D1 binding DB is not configured' }, 503);
  if (!url.pathname.includes('/api/labels/')) return json({ error: 'Not found' }, 404);
  const id = labelIdFromPath(url);
  if (!id) return json({ error: 'Label id is required' }, 400);

  const body = await readJson(request);
  if (!body) return json({ error: 'JSON body is required' }, 400);

  const existing = await env.DB.prepare('SELECT * FROM labels WHERE id = ?').bind(id).first();
  if (!existing) return json({ error: 'Label not found', id }, 404);

  // 部分更新：只改 body 有帶的欄位，其他保持原值
  // （舊版一律覆寫，前端只傳 nameFromFile 時會把配對資料清空）
  const pick = (key, current) => (Object.prototype.hasOwnProperty.call(body, key) ? body[key] : current);
  const numberOrNull = value => (value == null || value === '' ? null : Number(value));
  const timestamp = now();

  const nameFromFile = pick('nameFromFile', existing.name_from_file);
  const productId = numberOrNull(pick('productId', existing.product_id));
  const matchedProductName = pick('matchedProductName', existing.matched_product_name);
  const matchSource = pick('matchSource', existing.match_source);
  const matchScore = numberOrNull(pick('matchScore', existing.match_score));
  const matchConfidence = pick('matchConfidence', existing.match_confidence);
  const matchGap = numberOrNull(pick('matchGap', existing.match_gap));
  const matchWhy = pick('matchWhy', existing.match_why);
  const deferred = Object.prototype.hasOwnProperty.call(body, 'deferred')
    ? (body.deferred ? 1 : 0)
    : (existing.deferred ? 1 : 0);

  await env.DB.prepare(`UPDATE labels SET name_from_file=?, product_id=?, matched_product_name=?, match_source=?,
      match_score=?, match_confidence=?, match_gap=?, match_why=?, deferred=?, updated_at=? WHERE id=?`).bind(
    nameFromFile == null ? null : String(nameFromFile).slice(0, 300),
    productId == null || Number.isNaN(productId) ? null : productId,
    matchedProductName || null,
    matchSource || null,
    matchScore == null || Number.isNaN(matchScore) ? null : matchScore,
    matchConfidence || null,
    matchGap == null || Number.isNaN(matchGap) ? null : matchGap,
    matchWhy || null,
    deferred,
    timestamp,
    id
  ).run();

  // 配對有變動才去改 products.label_id（省寫入）
  const productChanged = productId !== (existing.product_id == null ? null : Number(existing.product_id));
  if (productChanged) {
    await env.DB.prepare('UPDATE products SET label_id = NULL, updated_at = ? WHERE label_id = ?').bind(timestamp, id).run();
    if (productId != null) {
      await env.DB.prepare('UPDATE products SET label_id = ?, updated_at = ? WHERE id = ?')
        .bind(id, timestamp, productId).run();
    }
    // 不遞增 products_revision（見 labels/sync 的說明）
  }
  await bumpRevision(env, 'labels_revision');
  return json({ ok: true, id, nameFromFile });
}

/* --------------------------------------------------------------- DELETE */

async function handleDelete({ request, env }) {
  const url = new URL(request.url);
  if (!env.DB) return json({ error: 'D1 binding DB is not configured' }, 503);
  if (!url.pathname.includes('/api/labels/')) return json({ error: 'Not found' }, 404);
  const id = labelIdFromPath(url);
  if (!id) return json({ error: 'Label id is required' }, 400);

  const row = await env.DB.prepare('SELECT r2_key FROM labels WHERE id = ?').bind(id).first();
  if (env.LABELS && row && row.r2_key) await env.LABELS.delete(row.r2_key);
  await env.DB.prepare('UPDATE products SET label_id = NULL, updated_at = ? WHERE label_id = ?').bind(now(), id).run();
  await env.DB.prepare('DELETE FROM labels WHERE id = ?').bind(id).run();
  await bumpRevision(env, 'labels_revision');
  // 不遞增 products_revision（見 labels/sync 的說明）
  return json({ ok: true, id });
}
