/*
 * 商品標籤助手 — 主程式（ES module）
 *
 * 這個檔案只負責「畫面與使用者操作」，大量 PDF 的處理流程在：
 *   js/core/pipeline.js   每個檔案的狀態機、暫停/續傳/重試
 *   js/core/queue.js      有限並行上傳佇列
 *   js/core/match.worker.js  模糊配對（移出主執行緒）
 *   js/store/db.js        IndexedDB（metadata 與 PDF Blob 分開存放）
 *   js/store/api.js       Cloudflare Pages Functions / D1 / R2
 */

import * as db from './store/db.js';
import { createApi, ApiError } from './store/api.js';
import { createTaskQueue } from './core/queue.js';
import { createImportPipeline, STATUS } from './core/pipeline.js';
import { contentHash, makeLabelId } from './core/hash.js';
import { buildIndex, matchFileName, searchProducts } from './core/matcher.js';
import {
  normalize,
  normalizeName,
  compact,
  digits,
  barcodeTail6,
  isBarcodeQuery,
  barcodeMatchesTail,
  sizeConflict
} from './core/text.js';
import { createJobsView, formatBytes } from './ui/jobs-view.js';
import { labelKind, extFromName, stripExtension, sniffFile } from './core/filetype.js';

const $ = id => document.getElementById(id);
const api = createApi({ base: './api/' });

const state = {
  products: [],
  labels: {},
  selectedLabelIds: new Set(),
  matchFilter: 'all',
  matchQuery: '',
  matchSort: 'status',
  renderLimit: 60,
  cloudEnabled: false,
  cloudError: null,
  cloudSyncing: false,
  remoteProducts: null,        // 上次 bootstrap 的 id → {name,barcode,barcode2}，用來只同步有變動的商品
  localSnapshotWriter: null,   // 測試用注入點
  localWarning: null,
  currentMatchLabelId: null,
  editingLabelId: null,
  preview: { url: null, labelId: null, pdf: null, page: 1 },
  scanning: null,
  blobCache: new Map(),
  tombstones: {},              // 已刪除但雲端還沒確認的標籤 id → 刪除時間（防「刪了又復活」）
  pendingLabelSync: new Set(), // 改名／配對改了但雲端還沒確認的標籤 id → 下次同步補送
  scanRecent: [],              // 掃碼台「最近掃過」
  scanDeskBlob: null,          // 掃碼台已預抓的檔案（依 id）
  scanDeskPreparing: false
};

/* --------------------------------------------------------------- 小工具 */

/** 把技術錯誤翻成人話（使用者看到「API 500」根本不知道要等還是要修） */
function humanizeCloudError(message) {
  const raw = String(message || '');
  // 順序很重要：先講「真正原因」，再退回一般說法。
  if (/exceeded D1|free tier daily row read limit|row read limit/i.test(raw)) {
    return '雲端資料庫今日額度已用完（香港時間每天早上 8:00 自動重置；這不是你的操作錯誤，稍後再按一次就好）';
  }
  if (/too many.*write|rows written|daily write/i.test(raw)) {
    return '雲端今日「寫入」次數已用完（例如今天匯入了太多次 Excel）。香港時間早上 8:00 重置';
  }
  if (/D1 binding DB is not configured/i.test(raw)) return '雲端資料庫還沒設定好（D1 未綁定），請通知管理員';
  if (/R2 binding LABELS is not configured/i.test(raw)) return '雲端檔案儲存還沒設定好（R2 未綁定），請通知管理員';
  if (/not found in R2|檔案不存在於雲端儲存/i.test(raw)) return '這個標籤的檔案不在雲端儲存（可能已被刪除或只存在本機）';
  if (/quota|storage/i.test(raw) && /browser|本機/i.test(raw)) return '本機瀏覽器儲存空間不足';
  if (/network|fetch|Failed to fetch|連不上/i.test(raw)) return '連不上網路（或 Cloudflare 暫時不可用），稍後會自動補送';
  if (/401|403|unauthorized|forbidden/i.test(raw)) return '雲端拒絕了這次請求（權限或金鑰問題），請通知管理員';
  if (/\b5\d\d\b|API 500|伺服器錯誤/i.test(raw)) {
    // 伺服器沒回原因時，不要只丟一個 500 給操作員
    return '雲端暫時出錯（常見原因是今日額度用完或 Cloudflare 忙碌）。稍後再按一次「同步」；若持續出現，開 /api/health 看實際原因';
  }
  if (/\b429\b/.test(raw)) return '雲端請求太頻繁，請等一分鐘再試';
  return raw;
}

function toast(message, duration = 2600) {
  const el = $('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.remove('show'), duration);
}

function showStatus(id, message, type = '') {
  const el = $(id);
  if (!el) return;
  el.textContent = message;
  el.className = `status show${type ? ` ${type}` : ''}`;
}

function hideStatus(id) {
  const el = $(id);
  if (el) el.className = 'status';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

const nowISO = () => new Date().toISOString();

function yieldMain() {
  return new Promise(resolve => (document.hidden ? resolve() : setTimeout(resolve, 0)));
}

/* ------------------------------------------------------- 配對引擎（Worker） */

function createMatcher() {
  let worker = null;
  let workerBroken = false;
  let seq = 0;
  const waiting = new Map();
  let fallbackIndex = null;   // 只有 worker 不可用時才在主要執行緒建立（避免啟動時卡住）
  let manualIds = new Set();
  let products = [];
  let pendingIndex = false;

  function ensureFallbackIndex() {
    if (!fallbackIndex) fallbackIndex = buildIndex(products);
    return fallbackIndex;
  }

  function serialise(list) {
    return (list || []).map(p => ({
      id: p.id,
      name: p.name,
      barcode: p.barcode || '',
      barcode2: p.barcode2 || '',
      labelId: p.labelId || null
    }));
  }

  function buildWorker() {
    if (worker || workerBroken || typeof Worker === 'undefined') return worker;
    try {
      worker = new Worker(new URL('./core/match.worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = event => {
        const msg = event.data || {};
        if (msg.type === 'indexed') return;
        const pending = waiting.get(msg.reqId);
        if (!pending) return;
        waiting.delete(msg.reqId);
        if (msg.type === 'error') pending.reject(new Error(msg.error));
        else pending.resolve(msg);
      };
      worker.onerror = err => {
        console.warn('配對 worker 失效，改用主執行緒', err && err.message);
        workerBroken = true;
        for (const [, pending] of waiting) pending.reject(new Error('worker error'));
        waiting.clear();
        worker = null;
      };
      worker.postMessage({ type: 'init', products: serialise(products) });
    } catch (err) {
      console.warn('無法建立配對 worker，改用主執行緒', err);
      workerBroken = true;
      worker = null;
    }
    return worker;
  }

  function call(message, timeoutMs = 30000) {
    const w = buildWorker();
    if (!w) return Promise.reject(new Error('no worker'));
    const reqId = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(reqId);
        reject(new Error('配對 worker 逾時'));
      }, timeoutMs);
      waiting.set(reqId, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
      w.postMessage({ ...message, reqId });
    });
  }

  function inlineMatch(items) {
    const index = ensureFallbackIndex();
    return items.map(item => {
      const best = matchFileName(index, item.name, {
        manualLabelIds: manualIds,
        currentLabelId: item.labelId || null
      });
      if (!best) return { key: item.key, result: null };
      return {
        key: item.key,
        result: {
          productId: best.product.id,
          productName: best.product.name,
          score: Math.round(best.score),
          why: best.why,
          barcodeHit: best.barcodeHit,
          coverage: best.coverage,
          gap: Math.round(best.gap),
          confidence: best.confidence,
          secondBestId: best.secondBest ? best.secondBest.product.id : null,
          secondBestName: best.secondBest ? best.secondBest.product.name : null
        }
      };
    });
  }

  return {
    setProducts(list) {
      products = list || [];
      fallbackIndex = null;         // 延後建立：2 萬個商品的索引不要在啟動時卡主執行緒
      if (worker) worker.postMessage({ type: 'init', products: serialise(products) });
      else if (!workerBroken) buildWorker();
      pendingIndex = false;
    },
    setManualLabelIds(set) {
      manualIds = set || new Set();
    },
    async matchBatch(items) {
      if (!items.length) return [];
      try {
        const response = await call({ type: 'match', items, manualLabelIds: [...manualIds] });
        return response.results || [];
      } catch (err) {
        // worker 不可用時退回主執行緒，並逐批 yield，避免長時間凍結
        const out = [];
        for (let i = 0; i < items.length; i += 4) {
          out.push(...inlineMatch(items.slice(i, i + 4)));
          await yieldMain();
        }
        return out;
      }
    },
    async search(query, limit = 10) {
      try {
        const response = await call({ type: 'search', query, limit }, 10000);
        return response.items || [];
      } catch {
        return searchProducts(ensureFallbackIndex(), query, limit).map(p => ({
          id: p.id, name: p.name, barcode: p.barcode, barcode2: p.barcode2, labelId: p.labelId
        }));
      }
    },
    get debug() {
      return { worker: Boolean(worker), workerBroken, pendingIndex };
    }
  };
}

const matcher = createMatcher();

/* ------------------------------------------------------------- 匯入流程 */

const jobsView = createJobsView($('jobsCard'), {
  onPause: () => {
    pipeline.pause();
    showStatus('pdfStatus', '已暫停。可隨時按「繼續」接續，已完成的檔案不會重做。');
    toast('已暫停匯入');
  },
  onResume: () => {
    showStatus('pdfStatus', '繼續處理中…');
    pipeline.resume();
    toast('繼續匯入');
  },
  onRetry: async () => {
    const retried = await pipeline.retryFailed();
    const uploads = await pipeline.retryUploads();
    if (!retried && !uploads) {
      toast('沒有可重試的項目（重新整理後遺失的檔案需重新選擇）');
      return;
    }
    toast(`重試 ${retried} 個本機項目、${uploads} 個上傳項目`);
  },
  onClear: async () => {
    await pipeline.clearFinishedJobs();
    jobsView.reset();
    for (const job of pipeline.getJobs()) jobsView.update(job);
  }
});

const pipeline = createImportPipeline({
  store: {
    ...db,
    hasBlob: db.hasBlob,
    getBlobRecord: db.getBlobRecord,
    storageEstimate: db.storageEstimate
  },
  matcher,
  uploader: {
    enabled: () => state.cloudEnabled,
    async upload(label, file) {
      if (!state.cloudEnabled) throw Object.assign(new Error('雲端 API 尚未啟用'), { status: 503 });
      await api.uploadLabel(label, file);
      label.remote = true;
      label.uploaded = true;
    }
  },
  hooks: {
    onJob: job => jobsView.update(job),
    onSummary: summary => jobsView.summary(summary),
    onLog: message => console.info('[import]', message),
    onMode: mode => {
      if (mode === 'cloud') {
        showStatus('pdfStatus', '本機空間不足，已改用「雲端優先」：PDF 直接上傳 R2，本機只保留 metadata。', 'warn');
      }
    }
  },
  config: { concurrency: 2, matchBatchSize: 8, storageMode: 'auto' },
  contentHash,
  makeLabelId
});
pipeline.initUploadQueue(createTaskQueue);

let pdfIntakeRunning = false;
let cloudReady = null;

/* --------------------------------------------------- B：同名檔案要不要取代 */

// 這次上傳中「同名但內容不同」→ 若使用者選「取代」，舊標籤的配對先暫存在這裡，等新檔處理完再套上
const pendingReplaceMatch = new Map();

/** 找出「檔名與既有標籤相同、但內容不同」的檔案（完全相同的檔案交給既有去重邏輯） */
async function findSameNameConflicts(files) {
  // 比對「原始檔名」（不是顯示名稱）：使用者可能改過顯示名稱，
  // 但同一個檔名代表「同一張標籤的另一個版本」。
  const fileKeyOf = name => stripExtension(String(name || ''))
    .toLowerCase().replace(/[^0-9a-z\u3400-\u9fff]+/g, '');
  const byName = new Map();
  for (const label of Object.values(state.labels)) {
    const key = fileKeyOf(label.filename || label.nameFromFile || '');
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(label);
  }
  const conflicts = [];
  for (const file of files) {
    const key = fileKeyOf(file.name);
    const existing = byName.get(key);
    if (!existing || !existing.length) continue;
    const hash = await contentHash(file);
    const newId = makeLabelId(hash, file.name);
    const others = existing.filter(label => label.id !== newId);
    if (others.length) conflicts.push({ file, hash, newId, existing: others });
  }
  return conflicts;
}

/** 使用者選「取代」：先把舊標籤的配對記下來，再刪掉舊標籤（含雲端） */
async function replaceConflictsWithNewFiles(conflicts) {
  const ids = [];
  for (const conflict of conflicts) {
    const best = conflict.existing.find(label => label.matchSource === 'manual')
      || conflict.existing.find(label => label.matchedProductName)
      || null;
    if (best) {
      pendingReplaceMatch.set(conflict.newId, {
        productId: best.productId ?? null,
        matchedProductName: best.matchedProductName || null,
        matchSource: best.matchSource || null,
        matchScore: best.matchScore ?? null,
        matchConfidence: best.matchConfidence || null,
        matchGap: best.matchGap ?? null,
        matchWhy: best.matchWhy || null,
        nameFromFile: best.nameFromFile || null
      });
    }
    for (const label of conflict.existing) ids.push(label.id);
  }
  const unique = [...new Set(ids)];
  if (unique.length) await deleteLabels(unique);
  return unique.length;
}

/** 新檔處理完後，把暫存的配對套到新標籤上（配對不用重做） */
async function applyPendingReplaceMatches() {
  if (!pendingReplaceMatch.size) return 0;
  let applied = 0;
  const changed = [];
  for (const [newId, match] of [...pendingReplaceMatch.entries()]) {
    const label = state.labels[newId];
    if (!label) continue;   // 這次沒成功（例如重複略過或失敗）→ 留著下次再套
    label.productId = match.productId ?? null;
    label.matchedProductName = match.matchedProductName || null;
    label.matchSource = match.matchSource || null;
    label.matchScore = match.matchScore ?? null;
    label.matchConfidence = match.matchConfidence || null;
    label.matchGap = match.matchGap ?? null;
    label.matchWhy = match.matchWhy || null;
    if (!label.nameFromFile && match.nameFromFile) label.nameFromFile = match.nameFromFile;
    label.updatedAt = nowISO();
    try { await db.putLabel(label); } catch (err) { console.warn('[replace] 新標籤儲存失敗', err); }
    pendingReplaceMatch.delete(newId);
    changed.push(newId);
    applied += 1;
  }
  if (applied) {
    try { await markLabelDirty(changed); } catch { /* ignore */ }
    try { await syncMatchMetadata(); } catch { /* 失敗會留在待上傳 */ }
    updateStats();
    renderMatchList();
  }
  return applied;
}

async function handlePdfSelection(fileList) {
  // 不再用副檔名過濾（.wdfx 等 PDF 改名的檔案要能進來）；
  // 只排除空檔案，真正格式由 pipeline 讀檔頭判斷。
  const all = Array.from(fileList || []);
  const files = all.filter(f => f && (f.size || 0) > 0);
  if (!files.length) {
    showStatus('pdfStatus', all.length
      ? '選到的檔案都是 0 bytes（可能是 iCloud 檔案還沒下載完成），請在「檔案」App 先開啟一次再選。'
      : '沒有選到檔案。如果 .wdfx 在選檔畫面是灰色或看不到，請看下面「選不到檔案？」的說明。', 'warn');
    toast('沒有選到可處理的檔案');
    return;
  }
  // 上一批若已全部結束，先清掉進度列，讓新的批次從乾淨的清單開始
  if (!pdfIntakeRunning) {
    const previous = pipeline.summary();
    const active = (previous.counts.pending || 0) + (previous.counts.hashing || 0) + (previous.counts.saving || 0)
      + (previous.counts.matching || 0) + (previous.counts.uploading || 0) + (previous.counts.ready || 0);
    if (previous.total > 0 && active === 0) {
      await pipeline.clearFinishedJobs();
      jobsView.reset();
    }
  }
  // 0. 同名但內容不同 → 問「取代」還是「並存」
  let replaceMode = false;
  try {
    const conflicts = await findSameNameConflicts(files);
    if (conflicts.length) {
      const preview = conflicts.slice(0, 4).map(item => `・${item.file.name}`).join('\n');
      const more = conflicts.length > 4 ? `\n…還有 ${conflicts.length - 4} 個` : '';
      replaceMode = confirm(`有 ${conflicts.length} 個檔案的名稱與既有標籤相同，但內容不同：\n${preview}${more}\n\n`
        + '按「確定」＝ 用新檔取代舊標籤（保留原本的配對與名稱）\n'
        + '按「取消」＝ 兩筆都保留（舊標籤不會被動到）');
      if (replaceMode) {
        const removedCount = await replaceConflictsWithNewFiles(conflicts);
        toast(`已移除 ${removedCount} 個舊標籤，新檔處理完會自動接回配對`);
      }
    }
  } catch (err) {
    console.warn('[intake] 同名檢查失敗，照原本流程處理', err);
    replaceMode = false;
  }
  void replaceMode;

  // 1. 立即顯示總數（不等任何 I/O）
  const before = pipeline.summary();
  const { added } = await pipeline.intake(files);
  const batchJobs = pipeline.getJobs().filter(j => j.status === STATUS.PENDING);
  void before;
  showStatus('pdfStatus', `已選取 ${files.length} 個檔案${added < files.length ? `（${files.length - added} 個重複略過）` : ''}，開始本機處理…`);
  jobsView.summary(pipeline.summary());

  if (pdfIntakeRunning) {
    toast('已加入佇列，會接續處理');
    pipeline.waitUploads()
      .then(() => refreshStateFromPipeline())
      .then(() => applyPendingReplaceMatches())
      .catch(() => {});
    return;
  }
  pdfIntakeRunning = true;
  try {
    pipeline.setProducts(state.products);
    pipeline.setLabels(state.labels);
    await pipeline.decideStorageMode();
    await pipeline.start();
    const batch = new Set(batchJobs.map(j => j.id));
    const current = pipeline.getJobs().filter(j => batch.has(j.id));
    const count = status => current.filter(j => j.status === status).length;
    const failed = count(STATUS.FAILED);
    const dup = count(STATUS.DUPLICATE);
    const finished = count(STATUS.DONE) + count(STATUS.READY) + count(STATUS.UPLOADING) + count(STATUS.DUPLICATE);
    const matchedCount = current.filter(j => {
      const label = j.labelId ? state.labels[j.labelId] : null;
      return Boolean(label && label.matchedProductName);
    }).length;
    showStatus(
      'pdfStatus',
      `本批 ${current.length} 個檔案：已完成 ${finished} 個${dup ? `（${dup} 個之前已存在而略過）` : ''}、自動配對 ${matchedCount} 個${failed ? `、${failed} 個失敗（可按「重試失敗」）` : ''}。`
    );
    if (state.cloudEnabled) await pipeline.waitUploads();
    await refreshStateFromPipeline();
    await markLabelDirty(current.map(j => j.labelId).filter(Boolean));
    if (state.cloudEnabled) await syncMatchMetadata();
    // 同名取代：把舊標籤的配對接回新檔
    const carried = await applyPendingReplaceMatches();
    if (carried) toast(`已把 ${carried} 筆原本的配對接回新上傳的檔案`);
  } catch (err) {
    console.error(err);
    showStatus('pdfStatus', `處理過程發生錯誤：${err.message}`, 'error');
  } finally {
    pdfIntakeRunning = false;
    await refreshStateFromPipeline();
  }
}

async function refreshStateFromPipeline() {
  // pipeline 直接修改 state.labels 內的物件，這裡只需要重畫
  state.labels = pipeline.getLabels();
  matcher.setManualLabelIds(manualLabelIdSet());
  updateStats();
  renderMatchList();
}

function manualLabelIdSet() {
  const set = new Set();
  for (const label of Object.values(state.labels)) {
    if (label && label.matchSource === 'manual') set.add(label.id);
  }
  return set;
}

/* ------------------------------------------------------------------ 雲端 */

function mergeRemoteLabels(remoteLabels, options = {}) {
  const merged = { ...state.labels };
  let skipped = 0;
  const remoteIds = new Set();
  for (const remote of remoteLabels) {
    remoteIds.add(remote.id);
    // 已刪除但雲端還沒確認的 → 不要再拉回來（等墓碑清掉）
    if (state.tombstones && state.tombstones[remote.id]) { skipped++; continue; }
    const local = merged[remote.id];
    merged[remote.id] = {
      id: remote.id,
      filename: remote.filename,
      nameFromFile: remote.nameFromFile || remote.filename,
      hash: remote.hash || (local && local.hash) || null,
      size: remote.size || (local && local.size) || 0,
      productId: remote.productId ?? null,
      matchedProductName: remote.matchedProductName || null,
      matchSource: remote.matchSource || null,
      matchScore: remote.matchScore ?? null,
      matchConfidence: remote.matchConfidence || null,
      matchGap: remote.matchGap ?? null,
      matchWhy: remote.matchWhy || null,
      uploadedAt: remote.uploadedAt || (local && local.uploadedAt) || nowISO(),
      updatedAt: remote.updatedAt || null,
      deferred: Boolean(remote.deferred) || Boolean(local && local.deferred),
      hasLocalBlob: Boolean(local && local.hasLocalBlob),
      uploaded: true,
      remote: true
    };
  }
  // 雲端刪掉的標籤，本機也要跟著消失。
  // 以前這裡是「只新增／更新」，所以在電腦刪光之後，手機永遠還看得到那些標籤（雲端明明是空的）。
  // 規則刻意保守：只有「確實存在於雲端」的標籤才會被移除；
  //   1) 只在本機、還沒上傳的 → 保留（那是使用者還沒送出去的東西）
  //   2) 有待上傳改動（pendingLabelSync）的 → 保留
  //   3) 在自己刪除清單（tombstones）裡的 → 直接移除，不用再等雲端
  const removed = [];
  if (options.prune) {
    for (const [id, label] of Object.entries(merged)) {
      if (remoteIds.has(id)) continue;
      const inTombstone = Boolean(state.tombstones && state.tombstones[id]);
      if (!label.uploaded && !label.remote && !inTombstone) continue;
      if (state.pendingLabelSync && state.pendingLabelSync.has(id)) continue;
      removed.push(label);
      delete merged[id];
    }
  }

  state.labels = merged;
  for (const label of Object.values(state.labels)) {
    if (!label.uploaded) label.remote = false;
  }
  if (skipped) console.info(`[cloud] 忽略 ${skipped} 個已刪除但雲端還沒確認的標籤`);
  if (removed.length) console.info(`[cloud] 雲端已刪除 ${removed.length} 個標籤，本機同步移除`);
  return { skipped, removed };
}

/** 把「雲端已刪除」的標籤從本機（IndexedDB、Blob、商品連結）一起清掉 */
async function applyRemoteDeletions(labels) {
  if (!labels || !labels.length) return 0;
  for (const label of labels) {
    try {
      await db.deleteLabelRecord(label.id);
    } catch (err) {
      console.warn('[cloud] 本機標籤記錄刪除失敗', label.id, err);
    }
    if (label.hash) {
      const stillUsed = Object.values(state.labels).some(other => other.hash && other.hash === label.hash);
      if (!stillUsed) {
        try { await db.deleteBlob(label.hash); } catch (err) { console.warn('[cloud] 本機 Blob 刪除失敗', err); }
      }
    }
  }
  try { relinkProductsFromLabels(); } catch { /* ignore */ }
  return labels.length;
}

/* --------------------------------------------------- 刪除墓碑（防「復活」） */

async function loadTombstones() {
  try {
    state.tombstones = await db.getTombstones();
  } catch (err) {
    console.warn('[labels] 讀取刪除紀錄失敗', err);
    state.tombstones = {};
  }
  return state.tombstones;
}

async function markTombstones(ids) {
  if (!ids.length) return;
  try {
    state.tombstones = await db.addTombstones(ids);
  } catch (err) {
    console.warn('[labels] 寫入刪除紀錄失敗', err);
    for (const id of ids) state.tombstones[id] = nowISO();
  }
}

async function clearTombstones(ids) {
  if (!ids.length) return;
  for (const id of ids) delete state.tombstones[id];
  try {
    state.tombstones = await db.removeTombstones(ids);
  } catch (err) {
    console.warn('[labels] 清除刪除紀錄失敗', err);
  }
}

/* ------------------------------------- 待上傳的標籤改動（改名／配對／延後） */
/*
 * 為什麼需要：改名或配對時如果雲端回 500（例如 D1 額度用完），
 * 以前只是 toast 一句「稍後按同步會補送」，但「同步」其實只送配對、不送名稱 →
 * 改好的名字永遠上不去。現在把沒送成功的 id 存在本機，每次連線／同步自動補送。
 */

async function loadPendingLabelSync() {
  try {
    const raw = await db.getMeta('pendingLabelSync', null);
    state.pendingLabelSync = new Set(Array.isArray(raw) ? raw : []);
  } catch {
    state.pendingLabelSync = new Set();
  }
  return state.pendingLabelSync;
}

function pendingCount() {
  return state.pendingLabelSync ? state.pendingLabelSync.size : 0;
}

async function markLabelDirty(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
  if (!list.length) return;
  for (const id of list) state.pendingLabelSync.add(id);
  try { await db.setMeta('pendingLabelSync', [...state.pendingLabelSync]); } catch { /* ignore */ }
}

async function clearLabelDirty(ids) {
  if (!ids || !ids.length) return;
  for (const id of ids) state.pendingLabelSync.delete(id);
  try { await db.setMeta('pendingLabelSync', [...state.pendingLabelSync]); } catch { /* ignore */ }
}

/** 用 labels 表推出「商品 → 標籤」連結（商品表的 label_id 只是快取） */
function relinkProductsFromLabels() {
  const byProduct = new Map();
  for (const label of Object.values(state.labels)) {
    if (label && label.productId != null) byProduct.set(Number(label.productId), label.id);
  }
  const changed = [];
  for (const product of state.products) {
    const next = byProduct.get(Number(product.id)) || null;
    if ((product.labelId || null) !== next) {
      product.labelId = next;
      changed.push(product);
    }
  }
  if (changed.length) db.putProducts(changed, 500).catch(() => {});
  return changed.length;
}

/**
 * 把「本機已刪、雲端還沒確認」的標籤補刪掉。
 * 每次連線／同步都會跑；成功才清墓碑，所以就算中途斷線也只會多試幾次。
 */
async function flushTombstones() {
  if (!state.cloudEnabled) return 0;
  const ids = Object.keys(state.tombstones || {});
  if (!ids.length) return 0;
  let confirmed = 0;
  for (let i = 0; i < ids.length; i += 250) {
    const chunk = ids.slice(i, i + 250);
    try {
      if (chunk.length === 1) await api.deleteLabel(chunk[0]);
      else await api.bulkDeleteLabels(chunk);
      await clearTombstones(chunk);
      confirmed += chunk.length;
    } catch (err) {
      console.warn('[labels] 重試雲端刪除失敗', err);
      const remaining = ids.length - confirmed;
      showStatus('cloudStatus', `還有 ${remaining} 個已刪除的標籤卡在雲端：${humanizeCloudError(err.message)}（下次同步會再試）`, 'error');
      break;
    }
  }
  if (confirmed) {
    renderMatchList();
  }
  return confirmed;
}

async function persistLocalSnapshot(products, onProgress) {
  if (state.localSnapshotWriter) return state.localSnapshotWriter(products);
  return db.saveProductsChunked(products, { chunkSize: 800, onProgress, yieldFn: yieldMain });
}

function productSignature(products) {
  if (!products.length) return '0:';
  let maxUpdated = '';
  for (const product of products) {
    const value = String(product.updatedAt || '');
    if (value > maxUpdated) maxUpdated = value;
  }
  return `${products.length}:${maxUpdated}`;
}

async function cloudRequestSafe(fn, label) {
  try {
    return await fn();
  } catch (err) {
    console.warn(`[cloud] ${label} 失敗`, err);
    throw err;
  }
}

async function loadCloudData() {
  showStatus('cloudStatus', '連線雲端中…');
  try {
    // 1) 先用「便宜」的 revision 檢查（只讀 2 列），避免每次開頁都抓 22,481 列商品，
    //    這同時是 D1 免費額度（500 萬列讀取/日）會不會被燒完的關鍵。
    let meta = null;
    try {
      meta = await api.meta();
    } catch (err) {
      console.warn('[cloud] meta 檢查失敗，改用完整 bootstrap', err);
    }

    if (meta && meta.cloud && !meta.degraded) {
      state.cloudEnabled = true;
      state.cloudError = null;

      // 商品與標籤分開比版本：
      //   商品很少變動（22,481 列，讀一次很貴），標籤常常變動（幾百列）。
      //   只有「商品版本」變了才需要整包 bootstrap；只改標籤時完全不碰商品表。
      const storedProductsRev = await db.getMeta('cloudProductsRevision');
      const storedLabelsRev = await db.getMeta('cloudLabelsRevision');
      const localCount = await db.countProducts();
      const productsFresh = localCount > 0
        && localCount === state.products.length
        && storedProductsRev === String(meta.productsRevision);

      if (productsFresh) {
        await loadTombstones();
        let labelsChanged = storedLabelsRev !== String(meta.labelsRevision);
        if (labelsChanged) {
          try {
            const labelData = await api.labelList();
            // revision 對得上才允許「移除本機已被雲端刪除的標籤」，避免拿舊清單誤刪
            const revisionMatches = !labelData.degraded && (!labelData.labelsRevision
              || String(labelData.labelsRevision) === String(meta.labelsRevision));
            const merged = mergeRemoteLabels(labelData.labels || [], { prune: revisionMatches });
            if (merged.removed.length) {
              await applyRemoteDeletions(merged.removed);
              showStatus('cloudStatus', `雲端已刪除 ${merged.removed.length} 個標籤，已同步移除本機的備份`, 'warn');
            }
            await db.putLabels(Object.values(state.labels), 40).catch(() => {});
            await db.setMeta('cloudLabelsRevision', String(meta.labelsRevision)).catch(() => {});
          } catch (err) {
            console.warn('[cloud] 標籤同步失敗', err);
            labelsChanged = false;
          }
        }
        pipeline.setProducts(state.products);
        pipeline.setLabels(state.labels);
        matcher.setProducts(state.products);
        matcher.setManualLabelIds(manualLabelIdSet());
        showStatus('cloudStatus', `已連線雲端：${state.products.length.toLocaleString()} 個商品（本機快取）、${Object.keys(state.labels).length} 個標籤`
          + `${labelsChanged ? '（已更新）' : ''}`
          + (state.cloudStale ? '　※ 今日雲端額度用完，這是「最後同步」的資料（唯讀），可正常瀏覽／預覽，改動會先存在本機' : ''),
          state.cloudStale ? 'warn' : undefined);
        await flushTombstones();
        relinkProductsFromLabels();
        // 新版第一次連線：做一次完整對帳（把舊版沒送出成功的改名／配對補上），之後就只送有改動的
        let fullSynced = await db.getMeta('cloudLabelsReconciled', false).catch(() => false);
        if (!fullSynced) {
          const sentAll = await syncMatchMetadata({ all: true });
          if (sentAll) {
            await db.setMeta('cloudLabelsReconciled', true).catch(() => {});
            console.info(`[cloud] 首次完整對帳：已補送 ${sentAll} 筆標籤的改名／配對`);
          }
        }
        if (pendingCount()) {
          await syncMatchMetadata();
          if (pendingCount()) showStatus('cloudStatus', `已連線雲端，但還有 ${pendingCount()} 筆改動待上傳（雲端暫時不可用，稍後自動補送）`, 'warn');
        }
        return true;
      }
    }

    if (meta && meta.degraded) {
      // 雲端有回應但資料庫讀不到（例如 D1 額度用完）
      // 以前這裡直接放棄 → 連「預覽標籤」都會失敗。
      // 現在改成往下走 bootstrap 的救援路徑：後端會用最後一份 R2 快取服務（唯讀）。
      state.cloudError = humanizeCloudError(meta.schemaError || '雲端資料庫暫時不可用');
      showStatus('cloudStatus', `雲端資料庫暫時不可用（${state.cloudError}），改用最後同步的快取…`, 'warn');
    }

    const data = await api.bootstrap(meta && meta.revision);
    if (data && data.degraded && !data.products && !data.labels) {
      // 連快取都沒有 → 只能本機作業
      state.cloudEnabled = false;
      state.cloudError = humanizeCloudError(data.error || state.cloudError || '雲端資料庫暫時不可用');
      showStatus('cloudStatus', `目前使用本機資料：${state.cloudError}`, 'error');
      return false;
    }
    if (!data || !data.cloud) {
      state.cloudEnabled = false;
      state.cloudError = humanizeCloudError(data && data.error ? data.error : '雲端 API 未啟用');
      showStatus('cloudStatus', `目前使用本機資料：${state.cloudError}`, 'error');
      return false;
    }

    // 雲端可用就先確定下來；之後本機快取寫入失敗也不應該讓它變回 false
    state.cloudEnabled = true;
    await loadTombstones();
    state.cloudError = null;

    const remoteProducts = data.products || [];
    const remoteLabels = data.labels || [];
    const hasRemote = remoteProducts.length > 0 || remoteLabels.length > 0;

    if (remoteProducts.length) {
      const localById = new Map(state.products.map(p => [p.id, p]));
      state.products = remoteProducts.map(p => {
        const local = localById.get(p.id);
        return {
          id: p.id,
          name: p.name,
          barcode: p.barcode || '',
          barcode2: p.barcode2 || '',
          labelId: p.labelId || (local && local.labelId) || null
        };
      });
      state.remoteProducts = new Map(state.products.map(p => [p.id, {
        name: p.name, barcode: p.barcode || '', barcode2: p.barcode2 || '', labelId: p.labelId || null
      }]));
    }

    // 額度用完時後端會回「最後一份快取」（stale/degraded）：這份可能比較舊，
    // 所以絕對不能拿來當「雲端已刪除」的依據，否則本機新標籤會被誤刪。
    state.cloudStale = Boolean(data.stale || data.degraded);
    const bootstrapRevisionMatches = !state.cloudStale && (!data.labelsRevision
      || String(data.labelsRevision) === String((meta && meta.labelsRevision) || data.labelsRevision));
    const mergedLabels = mergeRemoteLabels(remoteLabels, { prune: bootstrapRevisionMatches });
    if (mergedLabels.removed.length) {
      await applyRemoteDeletions(mergedLabels.removed);
      console.info(`[cloud] 雲端已刪除 ${mergedLabels.removed.length} 個標籤，本機同步移除`);
    }

    pipeline.setProducts(state.products);
    pipeline.setLabels(state.labels);
    matcher.setProducts(state.products);
    matcher.setManualLabelIds(manualLabelIdSet());

    // ---- 本機離線快取：獨立處理，失敗只警告 ----
    state.localWarning = null;
    if (remoteProducts.length) {
      try {
        const signature = productSignature(state.products);
        const savedSignature = await db.getMeta('productsSignature');
        const localCount = await db.countProducts();
        if (signature !== savedSignature || localCount !== state.products.length) {
          showStatus('cloudStatus', `已連線雲端，正在建立本機離線快取（${state.products.length.toLocaleString()} 個商品）…`);
          await persistLocalSnapshot(state.products, (done, total) => {
            if (done === total || done % 8000 === 0) {
              showStatus('cloudStatus', `已連線雲端，本機快取 ${done.toLocaleString()} / ${total.toLocaleString()}`);
            }
          });
          await db.setMeta('productsSignature', signature);
        }
      } catch (err) {
        state.localWarning = err && err.message ? err.message : String(err);
        console.warn('[cloud] 本機快取寫入失敗（不影響雲端連線）', err);
      }
    }

    if (remoteLabels.length) {
      try {
        await db.putLabels(Object.values(state.labels), 40);
      } catch (err) {
        console.warn('[cloud] 標籤本機快取寫入失敗', err);
      }
    }

    if (state.cloudStale) {
      showStatus('cloudStatus', '雲端今日額度用完，目前顯示「最後同步」的資料（唯讀）。'
        + '這段時間的改名／配對都存在本機，額度恢復後會自動補送。', 'warn');
    }

    if (data) {
      if (data.productsRevision != null && !state.cloudStale) await db.setMeta('cloudProductsRevision', String(data.productsRevision)).catch(() => {});
      if (data.labelsRevision != null) await db.setMeta('cloudLabelsRevision', String(data.labelsRevision)).catch(() => {});
    }
    const base = hasRemote
      ? `已連線雲端：${state.products.length.toLocaleString()} 個商品、${Object.keys(state.labels).length} 個標籤`
      : '已連線雲端；雲端目前沒有資料，可同步本機資料';
    const staleNote = state.cloudStale
      ? '　※ 今日雲端額度用完，這是「最後同步」的資料（唯讀），可正常瀏覽／預覽；改動會先存在本機，額度恢復後自動補送'
      : '';
    const warning = state.localWarning ? `（本機快取寫入失敗：${state.localWarning}）` : '';
    showStatus('cloudStatus', `${base}${warning}${staleNote}`,
      state.localWarning || state.cloudStale ? 'warn' : '');
    return true;
  } catch (err) {
    state.cloudEnabled = false;
    state.cloudError = err && err.message ? err.message : String(err);
    showStatus('cloudStatus', `無法連線雲端：${state.cloudError}（目前使用本機資料）`, 'error');
    return false;
  }
}

async function syncMatchMetadata(options = {}) {
  if (!state.cloudEnabled) return 0;
  const onlyDirty = options.all !== true;
  // 預設只送「有改動的」：以前每次都把 300 多個標籤全部重送，慢又浪費寫入
  const targets = (onlyDirty
    ? [...state.pendingLabelSync].map(id => state.labels[id])
    : Object.values(state.labels))
    .filter(l => l && l.uploaded);

  const chunk = 200;
  let synced = 0;
  for (let i = 0; i < targets.length; i += chunk) {
    const slice = targets.slice(i, i + chunk).map(l => ({
      id: l.id,
      productId: l.productId ?? null,
      matchedProductName: l.matchedProductName || null,
      matchSource: l.matchSource || null,
      matchScore: l.matchScore ?? null,
      matchConfidence: l.matchConfidence ?? null,
      matchGap: l.matchGap ?? null,
      matchWhy: l.matchWhy ?? null,
      nameFromFile: l.nameFromFile || null,
      deferred: Boolean(l.deferred)
    }));
    try {
      await cloudRequestSafe(() => api.syncLabelMeta(slice), 'labels/sync');
      await clearLabelDirty(slice.map(row => row.id));
      synced += slice.length;
    } catch (err) {
      console.warn('[cloud] 配對／改名上傳失敗，已保留待上傳', err);
      break;
    }
  }
  if (synced) relinkProductsFromLabels();
  if (pendingCount()) {
    showStatus('cloudStatus', `還有 ${pendingCount()} 筆標籤改動尚未上傳（雲端暫時不可用，下次同步會自動補送）`, 'warn');
  }
  return synced;
}

async function syncAllToCloud() {
  const button = $('syncCloudBtn');
  if (state.cloudSyncing) return;

  // 若還沒確認過雲端，先連線（使用者在 bootstrap 完成前就按按鈕也不會誤報）
  if (!state.cloudEnabled) {
    showStatus('cloudStatus', '連線雲端中…');
    if (cloudReady) {
      try { await cloudReady; } catch { /* ignore */ }
    }
    if (!state.cloudEnabled) await loadCloudData();
    if (!state.cloudEnabled) {
      showStatus('cloudStatus', `無法連線雲端：${humanizeCloudError(state.cloudError || '未知錯誤')}（目前使用本機資料，操作都會存在本機）`, 'error');
      return;
    }
  }

  state.cloudSyncing = true;
  if (button) button.disabled = true;
  try {
    // 1) 商品：只送「與雲端不同」的（22,481 筆一次全送會很慢）
    const remote = state.remoteProducts;
    const changed = state.products.filter(p => {
      if (!remote) return true;
      const row = remote.get(p.id);
      // labelId 不比：商品的標籤連結由 labels 表決定，不是商品資料的一部分
      return !row || row.name !== p.name || row.barcode !== (p.barcode || '') || row.barcode2 !== (p.barcode2 || '');
    });
    if (!state.products.length) {
      showStatus('cloudStatus', '本機沒有商品資料，請先上傳 Excel', 'error');
      return;
    }
    if (changed.length) {
      const chunkSize = 500;
      for (let i = 0; i < changed.length; i += chunkSize) {
        const chunk = changed.slice(i, i + chunkSize).map(p => ({
          id: p.id, name: p.name, barcode: p.barcode || '', barcode2: p.barcode2 || '', labelId: p.labelId || null
        }));
        await api.productsBulk(chunk, { replace: false });
        showStatus('cloudStatus', `同步商品中：${Math.min(i + chunkSize, changed.length).toLocaleString()} / ${changed.length.toLocaleString()}`);
        await yieldMain();
      }
    }
    state.remoteProducts = new Map(state.products.map(p => [p.id, {
      name: p.name, barcode: p.barcode, barcode2: p.barcode2
    }]));

    // 1.5) 先補刪「本機已刪、雲端還沒確認」的標籤（避免同步又把它們拉回來）
    const flushed = await flushTombstones();
    if (flushed) showStatus('cloudStatus', `已補刪 ${flushed} 個先前沒刪掉的標籤…`);

    // 2) 本機有 blob 但雲端還沒有的標籤 → 排入上傳佇列（只呼叫一次）
    const pending = Object.values(state.labels).filter(l => l.hasLocalBlob && !l.uploaded);
    let queued = 0;
    if (pending.length) {
      showStatus('cloudStatus', `排入 ${pending.length} 個本機 PDF 上傳…`);
      queued = await pipeline.retryUploads();
      await pipeline.waitUploads();
    }

    // 3) 舊版本留下、沒有對應 job 的標籤：用本機 blob 直接補上傳
    let legacyUploaded = 0;
    for (const label of pending) {
      if (label.uploaded) continue;
      const record = label.hash ? await db.getBlobRecord(label.hash) : null;
      if (!record || !record.blob) continue;
      try {
        await api.uploadLabel(label, record.blob);
        label.uploaded = true;
        label.remote = true;
        await db.putLabel(label);
        legacyUploaded++;
      } catch (err) {
        console.warn('上傳標籤失敗', label.id, err);
      }
    }

    // 4) 配對結果（手動同步＝完整對帳，連之前失敗的改名也一起補）
    await syncMatchMetadata({ all: true });
    await refreshStateFromPipeline();

    try {
      const latest = await api.meta();
      if (latest) {
        if (latest.productsRevision != null) await db.setMeta('cloudProductsRevision', String(latest.productsRevision));
        if (latest.labelsRevision != null) await db.setMeta('cloudLabelsRevision', String(latest.labelsRevision));
      }
    } catch { /* 記不到 revision 只會讓下次多抓一次 bootstrap */ }

    const parts = [`商品 ${changed.length ? `已同步 ${changed.length.toLocaleString()} 筆` : '已是最新（無變動）'}`];
    if (pendingCount()) parts.push(`⚠️ 仍有 ${pendingCount()} 筆標籤改動待上傳`);
    if (queued || legacyUploaded) parts.push(`PDF 上傳 ${queued + legacyUploaded} 個`);
    if (flushed) parts.push(`補刪 ${flushed} 個`);
    showStatus('cloudStatus', `同步完成：${parts.join('、')}`);
    toast('雲端同步完成');
  } catch (err) {
    showStatus('cloudStatus', `同步失敗：${humanizeCloudError(err.message)}`, 'error');
  } finally {
    state.cloudSyncing = false;
    if (button) button.disabled = false;
  }
}

/* ------------------------------------------------------------- Excel 匯入 */

function findCol(headers, cands, exclude = []) {
  const pool = headers.filter(h => !exclude.includes(h));
  const norm = h => normalize(h);
  for (const c of cands) {
    const hit = pool.find(h => norm(h) === norm(c));
    if (hit) return hit;
  }
  for (const c of cands) {
    const hit = pool.find(h => norm(h).includes(norm(c)));
    if (hit) return hit;
  }
  for (const c of cands) {
    const hit = pool.find(h => norm(h).length >= 2 && norm(c).includes(norm(h)));
    if (hit) return hit;
  }
  return undefined;
}

/** 商品身分比對：先看條碼（改名也認得），再看正規化名稱。 */
function indexProductKeys(products) {
  const byBarcode = new Map();
  const byName = new Map();
  for (const p of products) {
    const barcode = String(p.barcode || '').trim();
    if (barcode && !byBarcode.has(barcode)) byBarcode.set(barcode, p);
    const key = normalize(p.name);
    if (key && !byName.has(key)) byName.set(key, p);
  }
  return { byBarcode, byName };
}

/** 把 Excel 的列轉成商品陣列，盡量沿用舊 id（避免每次上傳都改寫別名/配對）。 */
function buildProductsFromRows(rows, cols, oldProducts) {
  const { byBarcode, byName } = indexProductKeys(oldProducts);
  let nextId = oldProducts.reduce((max, p) => Math.max(max, Number(p.id) || 0), 0) + 1;
  const products = [];
  const usedIds = new Set();
  for (const row of rows) {
    const name = String(row[cols.nameCol] || '').trim();
    if (!name) continue;
    const barcode = String(row[cols.barcodeCol] || '').trim();
    const barcode2 = String(row[cols.barcode2Col] || '').trim();
    const old = (barcode && byBarcode.get(barcode)) || byName.get(normalize(name)) || null;
    let id = old ? old.id : nextId++;
    while (usedIds.has(id)) id = nextId++;
    usedIds.add(id);
    products.push({
      id,
      name,
      barcode,
      barcode2,
      labelId: old ? old.labelId || null : null
    });
  }
  return products;
}

/** 比對新舊商品清單：新增 / 修改 / 刪除 / 未變。 */
function diffProducts(incoming, current) {
  const curById = new Map((current || []).map(p => [p.id, p]));
  const incomingIds = new Set(incoming.map(p => p.id));
  const added = [];
  const changed = [];
  const unchanged = [];
  for (const p of incoming) {
    const old = curById.get(p.id);
    if (!old) { added.push(p); continue; }
    const differs = String(old.name) !== String(p.name)
      || String(old.barcode || '') !== String(p.barcode || '')
      || String(old.barcode2 || '') !== String(p.barcode2 || '');
    if (differs) changed.push({ before: old, after: p });
    else unchanged.push(p);
  }
  const removed = (current || []).filter(p => !incomingIds.has(p.id));
  return { added, changed, removed, unchanged };
}

function excelDiffSummary(diff) {
  return {
    added: diff.added.length,
    changed: diff.changed.length,
    removed: diff.removed.length,
    unchanged: diff.unchanged.length,
    changedTotal: diff.added.length + diff.changed.length,
    linkedRemoved: diff.removed.filter(p => p.labelId).length
  };
}

async function importExcel(file) {
  showStatus('excelStatus', '讀取中…');
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: 'array' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  if (!rows.length) throw new Error('Excel 沒有資料');

  const headers = Object.keys(rows[0]);
  const nameCol = findCol(headers, ['名稱', '商品名稱', '品名', 'name', 'product']);
  const barcodeCol = findCol(headers, ['條碼', 'barcode', 'bar code', '主條碼'], [nameCol].filter(Boolean));
  const barcode2Col = findCol(headers, ['第二條碼', '副條碼', 'barcode2', '第二個條碼', 'second', 'bar code 2'],
    [nameCol, barcodeCol].filter(Boolean));
  if (!nameCol) throw new Error('找不到「名稱」欄位');

  const products = buildProductsFromRows(rows, { nameCol, barcodeCol, barcode2Col }, state.products);
  if (!products.length) throw new Error('Excel 沒有可用的商品名稱');
  const diff = diffProducts(products, state.products);

  // 先比對、先讓使用者確認，才真的寫入（也不再整份重傳 2 萬多筆）
  openExcelDiffModal({
    fileName: file.name,
    incomingCount: products.length,
    diff,
    apply: options => applyExcelDiff(products, diff, options)
  });
  hideStatus('excelStatus');
}

async function applyExcelDiff(products, diff, options = {}) {
  const deleteRemoved = options.deleteRemoved !== false && diff.removed.length > 0;
  const summary = excelDiffSummary(diff);
  const status = text => showStatus('excelStatus', text);

  // 1) 本機：只寫有變動的（新增 + 修改），刪除的只刪真正要刪的
  const touched = [...diff.added, ...diff.changed.map(c => c.after)];
  if (touched.length) {
    status(`寫入本機：${touched.length} 筆變更…`);
    await db.putProducts(touched, 500);
  }
  if (deleteRemoved && diff.removed.length) {
    await db.deleteProducts(diff.removed.map(p => p.id));
    const removedIds = new Set(diff.removed.map(p => p.id));
    state.products = state.products.filter(p => !removedIds.has(p.id));
    for (const label of Object.values(state.labels)) {
      if (label.productId != null && removedIds.has(label.productId)) {
        label.productId = null;
        label.matchedProductName = null;
        label.matchSource = null;
        label.matchScore = null;
        label.matchConfidence = null;
        label.matchGap = null;
        label.matchWhy = null;
      }
    }
  }

  // 不刪除時，把「Excel 已沒有」的商品保留在清單裡（雲端也還在，才不會下次又被拉回來）
  state.products = deleteRemoved ? products : products.concat(diff.removed);

  pipeline.setProducts(state.products);
  matcher.setProducts(state.products);
  matcher.setManualLabelIds(manualLabelIdSet());
  updateStats();

  // 2) 重新配對（有變動才做；人工配對會保留）
  if (summary.changedTotal || (deleteRemoved && diff.removed.length)) {
    pipeline.setLabels(state.labels);
    const total = Object.values(state.labels).length;
    await pipeline.rematchAll({
      onProgress: (done, all) => {
        if (done === all || done % 40 === 0) status(`重新配對中：${done} / ${all}`);
      }
    });
    await refreshStateFromPipeline();
    await markLabelDirty(Object.values(state.labels).filter(l => l.uploaded).map(l => l.id));
    const totalText = total;
    status(`已套用：新增 ${summary.added}、修改 ${summary.changed}、刪除 ${deleteRemoved ? summary.removed : `0（保留 ${summary.removed}）`}；重新檢查 ${totalText} 個標籤`);
  }

  // 3) 雲端：只送有變動的商品（新增 + 修改），以及要刪除的那幾筆
  if (state.cloudEnabled) {
    const list = touched.map(p => ({
      id: p.id, name: p.name, barcode: p.barcode, barcode2: p.barcode2, labelId: p.labelId || null
    }));
    for (let i = 0; i < list.length; i += 200) {
      try {
        await api.productsBulk(list.slice(i, i + 200), { replace: false });
      } catch (err) {
        status(`本機已更新，雲端商品同步失敗：${humanizeCloudError(err.message)}`, 'error');
        return;
      }
    }
    if (deleteRemoved && diff.removed.length) {
      const ids = diff.removed.map(p => p.id);
      for (let i = 0; i < ids.length; i += 250) {
        try {
          await api.productsDelete(ids.slice(i, i + 250));
        } catch (err) {
          status(`本機已更新，雲端刪除失敗：${humanizeCloudError(err.message)}`, 'error');
          return;
        }
      }
    }
    await syncMatchMetadata();
    try {
      const latest = await api.meta();
      if (latest) {
        if (latest.productsRevision != null) await db.setMeta('cloudProductsRevision', String(latest.productsRevision));
        if (latest.labelsRevision != null) await db.setMeta('cloudLabelsRevision', String(latest.labelsRevision));
      }
    } catch { /* ignore */ }
  }

  status(`Excel 已套用：新增 ${summary.added}、修改 ${summary.changed}、刪除 ${deleteRemoved ? summary.removed : `0（保留 ${summary.removed}）`}、未變 ${summary.unchanged}`);
  toast(touched.length || diff.removed.length
    ? `已套用 ${summary.changedTotal} 筆變更${deleteRemoved && summary.removed ? `、刪除 ${summary.removed}` : ''}`
    : '商品清單沒有變動');
}

/* ------------------------------------------------- Excel 比對結果（確認視窗） */

function showExcelDiffRows(diff) {
  const rowsOf = (list, toText) => list.slice(0, 50).map(toText).map(t => `<li>${escapeHtml(t)}</li>`).join('');
  const blocks = [];
  if (diff.added.length) {
    blocks.push(`<div><strong>➕ 新增 ${diff.added.length} 個</strong><ul>${rowsOf(diff.added, p => `${p.name}${p.barcode ? `（${p.barcode}）` : ''}`)}</ul></div>`);
  }
  if (diff.changed.length) {
    blocks.push(`<div><strong>✏️ 修改 ${diff.changed.length} 個</strong><ul>${rowsOf(diff.changed, c => `${c.before.name} → ${c.after.name}${String(c.before.barcode || '') !== String(c.after.barcode || '') ? `（條碼 ${c.before.barcode || '空'} → ${c.after.barcode || '空'}）` : ''}`)}</ul></div>`);
  }
  if (diff.removed.length) {
    blocks.push(`<div><strong>➖ 刪除 ${diff.removed.length} 個（Excel 已沒有）</strong><ul>${rowsOf(diff.removed, p => `${p.name}${p.labelId ? ' ⚠️ 有配對標籤' : ''}`)}</ul></div>`);
  }
  return blocks.join('') || '<div>完全沒有差異。</div>';
}

function openExcelDiffModal({ fileName, incomingCount, diff, apply }) {
  const modal = $('excelDiffModal');
  if (!modal) return;
  const s = excelDiffSummary(diff);
  const hasChange = s.changedTotal > 0 || s.removed > 0;
  $('excelDiffFile').textContent = `${fileName} · ${incomingCount.toLocaleString()} 列`;
  $('excelDiffCounts').innerHTML = `
    <span class="diff-chip add">➕ 新增 ${s.added}</span>
    <span class="diff-chip mod">✏️ 修改 ${s.changed}</span>
    <span class="diff-chip del">➖ 刪除 ${s.removed}</span>
    <span class="diff-chip same">＝ 未變 ${s.unchanged.toLocaleString()}</span>`;
  $('excelDiffRows').innerHTML = hasChange ? showExcelDiffRows(diff) : '<div>與目前資料完全相同，不需要同步。</div>';
  $('excelDiffRows').hidden = !hasChange;

  const deleteWrap = $('excelDiffDeleteWrap');
  const deleteBox = $('excelDiffDelete');
  if (s.removed > 0) {
    deleteWrap.hidden = false;
    deleteBox.checked = true;
    $('excelDiffDeleteText').innerHTML = `同時把雲端已不存在的 <strong>${s.removed}</strong> 個商品刪除`
      + (s.linkedRemoved ? `<br><span class="warn-text">⚠️ 其中 ${s.linkedRemoved} 個有配對標籤 → 這些標籤會變成「未配對」（檔案不會刪除）</span>` : '');
  } else {
    deleteWrap.hidden = true;
    deleteBox.checked = false;
  }

  $('excelDiffNote').textContent = hasChange
    ? `只會送出有變動的 ${s.changedTotal} 筆${s.removed ? '（＋刪除）' : ''}，不會重傳整份 ${incomingCount.toLocaleString()} 筆。`
    : '沒有任何變動，按「套用」也不會送出任何請求。';

  const confirmBtn = $('excelDiffConfirm');
  confirmBtn.textContent = hasChange
    ? `套用 ${s.changedTotal} 筆變更${s.removed && deleteBox.checked ? `，刪除 ${s.removed}` : ''}`
    : '知道了';
  confirmBtn.disabled = false;

  modal.classList.add('show');

  const close = () => {
    modal.classList.remove('show');
    confirmBtn.replaceWith(confirmBtn.cloneNode(true));
    const cancel = $('excelDiffCancel');
    if (cancel) cancel.replaceWith(cancel.cloneNode(true));
  };

  $('excelDiffCancel').addEventListener('click', () => {
    close();
    toast('已取消，商品資料沒有變動');
  });
  $('excelDiffConfirm').addEventListener('click', async () => {
    if (!hasChange) { close(); toast('商品清單沒有變動'); return; }
    const deleteRemoved = !deleteWrap.hidden && $('excelDiffDelete').checked;
    const btn = $('excelDiffConfirm');
    btn.disabled = true;
    btn.textContent = '套用中…';
    close();
    try {
      await apply({ deleteRemoved });
    } catch (err) {
      showStatus('excelStatus', `套用失敗：${err.message}`, 'error');
    }
  });
}

/* ------------------------------------------------------------ 配對管理 UI */
/* ------------------------------------------------------------ 配對管理 UI */

function getLabelProduct(label) {
  if (!label) return null;
  if (label.productId != null) {
    const byId = state.products.find(p => p.id === label.productId);
    if (byId) return byId;
  }
  if (label.matchedProductName) return state.products.find(p => p.name === label.matchedProductName) || null;
  return null;
}

/* ------------------------------------------------- 重複標籤 / 編輯刪除 */

// 重複判定：以 PDF 內容指紋（hash）為主；舊資料沒有 hash 時退回用名稱
function labelDupKey(label) {
  const hash = label.hash || label.contentHash;
  if (hash) return `h:${hash}`;
  return `n:${normalize(label.nameFromFile || label.filename || '')}`;
}

// 「同名」判定：去掉副檔名後，只保留中英數字（忽略空白、_、-、（）、. 等檔名雜訊）
// 用途：抓出「同一張標籤的 PDF 與轉檔後的 .wdfx」這種內容不同但其實重複的檔案
function labelNameKey(label) {
  const base = stripExtension(label.nameFromFile || label.filename || '');
  return base.toLowerCase().replace(/[^0-9a-z\u3400-\u9fff]+/g, '');
}

function groupBy(labels, keyOf) {
  const groups = new Map();
  for (const label of labels) {
    const key = keyOf(label);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(label);
  }
  return groups;
}

// 回傳 Map<labelId, { size, type }>；type = 'content'（完全相同）或 'name'（同名不同檔）
function duplicateMap(labels) {
  const map = new Map();
  const contentGroups = groupBy(labels, label => (label.hash ? `h:${label.hash}` : null));
  for (const list of contentGroups.values()) {
    if (list.length < 2) continue;
    for (const label of list) map.set(label.id, { size: list.length, type: 'content' });
  }
  const nameGroups = groupBy(labels, labelNameKey);
  for (const list of nameGroups.values()) {
    if (list.length < 2) continue;
    const distinct = new Set(list.map(label => label.hash || `id:${label.id}`));
    for (const label of list) {
      const current = map.get(label.id);
      if (current && current.type === 'content') continue;
      map.set(label.id, { size: list.length, type: distinct.size > 1 ? 'name' : 'content' });
    }
  }
  return map;
}

// 每組保留哪一筆：人工配對優先 → 已配對 → 最新上傳
function pickKeeper(list) {
  const score = label => (label.matchSource === 'manual' ? 3 : label.matchedProductName ? 2 : 1);
  return [...list].sort((a, b) => score(b) - score(a)
    || String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')))[0];
}

function extraDuplicateIds(labels) {
  const extras = new Set();

  // 第一層：內容完全相同（同 hash）→ 只留一筆
  const contentGroups = groupBy(labels, label => (label.hash ? `h:${label.hash}` : null));
  for (const list of contentGroups.values()) {
    if (list.length < 2) continue;
    const keeper = pickKeeper(list);
    for (const label of list) if (label.id !== keeper.id) extras.add(label.id);
  }

  // 第二層：同名不同檔（例如 PDF 與轉檔後的 .wdfx）→ 每一種內容各留一筆代表後，再只留一筆
  const nameGroups = groupBy(labels, labelNameKey);
  for (const list of nameGroups.values()) {
    if (list.length < 2) continue;
    const representatives = [];
    const seen = new Set();
    for (const label of list) {
      const key = label.hash || `id:${label.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      representatives.push(label);
    }
    if (representatives.length < 2) continue;
    const keeper = pickKeeper(representatives);
    for (const label of representatives) if (label.id !== keeper.id) extras.add(label.id);
  }

  return [...extras];
}

/**
 * C 案：同一個「原始檔名」的多個版本（改名或改版重上傳造成的）→ 每組只留最新上傳的那一筆。
 * 回傳 [{ keeper, donor, remove[] }]：donor 是「配對可以搬過來」的舊標籤（最新的那筆還沒配對時才有）。
 */
const MATCH_TRANSFER_FIELDS = ['productId', 'matchedProductName', 'matchSource', 'matchScore',
  'matchConfidence', 'matchGap', 'matchWhy'];

function sameNameFileKey(name) {
  return stripExtension(String(name || '')).toLowerCase().replace(/[^0-9a-z\u3400-\u9fff]+/g, '');
}

function labelTimeOf(label) {
  return Date.parse(label.uploadedAt || label.createdAt || label.updatedAt || '') || 0;
}

function newestSameNameExtras(labels) {
  const groups = groupBy(labels, label => sameNameFileKey(label.filename || label.nameFromFile || '') || null);
  const plan = [];
  for (const list of groups.values()) {
    if (!list || list.length < 2) continue;
    const sorted = [...list].sort((a, b) => (labelTimeOf(b) - labelTimeOf(a))
      || ((b.productId != null ? 1 : 0) - (a.productId != null ? 1 : 0)));
    const keeper = sorted[0];
    const donor = keeper.productId == null
      ? (list.find(label => label.id !== keeper.id && label.matchSource === 'manual' && label.productId != null)
        || list.find(label => label.id !== keeper.id && label.productId != null)
        || null)
      : null;
    plan.push({ keeper, donor, remove: list.filter(label => label.id !== keeper.id) });
  }
  return plan;
}

// 刪除標籤：雲端（R2 + D1）、本機（IndexedDB + Blob）、商品連結一起處理
async function deleteLabels(ids, options = {}) {
  const targets = ids.map(id => state.labels[id]).filter(Boolean);
  if (!targets.length) return 0;

  let cloudFailed = 0;
  const cloudIds = targets.filter(label => label.uploaded).map(label => label.id);

  // 先記墓碑：就算雲端刪不掉，下次同步也不會把這些標籤「復活」
  await markTombstones(cloudIds);

  if (state.cloudEnabled && cloudIds.length) {
    // ⚠️ 順序很重要：先刪本機（使用者按了就要立刻消失），但雲端失敗時靠墓碑重試，
    //    不能只 console.warn —— 以前就是這樣，同步後 PDF 又全部跑回來。
    // 伺服器一次最多 300 筆 → 這裡分批 250，避免一次請求太大
    for (let i = 0; i < cloudIds.length; i += 250) {
      const chunk = cloudIds.slice(i, i + 250);
      const startedAt = Date.now();
      try {
        if (chunk.length === 1) await api.deleteLabel(chunk[0]);
        else await api.bulkDeleteLabels(chunk);
        await clearTombstones(chunk);
      } catch (err) {
        cloudFailed += chunk.length;
        console.warn('[labels] 雲端刪除失敗，已排入重試', err, chunk.length);
      }
      if (Date.now() - startedAt > 8000) showStatus('cloudStatus', `刪除中… 還有 ${cloudIds.length - i - chunk.length} 筆`);
    }
  }

  const changedProducts = [];
  for (const label of targets) {
    const stillUsed = Object.values(state.labels)
      .some(other => other.id !== label.id && other.hash && other.hash === label.hash);
    try { await db.deleteLabelRecord(label.id); } catch (err) { console.warn('[labels] 本機記錄刪除失敗', err); }
    if (label.hash && !stillUsed) {
      try { await db.deleteBlob(label.hash); } catch (err) { console.warn('[labels] 本機 Blob 刪除失敗', err); }
    }
    for (const product of state.products) {
      if (product.labelId === label.id) {
        product.labelId = null;
        changedProducts.push(product);
      }
    }
    delete state.labels[label.id];
    state.selectedLabelIds.delete(label.id);
  }
  if (changedProducts.length) {
    try { await db.putProducts(changedProducts); } catch (err) { console.warn('[labels] 商品連結更新失敗', err); }
  }

  try {
    pipeline.setLabels(state.labels);
    matcher.setManualLabelIds(manualLabelIdSet());
  } catch (err) { console.warn('[labels] 重新整理配對索引失敗', err); }
  updateStats();
  renderMatchList();
  if (!options.silent) {
    toast(cloudFailed
      ? `本機已刪除 ${targets.length} 筆；其中 ${cloudFailed} 筆雲端未確認，已排入重試（不會復活）`
      : `已刪除 ${targets.length} 個標籤（雲端已確認）`);
  }
  return targets.length;
}

async function renameLabel(id, rawName) {
  const label = state.labels[id];
  if (!label) return false;
  const name = String(rawName || '').trim().slice(0, 200);
  if (!name) {
    toast('名稱不能空白');
    return false;
  }
  if (name === (label.nameFromFile || '')) return true;

  label.nameFromFile = name;
  label.updatedAt = nowISO();
  try { await db.putLabel(label); } catch (err) { console.warn('[labels] 本機名稱更新失敗', err); }

  await markLabelDirty([id]);
  let cloudNote = '';
  if (state.cloudEnabled && label.uploaded) {
    try {
      await api.patchLabel(id, { nameFromFile: name });
      await clearLabelDirty([id]);
    } catch (err) {
      cloudNote = '（雲端暫時不可用，已記錄，下次同步會自動補送）';
      console.warn('[labels] 改名同步失敗，已排入待上傳', err);
    }
  } else {
    cloudNote = '（本機儲存；下次連線同步會補上）';
  }
  try { pipeline.setLabels(state.labels); } catch { /* ignore */ }
  renderMatchList();
  toast(`已更新標籤名稱${cloudNote}`);
  return true;
}

/**
 * 用新檔案「取代」某個已上傳的標籤（A 案）：
 *   - 標籤 id、顯示名稱（你可能改過）、配對關係 全部保留
 *   - 只換檔案本體、原始檔名、指紋、大小、類型
 *   - 舊的 R2 檔案由伺服器刪掉，不會留下孤兒檔
 * 這樣「改了名再上傳」不會多出一筆，也就不用去刪舊的。
 */
async function replaceLabelFile(id, file) {
  const label = state.labels[id];
  if (!label || !file) return { ok: false, reason: 'missing' };

  const hash = await contentHash(file);
  const sameName = (file.name || '') === (label.filename || '');
  if (hash === label.hash && sameName) {
    toast('檔案內容與檔名都完全相同，不需要取代');
    return { ok: false, reason: 'unchanged' };
  }

  const info = await sniffFile(file);
  const oldHash = label.hash || null;
  const oldName = label.filename || '';

  label.filename = file.name || label.filename;
  label.hash = hash;
  label.size = file.size || 0;
  label.kind = info.kind;
  label.mime = info.mime;
  label.ext = info.ext;
  if (!label.nameFromFile) label.nameFromFile = stripExtension(label.filename);
  label.updatedAt = nowISO();

  try {
    await db.putBlob(hash, file, { name: file.name || '', ext: info.ext, mime: info.mime });
  } catch (err) {
    console.warn('[replace] 本機檔案儲存失敗', err);
  }
  if (oldHash && oldHash !== hash) {
    const stillUsed = Object.values(state.labels).some(other => other.id !== id && other.hash === oldHash);
    if (!stillUsed) {
      try { await db.deleteBlob(oldHash); } catch (err) { console.warn('[replace] 舊檔案清理失敗', err); }
    }
  }
  try { await db.putLabel(label); } catch (err) { console.warn('[replace] 本機記錄更新失敗', err); }

  let cloudOk = true;
  if (state.cloudEnabled) {
    try {
      await api.uploadLabel(label, file);
      label.uploaded = true;
      label.remote = true;
      await clearLabelDirty([id]);
    } catch (err) {
      cloudOk = false;
      await markLabelDirty([id]);
      console.warn('[replace] 雲端上傳失敗，已排入待上傳', err);
    }
  } else {
    await markLabelDirty([id]);
  }

  try { pipeline.setLabels(state.labels); } catch { /* ignore */ }
  updateStats();
  renderMatchList();
  toast(cloudOk
    ? `已取代檔案（${oldName || '舊檔'} → ${label.filename}），配對與名稱都保留`
    : '已在本機取代；雲端暫時不可用，連線後會自動補上');
  return { ok: true, hash, previousHash: oldHash, cloudOk };
}

/* ----------------------------------------------------- 稍後處理（延後配對） */

async function setDeferred(ids, value) {
  const targets = ids.map(id => state.labels[id]).filter(Boolean);
  if (!targets.length) return 0;
  for (const label of targets) {
    label.deferred = Boolean(value);
    label.updatedAt = nowISO();
    try { await db.putLabel(label); } catch (err) { console.warn('[defer] 本機更新失敗', err); }
  }
  // 標記待上傳 → 下一次同步（或現在）用 /api/labels/sync 一次補送，失敗也會保留
  await markLabelDirty(targets.map(label => label.id));
  await syncMatchMetadata();
  if (pendingCount()) toast(`已在本機${value ? '延後' : '取消延後'} ${targets.length} 筆；${pendingCount()} 筆改動待上傳`);
  renderMatchList();
  return targets.length;
}

async function deferSelected(value) {
  const ids = [...state.selectedLabelIds];
  if (!ids.length) {
    toast(`請先勾選要${value ? '延後' : '取消延後'}的標籤`);
    return;
  }
  const count = await setDeferred(ids, value);
  state.selectedLabelIds.clear();
  updateSelectionUI([]);
  renderMatchList();
  toast(value ? `已把 ${count} 個標籤移到最後面` : `已把 ${count} 個標籤移回清單`);
}

async function deferAllUnmatched() {
  const ids = Object.values(state.labels)
    .filter(label => !label.matchedProductName && !label.deferred)
    .map(label => label.id);
  if (!ids.length) {
    toast('目前沒有未配對的標籤');
    return;
  }
  if (!confirm(`把 ${ids.length} 個未配對的標籤全部移到清單最後面？（之後可在「⏳ 已延後」找回）`)) return;
  const count = await setDeferred(ids, true);
  state.matchFilter = 'unmatched';
  document.querySelectorAll('.filter-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.filter === 'unmatched'));
  renderMatchList();
  toast(`已延後 ${count} 個標籤；未配對清單剩 ${Object.values(state.labels).filter(l => !l.matchedProductName && !l.deferred).length} 筆`);
}

/* --------------------------------------------------------- 格式管理（PDF / WDFX） */

function formatOf(label) {
  return String(label.ext || extFromName(label.filename) || '').toLowerCase();
}

function formatSummary() {
  const labels = Object.values(state.labels);
  const pdf = labels.filter(label => formatOf(label) === 'pdf');
  const wdfx = labels.filter(label => formatOf(label) === 'wdfx');
  const hasWdfxTwin = label => {
    const key = labelNameKey(label);
    return labels.some(other => other.id !== label.id && labelNameKey(other) === key && formatOf(other) === 'wdfx');
  };
  return {
    pdf,
    wdfx,
    pdfWithTwin: pdf.filter(hasWdfxTwin),
    pdfWithoutTwin: pdf.filter(label => !hasWdfxTwin(label))
  };
}

// 把配對（含人工鎖定）從一份檔案搬到另一份
async function transferMatch(from, to) {
  to.productId = from.productId ?? null;
  to.matchedProductName = from.matchedProductName || null;
  to.matchSource = from.matchSource || null;
  to.matchScore = from.matchScore ?? null;
  to.matchConfidence = from.matchConfidence || null;
  to.matchGap = from.matchGap ?? null;
  to.matchWhy = from.matchWhy ?? null;
  to.updatedAt = nowISO();

  try { await db.putLabel(to); } catch (err) { console.warn('[format] 本機配對更新失敗', err); }
  const touched = state.products.filter(product => product.labelId === from.id || product.labelId === to.id);
  for (const product of touched) product.labelId = to.id;
  if (touched.length) {
    try { await db.putProducts(touched); } catch (err) { console.warn('[format] 商品連結更新失敗', err); }
  }
  if (state.cloudEnabled && to.uploaded) {
    try {
      await api.patchLabel(to.id, {
        productId: to.productId,
        matchedProductName: to.matchedProductName,
        matchSource: to.matchSource,
        matchScore: to.matchScore,
        matchConfidence: to.matchConfidence,
        matchGap: to.matchGap,
        matchWhy: to.matchWhy
      });
    } catch (err) { console.warn('[format] 雲端配對轉移失敗', err); }
  }
}

// 每一組同名檔案只留 .wdfx，PDF 刪掉（配對先轉移過去）
async function keepOnlyWdfx() {
  const labels = Object.values(state.labels);
  const groups = groupBy(labels, labelNameKey);
  const toDelete = [];
  const transfers = [];
  let groupsHandled = 0;

  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const wdfx = list.filter(label => formatOf(label) === 'wdfx');
    const others = list.filter(label => formatOf(label) !== 'wdfx');
    if (!wdfx.length || !others.length) continue;
    const keeper = wdfx.find(label => label.matchedProductName) || wdfx.slice().sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')))[0];
    const donor = others.find(label => label.matchedProductName);
    if (donor && !keeper.matchedProductName) transfers.push({ from: donor, to: keeper });
    for (const label of others) toDelete.push(label.id);
    groupsHandled += 1;
  }

  if (!toDelete.length) {
    toast('沒有「同時有 PDF 與 .wdfx」的標籤需要處理');
    return;
  }
  const message = `每一組只保留 .wdfx，刪除 ${toDelete.length} 個 PDF（共 ${groupsHandled} 組）？`
    + (transfers.length ? `\n其中 ${transfers.length} 筆配對會先轉移到 .wdfx。` : '')
    + '\n雲端的 PDF 檔案也會一併刪除，無法復原。';
  if (!confirm(message)) return;

  for (const { from, to } of transfers) await transferMatch(from, to);
  const removed = await deleteLabels(toDelete, { silent: true });
  const { pdfWithoutTwin } = formatSummary();
  toast(`已刪除 ${removed} 個 PDF${transfers.length ? `，轉移 ${transfers.length} 筆配對` : ''}`);
  showStatus('pdfStatus', `已刪除 ${removed} 個 PDF；還有 ${pdfWithoutTwin.length} 個 PDF 沒有 .wdfx 版本${pdfWithoutTwin.length ? '（如也要刪除，按「刪除所有 PDF」）' : ''}`, 'warn');
}

async function deleteAllPdf() {
  const { pdf, pdfWithoutTwin } = formatSummary();
  if (!pdf.length) {
    toast('目前沒有 PDF 標籤');
    return;
  }
  const base = `刪除全部 ${pdf.length} 個 PDF 標籤？雲端檔案也會一併刪除，無法復原。`;
  if (!confirm(base)) return;
  if (pdfWithoutTwin.length) {
    const warning = `注意：其中 ${pdfWithoutTwin.length} 個 PDF「沒有 .wdfx 版本」，刪除後就完全沒有檔案了。\n仍要繼續嗎？`;
    if (!confirm(warning)) return;
  }
  const removed = await deleteLabels(pdf.map(label => label.id), { silent: true });
  toast(`已刪除 ${removed} 個 PDF`);
  showStatus('pdfStatus', `已刪除 ${removed} 個 PDF 標籤；目前標籤 ${Object.keys(state.labels).length} 筆`, 'warn');
}

/* ------------------------------------------------------------------ 掃碼台 */
/*
 * 日常用法：掃描槍／相機掃商品條碼 → 直接出這支商品的標籤 → WePrint。
 * 搜尋範圍刻意只限「有標籤的商品」（通常幾百個），而不是 22,481 個商品，
 * 也不會去搜整個檔案庫，所以掃一下就只有一個答案。
 */

const SCAN_RECENT_LIMIT = 12;

function labelPreference(label) {
  // 分數越高越優先：你要印的是 .wdfx（不是 PDF）→ 已上傳 → 較新
  let score = 0;
  const ext = String((label && (formatOf(label) || label.ext)) || '').toLowerCase();
  if (ext && ext !== 'pdf') score += 100;      // 非 PDF（例如 .wdfx）優先
  if (label && label.uploaded) score += 10;
  return score;
}

function labelsByProductId() {
  const map = new Map();
  for (const label of Object.values(state.labels)) {
    if (label.productId == null) continue;
    const id = Number(label.productId);
    const current = map.get(id);
    if (!current) { map.set(id, label); continue; }
    const diff = labelPreference(label) - labelPreference(current);
    if (diff > 0) map.set(id, label);
    else if (diff === 0 && String(label.uploadedAt || '') > String(current.uploadedAt || '')) map.set(id, label);
  }
  return map;
}

function labelForProduct(productId) {
  return labelsByProductId().get(Number(productId)) || null;
}

/** 依條碼找商品：先找完整條碼，再找尾 6 碼（必須唯一）。 */
function findProductByCode(code) {
  const value = String(code || '').trim();
  const digitsOnly = value.replace(/\D/g, '');
  if (!digitsOnly) return null;
  const exact = state.products.find(product =>
    [product.barcode, product.barcode2].some(b => b && String(b).replace(/\D/g, '') === digitsOnly));
  if (exact) return { product: exact, by: 'barcode' };

  if (digitsOnly.length >= 4) {
    const tail = digitsOnly.slice(-6);
    const hits = state.products.filter(product =>
      [product.barcode, product.barcode2].some(b => b && String(b).replace(/\D/g, '').endsWith(tail)));
    if (hits.length === 1) return { product: hits[0], by: 'tail6' };
    if (hits.length > 1) return { product: null, by: 'ambiguous', hits: hits.slice(0, 12) };
  }
  return null;
}

/** 用名稱找「有標籤的商品」（掃碼台只搜這批）。 */
function findLabeledProductsByName(query) {
  const q = compact(query);
  if (!q) return [];
  const byProduct = labelsByProductId();
  const out = [];
  for (const product of state.products) {
    if (!byProduct.has(Number(product.id))) continue;
    if (compact(product.name).includes(q)) out.push(product);
    if (out.length >= 30) break;
  }
  return out;
}

function scanDeskEmpty() {
  const card = $('scanDeskCard');
  if (!card) return;
  card.className = 'scan-card empty';
  card.innerHTML = '<div class="scan-empty">等待掃描…<br><small>用掃描槍／條碼機時，數字會自動打進來</small></div>';
}

function scanDeskShowProduct(product, extra = '') {
  const card = $('scanDeskCard');
  if (!card) return;
  const label = labelForProduct(product.id);
  if (!label) {
    card.className = 'scan-card warn';
    card.innerHTML = `
      <div class="scan-warn-title">⚠️ 這支商品還沒有標籤</div>
      <div class="scan-meta">${escapeHtml(product.name)}${product.barcode ? ` · ${escapeHtml(product.barcode)}` : ''}</div>
      <div class="scan-warn-body">商品庫找得到這支商品，但還沒有對應的標籤檔案。<br>請上傳這支的標籤（或用「配對管理」手動配對）。</div>
      <div class="scan-actions">
        <button class="btn btn-primary" data-scan-action="upload">⬆️ 上傳標籤</button>
        <button class="btn" data-scan-action="match">🔗 去配對管理</button>
      </div>`;
    return;
  }
  const ext = (formatOf(label) || '').toUpperCase();
  const isPdf = (formatOf(label) || '').toLowerCase() === 'pdf';
  card.className = 'scan-card';
  card.innerHTML = `
    <div class="scan-name">${escapeHtml(product.name)}</div>
    <div class="scan-meta">${product.barcode ? `條碼 ${escapeHtml(product.barcode)}` : ''}${extra ? ` · ${escapeHtml(extra)}` : ''}</div>
    <div class="scan-label">📄 ${escapeHtml(label.nameFromFile || label.filename)} <b>${ext}</b></div>
    <div class="scan-actions">
      <button class="btn" data-scan-action="preview" data-id="${escapeHtml(label.id)}">👁 預覽</button>
      <button class="btn btn-primary" data-scan-action="share" data-id="${escapeHtml(label.id)}"${state.scanDeskPreparing ? ' disabled' : ''}>🖨 WePrint</button>
      <button class="btn" data-scan-action="download" data-id="${escapeHtml(label.id)}">⬇ 下載</button>
    </div>
    <div class="scan-meta" id="scanDeskFileHint">${state.scanDeskPreparing ? '正在準備檔案…' : (isPdf ? '⚠️ 這是 PDF 版本（若有 .wdfx 會優先使用 .wdfx）' : '')}</div>`;
  pushScanRecent({ code: product.barcode || '', name: product.name, productId: product.id });
  prefetchScanFile(label);
}

/** 掃到商品時就先抓檔案，讓「WePrint」一按就開分享（iOS 才不會因為等待網路而被擋） */
async function prefetchScanFile(label) {
  if (!label) return;
  state.scanDeskPreparing = true;
  const hint = () => $('scanDeskFileHint');
  try {
    const blob = await getLabelBlob(label);
    state.scanDeskBlob = { id: label.id, blob };
    const el = hint();
    if (el && state.scanDeskBlob && state.scanDeskBlob.id === label.id) {
      el.textContent = '✓ 檔案已準備好，按「WePrint」直接開分享';
    }
  } catch (err) {
    state.scanDeskBlob = null;
    const el = hint();
    if (el) {
      el.innerHTML = `⚠️ ${escapeHtml(err.message)}<br><span style="color:#b91c1c">可先按「下載」或等雲端恢復</span>`;
    }
  } finally {
    state.scanDeskPreparing = false;
    const btn = document.querySelector('#scanDeskCard [data-scan-action="share"]');
    if (btn) btn.disabled = false;
  }
}

function scanDeskNotFound(code) {
  const card = $('scanDeskCard');
  if (!card) return;
  card.className = 'scan-card warn';
  card.innerHTML = `
    <div class="scan-warn-title">❓ 商品庫沒有這個條碼</div>
    <div class="scan-meta">${escapeHtml(code)}</div>
    <div class="scan-warn-body">商品資料庫沒有這個條碼，可能是新商品還沒加進 Excel，或條碼打錯。</div>
    <div class="scan-actions">
      <button class="btn btn-primary" data-scan-action="upload">⬆️ 上傳標籤</button>
    </div>`;
}

/** 掃碼台主要入口：條碼 → 商品 + 標籤；純文字 → 只搜「有標籤的商品」。 */
function scanDeskLookup(rawCode) {
  const input = $('scanDeskInput');
  const code = String(rawCode == null ? (input ? input.value : '') : rawCode).trim();
  if (!code) {
    scanDeskEmpty();
    return null;
  }

  const hasDigit = /\d/.test(code);
  const looksLikeBarcode = hasDigit && !/\p{L}/u.test(code);

  if (!looksLikeBarcode) {
    const matches = findLabeledProductsByName(code);
    if (!matches.length) {
      scanDeskNotFound(code);
      return null;
    }
    if (matches.length === 1) {
      scanDeskShowProduct(matches[0], '用名稱找到');
      return matches[0];
    }
    const card = $('scanDeskCard');
    card.className = 'scan-card';
    card.innerHTML = `
      <div class="scan-name">找到 ${matches.length} 支有標籤的商品</div>
      <div class="scan-meta">按一下選擇</div>
      <div class="scan-hit">${matches.slice(0, 12).map(p =>
        `<button class="btn" data-scan-action="pick" data-id="${escapeHtml(String(p.id))}">${escapeHtml(p.name)}</button>`).join('')}</div>`;
    return null;
  }

  const found = findProductByCode(code);
  if (!found) {
    scanDeskNotFound(code);
    return null;
  }
  if (found.by === 'ambiguous') {
    const card = $('scanDeskCard');
    card.className = 'scan-card';
    card.innerHTML = `
      <div class="scan-name">尾 6 碼 ${escapeHtml(code)} 對到多支商品</div>
      <div class="scan-meta">請掃完整條碼，或按一下選擇</div>
      <div class="scan-hit">${found.hits.map(p =>
        `<button class="btn" data-scan-action="pick" data-id="${escapeHtml(String(p.id))}">${escapeHtml(p.name)}${p.barcode ? ` · ${escapeHtml(p.barcode)}` : ''}</button>`).join('')}</div>`;
    return null;
  }
  scanDeskShowProduct(found.product, found.by === 'tail6' ? '用尾 6 碼找到' : '');
  return found.product;
}

async function loadScanRecent() {
  try {
    const raw = await db.getMeta('scanDeskRecent', null);
    state.scanRecent = Array.isArray(raw) ? raw.slice(0, SCAN_RECENT_LIMIT) : [];
  } catch {
    state.scanRecent = [];
  }
  renderScanRecent();
}

function pushScanRecent(entry) {
  if (!entry || !entry.name) return;
  const list = (state.scanRecent || []).filter(item => item.productId !== entry.productId);
  list.unshift({ ...entry, at: Date.now() });
  state.scanRecent = list.slice(0, SCAN_RECENT_LIMIT);
  db.setMeta('scanDeskRecent', state.scanRecent).catch(() => {});
  renderScanRecent();
}

function relativeTime(ms) {
  const diff = Date.now() - Number(ms || 0);
  if (diff < 60 * 1000) return '剛剛';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分鐘前`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小時前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

function renderScanRecent() {
  const wrap = $('scanDeskRecent');
  const listWrap = $('scanDeskRecentWrap');
  if (!wrap) return;
  const list = state.scanRecent || [];
  if (!list.length) {
    if (listWrap) listWrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }
  if (listWrap) listWrap.hidden = false;
  wrap.innerHTML = list.map(item => `
    <div class="scan-item" data-scan-recent="${escapeHtml(String(item.productId))}">
      <span>${escapeHtml(item.name)}</span>
      <span class="when">${relativeTime(item.at)}</span>
    </div>`).join('');
}

function updateScanDeskSummary() {
  const el = $('scanDeskSummary');
  if (!el) return;
  const labeled = labelsByProductId().size;
  const total = Object.keys(state.labels).length;
  const unmatched = total - labeled;
  el.textContent = `可掃描 ${labeled} 支有標籤的商品（商品庫共 ${state.products.length.toLocaleString()} 支）`
    + (unmatched > 0 ? ` · 還有 ${unmatched} 個標籤未配對` : ' · 全部標籤已配對');
}

function openScanDeskTab() {
  updateScanDeskSummary();
  renderScanRecent();
  const input = $('scanDeskInput');
  if (input) {
    input.focus();
    input.select();
  }
}

/* ------------------------------------------------------- 備份／匯出／診斷 */

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 5000);
}

function timestampForFile() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** 商品 + 配對現況（給同事看的 Excel） */
function buildExportRows() {
  const labelsByProduct = new Map();
  for (const label of Object.values(state.labels)) {
    if (label.productId == null) continue;
    if (!labelsByProduct.has(Number(label.productId))) labelsByProduct.set(Number(label.productId), label);
  }
  return state.products.map(product => {
    const label = labelsByProduct.get(Number(product.id));
    return {
      商品名稱: product.name,
      條碼: product.barcode || '',
      第二條碼: product.barcode2 || '',
      有標籤: label ? '是' : '否',
      標籤名稱: label ? (label.nameFromFile || label.filename) : '',
      標籤檔名: label ? label.filename : '',
      配對方式: label ? (label.matchSource === 'manual' ? '人工' : label.matchSource || '') : '',
      信心: label ? (label.matchConfidence || '') : ''
    };
  });
}

function exportExcel() {
  if (!state.products.length) throw new Error('本機沒有商品資料，請先上傳 Excel');
  const rows = buildExportRows();
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), '商品與配對');
  const unmatched = Object.values(state.labels).filter(l => !l.matchedProductName);
  if (unmatched.length) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(unmatched.map(l => ({
      標籤名稱: l.nameFromFile || l.filename,
      檔名: l.filename,
      格式: (formatOf(l) || '').toUpperCase(),
      已延後: l.deferred ? '是' : '否',
      上傳時間: l.uploadedAt || ''
    }))), '未配對標籤');
  }
  const buffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  downloadBlob(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    `商品配對備份_${timestampForFile()}.xlsx`);
  return rows.length;
}

function exportJsonBackup() {
  const payload = {
    format: 'product-label-app-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    productCount: state.products.length,
    labelCount: Object.keys(state.labels).length,
    products: state.products.map(p => ({ id: p.id, name: p.name, barcode: p.barcode || '', barcode2: p.barcode2 || '' })),
    labels: Object.values(state.labels).map(l => ({
      id: l.id, filename: l.filename, nameFromFile: l.nameFromFile, hash: l.hash || null,
      size: l.size || 0, ext: l.ext || null, uploadedAt: l.uploadedAt || null,
      productId: l.productId ?? null, matchedProductName: l.matchedProductName || null,
      matchSource: l.matchSource || null, matchConfidence: l.matchConfidence || null,
      matchScore: l.matchScore ?? null, deferred: Boolean(l.deferred), uploaded: Boolean(l.uploaded)
    }))
  };
  downloadBlob(new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' }),
    `完整備份_${timestampForFile()}.json`);
  return payload.labels.length;
}

function toCsv(rows) {
  const escape = value => {
    const text = value == null ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return rows.map(row => row.map(escape).join(',')).join('\r\n');
}

function exportUnmatchedCsv() {
  const rows = [['標籤名稱', '檔名', '格式', '已延後', '上傳時間', '最接近的商品', '相似度分數', '信心', '原因']];
  for (const label of Object.values(state.labels)) {
    if (label.matchedProductName) continue;
    const best = diagnoseLabel(label);
    rows.push([
      label.nameFromFile || label.filename,
      label.filename,
      (formatOf(label) || '').toUpperCase(),
      label.deferred ? '是' : '否',
      label.uploadedAt || '',
      best ? best.product.name : '',
      best ? Math.round(best.score) : '',
      best ? best.confidence : '',
      best ? best.why.join('、') : '沒有任何接近的商品'
    ]);
  }
  downloadBlob(new Blob(['\ufeff' + toCsv(rows)], { type: 'text/csv;charset=utf-8' }),
    `未配對清單_${timestampForFile()}.csv`);
  return rows.length - 1;
}

/** 對單一標籤做配對診斷：最接近的兩個商品與原因 */
function diagnoseLabel(label) {
  const name = `${label.nameFromFile || label.filename || ''}`;
  try {
    const result = matchFileName(state.matchIndex || buildIndex(state.products), name, {
      manualLabelIds: manualLabelIdSet(),
      currentLabelId: label.id
    });
    if (!result) return null;
    return {
      product: { id: result.product.id, name: result.product.name },
      score: result.score,
      confidence: result.confidence,
      why: result.why || [],
      second: result.secondBest
        ? { name: result.secondBest.product.name, score: Math.round(result.secondBest.score) }
        : null,
      gap: Math.round(result.gap || 0)
    };
  } catch (err) {
    console.warn('[diagnose] 失敗', label.id, err);
    return null;
  }
}

function exportDiagnostics() {
  const rows = [['標籤名稱', '目前狀態', '最接近的商品', '分數', '信心', '與第二名的差距', '原因', '第二名商品', '第二名分數', '判斷']];
  let unmatched = 0;
  let noCandidate = 0;
  for (const label of Object.values(state.labels)) {
    if (label.matchedProductName) continue;
    unmatched++;
    const best = diagnoseLabel(label);
    if (!best) noCandidate++;
    rows.push([
      label.nameFromFile || label.filename,
      label.deferred ? '已延後' : '未配對',
      best ? best.product.name : '',
      best ? Math.round(best.score) : 0,
      best ? best.confidence : '',
      best ? best.gap : '',
      best ? best.why.join('、') : '',
      best && best.second ? best.second.name : '',
      best && best.second ? best.second.score : '',
      !best ? '商品庫可能沒有這支商品'
        : best.confidence === 'high' ? '可自動配對（按「重新配對」）'
          : best.confidence === 'review' ? '請人工確認'
            : '分數太低，建議手動配對'
    ]);
  }
  downloadBlob(new Blob(['\ufeff' + toCsv(rows)], { type: 'text/csv;charset=utf-8' }),
    `配對診斷_${timestampForFile()}.csv`);
  return { unmatched, noCandidate };
}

function openToolsModal() {
  const modal = $('toolsModal');
  if (!modal) return;
  const pending = pendingCount();
  $('toolsStatus').textContent = `商品 ${state.products.length.toLocaleString()} 筆、標籤 ${Object.keys(state.labels).length} 筆`
    + `、未配對 ${Object.values(state.labels).filter(l => !l.matchedProductName).length} 筆`
    + (pending ? `、待上傳 ${pending} 筆` : '');
  modal.classList.add('show');
}

function closeToolsModal() {
  const modal = $('toolsModal');
  if (modal) modal.classList.remove('show');
}

/* ------------------------------------------------- 清除雲端資料（危險操作） */

function openClearCloudModal() {
  if (!state.cloudEnabled) {
    toast('雲端未連線，無法清除雲端資料');
    return;
  }
  const labels = Object.keys(state.labels).length;
  const products = state.products.length;
  $('clearCloudCounts').innerHTML = `目前雲端（以畫面上的資料估算）：<b>${labels.toLocaleString()}</b> 個標籤、`
    + `<b>${products.toLocaleString()}</b> 個商品。`;
  $('clearCloudConfirmInput').value = '';
  $('clearCloudConfirmBtn').disabled = true;
  document.querySelector('input[name="clearScope"][value="labels"]').checked = true;
  $('clearCloudModal').classList.add('show');
}

function closeClearCloudModal() {
  $('clearCloudModal').classList.remove('show');
  $('clearCloudConfirmInput').value = '';
}

function currentClearScope() {
  const checked = document.querySelector('input[name="clearScope"]:checked');
  return checked ? checked.value : 'labels';
}

async function runClearCloud() {
  const scope = currentClearScope();
  const typed = $('clearCloudConfirmInput').value.trim();
  if (typed !== '清除') {
    toast('請先輸入「清除」兩個字');
    return;
  }
  const scopeText = scope === 'labels' ? '所有標籤與 PDF（商品保留）'
    : scope === 'products' ? '所有商品（標籤與 PDF 保留）'
      : '標籤、PDF 與商品（全部）';
  if (!confirm(`確定要清除${scopeText}？此動作無法復原。`)) return;

  const button = $('clearCloudConfirmBtn');
  button.disabled = true;
  button.textContent = '清除中…';
  try {
    const result = await api.clearCloud({ scope, confirm: typed });

    // 本機一起清，避免下次同步又把舊資料傳回去
    if (scope === 'labels' || scope === 'all') {
      try {
        await db.clearLabels();
        await db.clearBlobs();
      } catch (err) { console.warn('[clear] 本機標籤清除失敗', err); }
      state.labels = {};
      state.selectedLabelIds.clear();
      for (const product of state.products) product.labelId = null;
    }
    if (scope === 'products' || scope === 'all') {
      try { await db.clearProducts(); } catch (err) { console.warn('[clear] 本機商品清除失敗', err); }
      state.products = [];
      state.remoteProducts = null;
    }
    try {
      pipeline.setProducts(state.products);
      pipeline.setLabels(state.labels);
      matcher.setProducts(state.products);
      matcher.setManualLabelIds(manualLabelIdSet());
    } catch { /* ignore */ }
    updateStats();
    renderMatchList();
    closeClearCloudModal();

    toast(`已清除：標籤 ${result.deletedLabels || 0}、商品 ${result.deletedProducts || 0}、檔案 ${result.deletedObjects || 0}`);
    showStatus('cloudStatus', `雲端資料已清除（標籤 ${result.deletedLabels || 0}、商品 ${result.deletedProducts || 0}、R2 檔案 ${result.deletedObjects || 0}）`, 'warn');
    if (window.app && typeof window.app.reloadCloud === 'function') window.app.reloadCloud();
  } catch (err) {
    toast(`清除失敗：${err.message}`);
    showStatus('cloudStatus', `清除失敗：${humanizeCloudError(err.message)}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = '確定清除';
  }
}

/* ------------------------------------------------------- 編輯標籤視窗 */

function openEditLabelModal(id) {
  const label = state.labels[id];
  if (!label) return;
  state.editingLabelId = id;
  $('editLabelOrig').textContent = `原始檔名：${label.filename || '（無）'}`;
  $('editLabelNameInput').value = label.nameFromFile || label.filename || '';
  const info = $('editLabelMatchInfo');
  info.textContent = label.matchedProductName
    ? `目前配對：${label.matchedProductName}${label.matchSource === 'manual' ? '（人工）' : '（自動）'}`
    : '目前尚未配對任何商品';
  $('editLabelModal').classList.add('show');
}

function closeEditLabelModal() {
  $('editLabelModal').classList.remove('show');
  state.editingLabelId = null;
}

function renderMatchList() {
  const el = $('matchList');
  if (!el) return;
  const all = Object.values(state.labels).map(label => ({ ...label }));
  const dups = duplicateMap(all);
  const dupExtras = extraDuplicateIds(all);

  const passesFilter = l => {
    switch (state.matchFilter) {
      case 'matched': return Boolean(l.matchedProductName);
      case 'review': return l.matchConfidence === 'review';
      case 'sizereview': return isSizeReview(l);
      case 'unmatched': return !l.matchedProductName && !l.deferred;
      case 'deferred': return Boolean(l.deferred);
      case 'dup': return dups.has(l.id);
      default: return true;
    }
  };
  const filtered = all
    .filter(passesFilter)
    .filter(l => {
      if (!state.matchQuery) return true;
      const q = normalize(state.matchQuery);
      return normalize(`${l.nameFromFile || ''} ${l.matchedProductName || ''}`).includes(q);
    });

  filtered.sort((a, b) => {
    // 「稍後處理」的標籤一律壓到最後
    const byDefer = Number(Boolean(a.deferred)) - Number(Boolean(b.deferred));
    if (byDefer !== 0 && state.matchSort !== 'deferred') return byDefer;
    if (state.matchFilter === 'dup') {
      // 同一組重複要排在一起，方便一眼比較
      const byGroup = labelDupKey(a).localeCompare(labelDupKey(b));
      if (byGroup !== 0) return byGroup;
    }
    return state.matchSort === 'name'
      ? normalize(a.nameFromFile).localeCompare(normalize(b.nameFromFile), 'zh-Hant')
      : state.matchSort === 'newest'
        ? String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || ''))
        : Number(!a.matchedProductName) - Number(!b.matchedProductName);
  });

  const visibleIds = new Set(filtered.map(l => l.id));
  for (const id of [...state.selectedLabelIds]) if (!visibleIds.has(id)) state.selectedLabelIds.delete(id);

  const formatInfo = $('formatInfo');
  if (formatInfo) {
    const labels = Object.values(state.labels);
    const pdfCount = labels.filter(label => formatOf(label) === 'pdf').length;
    const wdfxCount = labels.filter(label => formatOf(label) === 'wdfx').length;
    const otherCount = labels.length - pdfCount - wdfxCount;
    formatInfo.textContent = labels.length
      ? `格式：PDF ${pdfCount} 個 · WDFX ${wdfxCount} 個${otherCount ? ` · 其他 ${otherCount} 個` : ''}`
      : '';
    const wdfxBtn = $('keepWdfxBtn');
    const pdfBtn = $('deletePdfBtn');
    if (wdfxBtn) wdfxBtn.disabled = !pdfCount;
    if (pdfBtn) pdfBtn.disabled = !pdfCount;
  }

  const dupGroups = new Set([...dups.keys()].map(id => labelDupKey(state.labels[id] || {}))).size;
  const deferredTotal = all.filter(x => x.deferred).length;
  const deferredCountEl = $('deferredCount');
  if (deferredCountEl) deferredCountEl.textContent = String(deferredTotal);
  $('matchSummary').textContent = `顯示 ${filtered.length} / ${all.length} 個標籤 · 已配對 ${all.filter(x => x.matchedProductName).length}`
    + ` · 待確認 ${all.filter(x => x.matchConfidence === 'review').length}`
    + ` · 未配對 ${all.filter(x => !x.matchedProductName && !x.deferred).length}`
    + (deferredTotal ? ` · 已延後 ${deferredTotal}` : '')
    + (dupExtras.length ? ` · 重複 ${dupGroups} 組（多出 ${dupExtras.length} 筆）` : '');

  const sizeReviewCountEl = $('sizeReviewCount');
  if (sizeReviewCountEl) sizeReviewCountEl.textContent = String(all.filter(isSizeReview).length);
  const acceptCountEl = $('acceptCount');
  if (acceptCountEl) acceptCountEl.textContent = String(all.filter(hasSuggestion).length);

  const dupCountEl = $('dupCount');
  if (dupCountEl) dupCountEl.textContent = String(dupExtras.length);
  const banner = $('dupBanner');
  if (banner) {
    const text = $('dupBannerText');
    if (dupExtras.length && state.matchFilter !== 'dup') {
      banner.style.display = '';
      const sameContent = [...dups.values()].filter(info => info.type === 'content').length;
      const sameName = [...dups.values()].filter(info => info.type === 'name').length;
      if (text) text.innerHTML = `<b>${dupGroups}</b> 組重複、<b>${dupExtras.length}</b> 筆多餘`
        + `（同內容 ${sameContent} · 同名不同檔 ${sameName}）`
        + '<br>要指定留哪一筆，用卡片上的「保留這筆」。';
    } else if (!dupExtras.length) {
      banner.style.display = 'none';
    } else {
      banner.style.display = 'none';
    }
  }

  if (!filtered.length) {
    el.innerHTML = '<div class="empty"><div class="icon">📄</div>沒有符合條件的項目</div>';
    updateSelectionUI([]);
    return;
  }

  const shown = filtered.slice(0, state.renderLimit);
  el.innerHTML = shown.map(l => {
    const linked = l.matchedProductName;
    const manual = l.matchSource === 'manual';
    const selected = state.selectedLabelIds.has(l.id);
    return `<div class="label-item${selected ? ' is-selected' : ''}">
      <div class="label-top">
        <label class="label-check" aria-label="選取此標籤"><input class="match-check" type="checkbox" data-label-id="${escapeHtml(l.id)}" ${selected ? 'checked' : ''}></label>
        <div class="fname">${escapeHtml(l.nameFromFile || l.filename)}</div>
      </div>
      ${linked ? `<div class="linked-line">✅ 已配對：<span class="txt">${escapeHtml(linked)}</span></div>` : ''}
      <div class="meta">
        ${linked ? '' : '<span class="tag-no">未配對</span>'}
        ${manual ? '<span class="tag-warn">人工鎖定</span>' : ''}
        ${l.matchConfidence === 'review' ? '<span class="tag-warn">待確認</span>' : ''}
        ${l.deferred ? '<span class="tag-warn">⏳ 已延後</span>' : ''}
        ${l.hasLocalBlob ? '<span class="tag-offline">本機可離線</span>' : (l.uploaded ? '<span class="tag-offline">雲端</span>' : '')}
        ${(() => { const kind = labelKind(l); const ext = (l.ext || extFromName(l.filename) || '').toUpperCase();
          if (kind === 'pdf' || !ext) return '';
          return `<span class="tag-warn">${escapeHtml(ext)}${kind === 'image' ? '（可預覽）' : '（不支援預覽）'}</span>`; })()}
        ${l.matchScore && !manual ? `<span>信心 ${l.matchScore}${l.matchGap != null ? ` · 差距 ${l.matchGap}` : ''}</span>` : ''}
      </div>
      ${dups.get(l.id) ? `<div><span class="tag-dup">${dups.get(l.id).type === 'content' ? '重複' : '同名'} ×${dups.get(l.id).size}</span></div>` : ''}
      ${l.matchWhy && !manual ? `<div class="score-note">判斷依據：${escapeHtml(l.matchWhy)}</div>` : ''}
      <div class="label-actions">
        ${linked
          ? `<button class="btn btn-outline btn-sm" data-action="unlink" data-id="${escapeHtml(l.id)}">解除配對</button>
             <button class="btn btn-primary btn-sm" data-action="match" data-id="${escapeHtml(l.id)}">重新配對</button>`
          : `<button class="btn btn-primary btn-sm" data-action="match" data-id="${escapeHtml(l.id)}">手動配對</button>`}
        ${l.matchConfidence === 'review' && l.productId ? `<button class="btn btn-primary btn-sm" data-action="accept" data-id="${escapeHtml(l.id)}">✅ 採用建議</button>` : ''}
        <button class="btn btn-outline btn-sm" data-action="preview" data-id="${escapeHtml(l.id)}">預覽</button>
        <button class="btn btn-outline btn-sm" data-action="${l.deferred ? 'undefer' : 'defer'}" data-id="${escapeHtml(l.id)}">${l.deferred ? '↩️ 取消延後' : '⏳ 稍後處理'}</button>
        <button class="btn btn-outline btn-sm" data-action="edit" data-id="${escapeHtml(l.id)}">✏️ 編輯</button>
        <button class="btn btn-danger btn-sm" data-action="delete" data-id="${escapeHtml(l.id)}">刪除</button>
        ${dups.get(l.id) ? `<button class="btn btn-primary btn-sm" data-action="keep" data-id="${escapeHtml(l.id)}">保留這筆，刪除其他 ${dups.get(l.id).size - 1} 筆</button>` : ''}
      </div>
    </div>`;
  }).join('');

  if (filtered.length > shown.length) {
    const more = document.createElement('button');
    more.className = 'btn btn-outline more-btn';
    more.textContent = `顯示更多（還有 ${filtered.length - shown.length} 個）`;
    more.addEventListener('click', () => {
      state.renderLimit += 100;
      renderMatchList();
    });
    el.appendChild(more);
  }
  updateSelectionUI(shown.map(l => l.id));
}

function updateSelectionUI(visibleIds = []) {
  const count = state.selectedLabelIds.size;
  const countEl = $('selectedCount');
  if (countEl) countEl.textContent = `已選 ${count} 項`;
  const select = $('selectVisibleBtn');
  if (select) {
    select.checked = visibleIds.length > 0 && visibleIds.every(id => state.selectedLabelIds.has(id));
    select.indeterminate = count > 0 && !select.checked;
  }
  const clear = $('clearSelectionBtn');
  if (clear) clear.disabled = count === 0;
}

function updateStats() {
  if (typeof updateScanDeskSummary === 'function') { try { updateScanDeskSummary(); } catch { /* ignore */ } }
  $('statProducts').textContent = state.products.length;
  $('statLabels').textContent = Object.keys(state.labels).length;
  $('statMatched').textContent = Object.values(state.labels).filter(l => l.matchedProductName).length;
  const usage = $('storageInfo');
  if (usage) {
    db.storageEstimate().then(estimate => {
      if (!estimate || !estimate.quota) {
        usage.textContent = '';
        return;
      }
      usage.textContent = `本機已用 ${formatBytes(estimate.usage || 0)} / 可用約 ${formatBytes(estimate.quota || 0)}`;
    }).catch(() => {});
  }
}

/* ---------------------------------------------------------- 手動配對視窗 */

let modalProductCache = [];
let modalSearchTimer = null;

function renderModalProducts(list) {
  const el = $('modalProductList');
  if (!list.length) {
    el.innerHTML = '<div class="empty">找不到商品</div>';
    return;
  }
  el.innerHTML = list.slice(0, 40).map(p => `
    <div class="picker-row">
      <div>
        <div class="picker-name">${escapeHtml(p.name)}</div>
        <div class="picker-meta">${escapeHtml(p.barcode || '')}${p.barcode2 ? ` / ${escapeHtml(p.barcode2)}` : ''}</div>
      </div>
      <button class="btn btn-primary btn-sm" data-pick="${escapeHtml(String(p.id))}">選擇</button>
    </div>`).join('');
}

function openMatchModal(id) {
  const label = state.labels[id];
  if (!label) return;
  state.currentMatchLabelId = id;
  $('modalLabelName').textContent = `為「${label.nameFromFile || label.filename}」選擇商品`;
  $('modalSearchInput').value = '';
  modalProductCache = state.products.slice(0, 40);
  renderModalProducts(modalProductCache);
  $('matchModal').classList.add('show');
}

function closeMatchModal() {
  $('matchModal').classList.remove('show');
  state.currentMatchLabelId = null;
}

async function persistLabelEverywhere(label) {
  await db.putLabel(label);
  await markLabelDirty([label.id]);
  if (state.cloudEnabled && label.uploaded) {
    try {
      await api.patchLabel(label.id, {
        productId: label.productId ?? null,
        matchedProductName: label.matchedProductName || null,
        matchSource: label.matchSource || null,
        matchScore: label.matchScore ?? null,
        matchConfidence: label.matchConfidence || null,
        matchGap: label.matchGap ?? null,
        matchWhy: label.matchWhy || null
      });
      await clearLabelDirty([label.id]);
    } catch (err) {
      toast(`已存本機；雲端暫時不可用，已記錄待上傳（${humanizeCloudError(err.message)}）`);
    }
  }
}

async function confirmMatch(productId) {
  const label = state.labels[state.currentMatchLabelId];
  const product = state.products.find(p => p.id === productId);
  if (!label || !product) return;
  for (const p of state.products) if (p.labelId === label.id) p.labelId = null;
  product.labelId = label.id;
  label.productId = product.id;
  label.matchedProductName = product.name;
  label.matchSource = 'manual';
  label.matchConfidence = 'high';
  label.matchScore = null;
  label.matchGap = null;
  label.matchWhy = '人工配對';
  label.updatedAt = nowISO();
  closeMatchModal();
  await persistLabelEverywhere(label);
  await db.putProducts([product]);
  matcher.setManualLabelIds(manualLabelIdSet());
  updateStats();
  renderMatchList();
  toast(`已配對：${product.name}`);
}

/** 「待確認」而且規格（重量／容量）跟建議商品不同 → 這批最不該盲點確認 */
function isSizeReview(label) {
  if (!label || label.matchConfidence !== 'review') return false;
  if (/重量／容量不同/.test(label.matchWhy || '')) return true;
  try {
    return sizeConflict(label.nameFromFile || label.filename || '', label.matchedProductName || '');
  } catch { return false; }
}

/** 待確認的標籤是否「有建議可以採用」 */
function hasSuggestion(label) {
  return Boolean(label && label.matchConfidence === 'review' && label.productId && label.matchedProductName);
}

/**
 * 採用系統建議：把「待確認」的建議配對鎖成人工配對。
 * 鎖成人工（matchSource = 'manual'）之後，之後自動／批次重新配對都不會再改動它。
 */
async function acceptSuggestion(id) {
  const label = state.labels[id];
  if (!label) return false;
  if (!label.productId || !label.matchedProductName) return false;

  const product = state.products.find(p => p.id === label.productId) || null;
  for (const p of state.products) {
    if (p.id !== label.productId && p.labelId === label.id) p.labelId = null;
  }
  if (product) {
    product.labelId = label.id;
    label.matchedProductName = product.name;
  }
  label.matchSource = 'manual';
  label.matchConfidence = 'high';
  label.matchScore = null;
  label.matchGap = null;
  label.matchWhy = '人工確認（採用系統建議）';
  label.updatedAt = nowISO();

  await persistLabelEverywhere(label);
  if (product) {
    try { await db.putProducts([product]); } catch (err) { console.warn('[match] 商品連結儲存失敗', err); }
  }
  return true;
}

/** 批次採用：只處理「有建議」的，未配對的不會被亂配 */
async function acceptSelectedSuggestions(ids) {
  const targets = (ids || []).map(id => state.labels[id]).filter(Boolean);
  const usable = targets.filter(hasSuggestion);
  let done = 0;
  for (const label of usable) {
    try {
      if (await acceptSuggestion(label.id)) done += 1;
    } catch (err) {
      console.warn('[match] 採用建議失敗', label.id, err);
    }
  }
  if (done) {
    matcher.setManualLabelIds(manualLabelIdSet());
    updateStats();
    renderMatchList();
    syncMatchMetadata().catch(() => {});
  }
  return { done, skipped: targets.length - done };
}

async function unlinkLabel(id) {
  const label = state.labels[id];
  if (!label) return;
  const cleared = [];
  for (const p of state.products) {
    if (p.labelId === id) {
      p.labelId = null;
      cleared.push(p);
    }
  }
  label.matchedProductName = null;
  label.matchSource = null;
  label.matchScore = null;
  label.matchConfidence = null;
  label.matchGap = null;
  label.matchWhy = null;
  label.productId = null;
  label.updatedAt = nowISO();
  await persistLabelEverywhere(label);
  if (cleared.length) await db.putProducts(cleared);
  matcher.setManualLabelIds(manualLabelIdSet());
  updateStats();
  renderMatchList();
  toast('已解除配對');
}

/* -------------------------------------------------------------- 取得 PDF */

async function getLabelBlob(label) {
  if (!label) throw new Error('找不到標籤');
  if (state.blobCache.has(label.id)) return state.blobCache.get(label.id);
  let blob = null;
  if (label.hash) {
    const record = await db.getBlobRecord(label.hash);
    if (record && record.blob) blob = record.blob;
  }
  if (!blob && (label.uploaded || label.remote)) {
    const response = await fetch(api.labelFileUrl(label.id), { cache: 'no-store' });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json()).error || ''; } catch { /* ignore */ }
      throw new Error(humanizeCloudError(detail || `雲端回應 ${response.status}`));
    }
    blob = await response.blob();
  }
  if (!blob) throw new Error('這個檔案不在這台裝置上，雲端也暫時拿不到');
  // 只保留最近 3 個在記憶體，避免 iPhone 記憶體爆掉
  if (state.blobCache.size >= 3) state.blobCache.delete(state.blobCache.keys().next().value);
  state.blobCache.set(label.id, blob);
  return blob;
}

function asFile(blob, name, type) {
  const filename = String(name || 'label.pdf');
  const lower = filename.toLowerCase();
  const guessed = lower.endsWith('.pdf') ? 'application/pdf'
    : /\.(png|jpe?g|webp|gif)$/.test(lower) ? `image/${lower.split('.').pop().replace('jpg', 'jpeg')}`
      : 'application/octet-stream';
  return new File([blob], filename, { type: type || guessed });
}

/**
 * 檔案類型一律以「副檔名」為準。
 * 為什麼：早期 .wdfx 被存成 mime=application/pdf，於是手機下載會變成 PDF、
 * 或 WePrint 收到的類型不對而拒絕開啟。這裡強制修正。
 */
function labelMime(label) {
  const name = String((label && (label.filename || label.nameFromFile)) || '');
  const fromName = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  const ext = fromName || String((label && label.ext) || '').toLowerCase();
  if (ext === 'pdf') return 'application/pdf';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return `image/${ext === 'jpg' ? 'jpeg' : ext}`;
  return 'application/octet-stream';
}

function fallbackDownload(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  const ua = navigator.userAgent || '';
  const hint = /Android/i.test(ua)
    ? '已下載到「下載」資料夾：點該檔案 →「開啟方式」→ 選微打 / WePrint'
    : /iPhone|iPad|iPod/i.test(ua)
      ? '已儲存到「檔案」App：長按檔案 → 分享 → 選微打 / WePrint'
      : '已下載，請用 WePrint / 微打 開啟';
  toast(hint, 5200);
}

function fileNameFor(label) {
  const name = String((label && (label.filename || '')) || '');
  if (name.includes('.')) return name;
  const ext = (label && label.ext) || 'pdf';
  return `${name || 'label'}.${ext}`;
}

/** 有 blob 就直接分享／下載；沒有才去抓（iOS 分享必須在使用者點擊的當下） */
async function shareLabel(id, providedBlob) {
  const label = state.labels[id];
  if (!label) {
    toast('找不到標籤資料');
    return;
  }
  const filename = fileNameFor(label);
  const mime = labelMime(label);
  try {
    if (!providedBlob && !state.blobCache.has(id)) {
      // 先給使用者「正在準備」的回饋，避免看起來沒反應
      toast(`正在準備 ${filename}…`, 1200);
    }
    const blob = providedBlob || await getLabelBlob(label);
    // 先用手上正確的類型（.wdfx → octet-stream）。
    // 若系統不接受（有些 App 只出現在 PDF 類型下），才用 application/pdf 再試一次，
    // 但檔名仍然是 .wdfx —— 使用者要的是 .wdfx，不是 PDF。
    const typeCandidates = mime === 'application/pdf' ? [mime] : [mime, 'application/pdf'];
    if (navigator.share) {
      for (const type of typeCandidates) {
        const file = asFile(blob, filename, type);
        const acceptable = !navigator.canShare || navigator.canShare({ files: [file] });
        if (!acceptable) continue;
        await navigator.share({ files: [file], title: label.nameFromFile || filename });
        toast('已開啟分享選單，選「微打 / WePrint」即可');
        return;
      }
    }
    fallbackDownload(asFile(blob, filename, mime));
  } catch (err) {
    if (err && err.name === 'AbortError') return;         // 使用者取消分享
    toast(`無法取得檔案：${err.message}`);
  }
}

/* -------------------------------------------------------------- PDF 預覽 */

async function loadPdfJs() {
  if (window.pdfjsLib) return window.pdfjsLib;
  try {
    const module = await import('../vendor/pdfjs/pdf.min.mjs');
    module.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.mjs';
    window.pdfjsLib = module;
    return module;
  } catch (err) {
    console.error('PDF.js 載入失敗', err);
    return null;
  }
}

async function renderPreviewPage() {
  const { pdf, page } = state.preview;
  if (!pdf) return;
  const stage = $('previewStage');
  stage.innerHTML = `<div class="preview-loading">載入第 ${page} 頁…</div>`;
  try {
    const pageObj = await pdf.getPage(page);
    const viewport = pageObj.getViewport({ scale: 1.35 });
    const ratio = window.devicePixelRatio || 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.maxWidth = '100%';
    await pageObj.render({ canvasContext: canvas.getContext('2d'), viewport: pageObj.getViewport({ scale: 1.35 * ratio }) }).promise;
    stage.innerHTML = '';
    stage.appendChild(canvas);
    $('pageInfo').textContent = `第 ${page} / ${pdf.numPages} 頁`;
    $('prevPageBtn').disabled = page <= 1;
    $('nextPageBtn').disabled = page >= pdf.numPages;
  } catch (err) {
    stage.innerHTML = '<div class="preview-loading">此 PDF 無法在內嵌預覽，請使用「在系統開啟」或下載。</div>';
  }
}

async function previewLabel(id) {
  const label = state.labels[id];
  if (!label) {
    toast('找不到標籤資料');
    return;
  }
  try {
    const blob = await getLabelBlob(label);
    closePreview();
    state.preview.labelId = id;
    state.preview.url = URL.createObjectURL(blob);
    state.preview.page = 1;
    state.preview.pdf = null;
    $('previewTitle').textContent = label.nameFromFile || label.filename || '標籤預覽';
    $('previewStage').innerHTML = '<div class="preview-loading">準備預覽中…</div>';
    $('previewModal').classList.add('show');

    const kind = labelKind(label);

    if (kind === 'image') {
      closePdfPreviewOnly();
      $('previewStage').innerHTML = `<img src="${state.preview.url}" alt="${escapeHtml(label.nameFromFile || '')}"
        style="max-width:100%;max-height:70dvh;object-fit:contain;border-radius:8px">`;
      return;
    }

    if (kind !== 'pdf') {
      // .wdfx 這類「WePrint 讀得到、但不是 PDF」的檔案：不在站內預覽，但可以直接分享或下載
      closePdfPreviewOnly();
      $('previewStage').innerHTML = `
        <div class="preview-loading">
          <div style="font-size:2rem">📄</div>
          <p><strong>${escapeHtml((label.ext || '').toUpperCase() || '此格式')}</strong> 無法在網站內預覽。</p>
          <p style="font-size:.82rem;color:#64748b">檔案已完整保存，可直接用下面的「分享到 WePrint」或「下載」使用。</p>
        </div>`;
      return;
    }

    const pdfjs = await loadPdfJs();
    if (!pdfjs) {
      $('previewStage').innerHTML = '<div class="preview-loading">預覽元件載入失敗，請使用「在系統開啟」或下載。</div>';
      return;
    }
    state.preview.pdf = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    await renderPreviewPage();
  } catch (err) {
    toast(`無法取得標籤檔案：${err.message}`);
  }
}

// 只清掉 PDF.js 的部分（圖片／其他格式沒有 PDF 物件，但仍要清空預覽區）
function closePdfPreviewOnly() {
  if (state.preview.pdf) {
    try { state.preview.pdf.destroy(); } catch { /* ignore */ }
  }
  state.preview.pdf = null;
  const stage = $('previewStage');
  if (stage) stage.innerHTML = '';
  const pageInfo = $('pageInfo');
  if (pageInfo) pageInfo.textContent = '—';
  if ($('prevPageBtn')) $('prevPageBtn').disabled = true;
  if ($('nextPageBtn')) $('nextPageBtn').disabled = true;
}

function closePreview() {
  $('previewModal').classList.remove('show');
  const stage = $('previewStage');
  if (stage) stage.innerHTML = '';
  if (state.preview.pdf) {
    try { state.preview.pdf.destroy(); } catch { /* ignore */ }
  }
  state.preview.pdf = null;
  if (state.preview.url) URL.revokeObjectURL(state.preview.url);
  state.preview.url = null;
  state.preview.labelId = null;
}

/* ----------------------------------------------------------------- 搜尋 */

let searchSeq = 0;

async function doSearch(query) {
  const q = String(query || '').trim();
  const el = $('searchResults');
  if (!q) {
    el.innerHTML = '<div class="empty"><div class="icon">🔎</div>請輸入尾 6 碼或商品名稱</div>';
    return;
  }
  if (!state.products.length) {
    el.innerHTML = '<div class="empty"><div class="icon">📭</div>請先上傳 Excel</div>';
    return;
  }
  const barcodeQuery = isBarcodeQuery(q);
  if (barcodeQuery && digits(q).length < 6) {
    el.innerHTML = '<div class="empty"><div class="icon">🔢</div>條碼搜尋請輸入完整尾 6 碼</div>';
    return;
  }
  const seq = ++searchSeq;
  el.innerHTML = '<div class="empty">搜尋中…</div>';
  let results;
  if (barcodeQuery) {
    const tail = barcodeTail6(q);
    results = state.products.filter(p => barcodeMatchesTail(p, tail));
  } else {
    results = await matcher.search(q, 10);
  }
  if (seq !== searchSeq) return;

  if (!results.length) {
    el.innerHTML = `<div class="empty"><div class="icon">😕</div>${barcodeQuery ? `找不到條碼尾 6 碼「${escapeHtml(barcodeTail6(q))}」的商品` : '找不到符合的商品'}</div>`;
    return;
  }
  el.innerHTML = results.map(p => {
    const label = p.labelId ? state.labels[p.labelId] : null;
    const tailCodes = [p.barcode, p.barcode2].map(barcodeTail6).filter((code, i, arr) => code && arr.indexOf(code) === i);
    return `<div class="result-card">
      <div class="name">${escapeHtml(p.name)}</div>
      <div class="meta">
        ${tailCodes.length ? `<span>條碼尾 6 碼：${escapeHtml(tailCodes.join(' / '))}</span>` : ''}
        ${label ? '<span class="tag-ok">已有標籤</span>' : '<span class="tag-no">未配對標籤</span>'}
      </div>
      <div class="result-actions">
        ${label
          ? `<button class="btn btn-primary" data-action="share" data-id="${escapeHtml(label.id)}">📤 分享到 WePrint</button>
             <button class="btn btn-outline" data-action="preview" data-id="${escapeHtml(label.id)}">👁 預覽</button>`
          : '<button class="btn btn-outline" disabled>尚無標籤</button>'}
      </div>
    </div>`;
  }).join('');
}

/* ------------------------------------------------------------------ 事件 */

function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  const panel = $(`panel-${name}`);
  if (panel) panel.classList.add('active');
  if (name === 'match') renderMatchList();
  if (name === 'scan') openScanDeskTab();
  if (name !== 'search' && name !== 'scan') stopScanner();
}

function bindEvents() {
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  /* 掃碼台 */
  if ($('scanDeskGo')) {
    $('scanDeskGo').addEventListener('click', () => {
      scanDeskLookup();
      const input = $('scanDeskInput');
      if (input) input.select();
    });
  }
  if ($('scanDeskInput')) {
    // 掃描槍會自動送出 Enter（或 change），兩種都接
    $('scanDeskInput').addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        scanDeskLookup();
        event.target.select();
      }
    });
    $('scanDeskInput').addEventListener('change', event => {
      if (String(event.target.value || '').trim()) {
        scanDeskLookup();
        event.target.select();
      }
    });
  }
  if ($('scanDeskCard')) {
    $('scanDeskCard').addEventListener('click', async event => {
      const btn = event.target.closest('button[data-scan-action]');
      if (!btn) return;
      const action = btn.dataset.scanAction;
      if (action === 'preview') previewLabel(btn.dataset.id);
      else if (action === 'share') {
        const cached = state.scanDeskBlob && state.scanDeskBlob.id === btn.dataset.id ? state.scanDeskBlob.blob : null;
        shareLabel(btn.dataset.id, cached);
      }
      else if (action === 'download') {
        const label = state.labels[btn.dataset.id];
        if (!label) return;
        try { fallbackDownload(asFile(await getLabelBlob(label), label.filename, labelMime(label))); }
        catch (err) { toast(`無法下載：${err.message}`); }
      } else if (action === 'upload') {
        switchTab('upload');
        state.scanDeskUploadingFrom = true;
      } else if (action === 'match') {
        switchTab('match');
        state.matchFilter = 'unmatched';
        document.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b.dataset.filter === 'unmatched'));
        renderMatchList();
      } else if (action === 'pick') {
        const product = state.products.find(p => String(p.id) === String(btn.dataset.id));
        if (product) {
          scanDeskShowProduct(product, '手動選擇');
          const input = $('scanDeskInput');
          if (input) { input.value = product.barcode || ''; input.select(); }
        }
      }
    });
  }
  if ($('scanDeskRecent')) {
    $('scanDeskRecent').addEventListener('click', event => {
      const row = event.target.closest('[data-scan-recent]');
      if (!row) return;
      const product = state.products.find(p => String(p.id) === String(row.dataset.scanRecent));
      if (!product) return;
      scanDeskShowProduct(product, '從最近掃過選擇');
      const input = $('scanDeskInput');
      if (input) { input.value = product.barcode || ''; }
    });
  }

  $('pdfInput').addEventListener('change', async event => {
    const input = event.target;
    const files = input.files;
    // 先複製成陣列再清空 input：iOS Safari 在 input.value='' 之後會釋放 File 參照
    const list = Array.from(files || []);
    input.value = '';
    await handlePdfSelection(list);
  });

  // 資料夾選取（iOS 檔案 App 可整個資料夾）
  const dirInput = $('pdfDirInput');
  if (dirInput) {
    dirInput.addEventListener('change', async event => {
      const list = Array.from(event.target.files || []);
      event.target.value = '';
      await handlePdfSelection(list);
    });
  }

  $('excelInput').addEventListener('change', async event => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      await importExcel(file);
    } catch (err) {
      showStatus('excelStatus', `讀取失敗：${err.message}`, 'error');
    }
  });

  $('syncCloudBtn').addEventListener('click', syncAllToCloud);

  document.querySelectorAll('.filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-btn').forEach(x => x.classList.remove('active'));
      btn.classList.add('active');
      state.matchFilter = btn.dataset.filter;
      state.renderLimit = 60;
      renderMatchList();
    });
  });

  $('matchSearchInput').addEventListener('input', event => {
    state.matchQuery = event.target.value;
    state.renderLimit = 60;
    renderMatchList();
  });
  $('matchSort').addEventListener('change', event => {
    state.matchSort = event.target.value;
    renderMatchList();
  });

  $('matchList').addEventListener('click', event => {
    const button = event.target.closest('button[data-action]');
    if (button) {
      const { action, id } = button.dataset;
      if (action === 'preview') previewLabel(id);
      else if (action === 'match') openMatchModal(id);
      else if (action === 'unlink') unlinkLabel(id);
      else if (action === 'accept') {
        acceptSuggestion(id).then(ok => {
          if (!ok) { toast('這筆沒有可採用的建議，請按「手動配對」'); return; }
          matcher.setManualLabelIds(manualLabelIdSet());
          updateStats();
          renderMatchList();
          toast('已採用建議（人工鎖定，之後自動配對不會再改）');
          syncMatchMetadata().catch(() => {});
        });
      }
      else if (action === 'defer') { setDeferred([id], true).then(() => toast('已移到清單最後面')); }
      else if (action === 'undefer') { setDeferred([id], false).then(() => toast('已移回清單')); }
      else if (action === 'edit') openEditLabelModal(id);
      else if (action === 'delete') {
        const label = state.labels[id];
        const name = label ? (label.nameFromFile || label.filename) : id;
        if (confirm(`刪除標籤「${name}」？\n雲端的 PDF 檔案也會一起刪除，無法復原。`)) deleteLabels([id]);
      } else if (action === 'keep') {
        const label = state.labels[id];
        if (!label) return;
        // 同名的（例如同一張標籤的 pdf 與 wdfx）優先；沒有同名才退回同內容
        const nameKey = labelNameKey(label);
        const sameName = Object.values(state.labels)
          .filter(other => other.id !== id && labelNameKey(other) === nameKey);
        const others = (sameName.length
          ? sameName
          : Object.values(state.labels).filter(other => other.id !== id && label.hash && other.hash === label.hash)
        ).map(other => other.id);
        if (!others.length) {
          toast('這個標籤沒有其他重複項目了');
          return;
        }
        if (confirm(`保留「${label.nameFromFile || label.filename}」，刪除其他 ${others.length} 筆相同內容的標籤？`)) {
          deleteLabels(others);
        }
      }
      return;
    }
  });
  $('matchList').addEventListener('change', event => {
    const input = event.target.closest('input.match-check');
    if (!input) return;
    if (input.checked) state.selectedLabelIds.add(input.dataset.labelId);
    else state.selectedLabelIds.delete(input.dataset.labelId);
    input.closest('.label-item').classList.toggle('is-selected', input.checked);
    updateSelectionUI([...document.querySelectorAll('input.match-check')].map(x => x.dataset.labelId));
  });

  $('selectVisibleBtn').addEventListener('change', event => {
    document.querySelectorAll('input.match-check').forEach(input => {
      if (event.target.checked) state.selectedLabelIds.add(input.dataset.labelId);
      else state.selectedLabelIds.delete(input.dataset.labelId);
    });
    renderMatchList();
  });
  $('clearSelectionBtn').addEventListener('click', () => {
    state.selectedLabelIds.clear();
    renderMatchList();
  });

  const bulkAcceptBtn = $('bulkAcceptBtn');
  if (bulkAcceptBtn) {
    bulkAcceptBtn.addEventListener('click', async () => {
      const ids = [...state.selectedLabelIds];
      if (!ids.length) {
        toast('請先勾選要確認的項目');
        return;
      }
      bulkAcceptBtn.disabled = true;
      try {
        const { done, skipped } = await acceptSelectedSuggestions(ids);
        if (!done) {
          toast('所選的項目都沒有「可採用的建議」，請用「手動配對」');
          return;
        }
        state.selectedLabelIds.clear();
        updateSelectionUI([]);
        renderMatchList();
        toast(skipped ? `已確認 ${done} 筆；${skipped} 筆沒有建議所以略過` : `已確認 ${done} 筆（人工鎖定）`);
      } finally {
        bulkAcceptBtn.disabled = false;
      }
    });
  }

  $('bulkRematchBtn').addEventListener('click', async () => {
    const ids = [...state.selectedLabelIds];
    if (!ids.length) {
      toast('請先勾選要重新配對的項目');
      return;
    }
    if (!state.products.length) {
      toast('請先上傳 Excel 商品資料');
      return;
    }
    let changed = 0;
    let skipped = 0;
    const batch = [];
    for (const id of ids) {
      const label = state.labels[id];
      if (!label) continue;
      if (label.matchSource === 'manual') {
        skipped++;
        continue;
      }
      batch.push(label);
    }
    showStatus('pdfStatus', `重新配對 ${batch.length} 項…`);
    const allUpdates = [];
    for (let i = 0; i < batch.length; i += 20) {
      const slice = batch.slice(i, i + 20);
      const items = slice.map(l => ({ key: l.id, name: l.nameFromFile || l.filename, labelId: l.id }));
      const results = await matcher.matchBatch(items);
      const byKey = new Map(results.map(r => [r.key, r.result]));
      const updates = [];
      for (const label of slice) {
        const result = byKey.get(label.id);
        for (const p of state.products) if (p.labelId === label.id) p.labelId = null;
        if (result && result.confidence !== 'low') {
          const product = state.products.find(p => p.id === result.productId);
          if (product) {
            product.labelId = label.id;
            label.productId = product.id;
            label.matchedProductName = product.name;
            label.matchSource = 'auto';
            label.matchScore = result.score;
            label.matchConfidence = result.confidence;
            label.matchGap = result.gap;
            label.matchWhy = (result.why || []).join('、');
          }
          changed++;
        } else {
          label.productId = null;
          label.matchedProductName = null;
          label.matchSource = null;
          label.matchScore = null;
          label.matchConfidence = 'low';
          label.matchGap = null;
          label.matchWhy = null;
        }
        label.updatedAt = nowISO();
        updates.push(label);
      }
      await db.putLabels(updates);
      allUpdates.push(...updates);
      await yieldMain();
    }
    await db.putProducts(state.products);
    state.selectedLabelIds.clear();
    matcher.setManualLabelIds(manualLabelIdSet());
    updateStats();
    renderMatchList();
    // 以前這裡用到迴圈內的 updates（超出作用域）→ 直接丟錯，
    // 導致「配對改好了但沒有標記待上傳、也沒有提示」，雲端看起來就沒更新。
    if (allUpdates.length) await markLabelDirty(allUpdates.map(label => label.id));
    if (state.cloudEnabled) await syncMatchMetadata();
    showStatus('pdfStatus', `已重新配對 ${changed} 項${skipped ? `；跳過人工鎖定 ${skipped} 項` : ''}`
      + (pendingCount() ? `（${pendingCount()} 筆待上傳）` : ''));
    toast(`已重新配對 ${changed} 項`);
  });

  $('bulkDeleteBtn').addEventListener('click', async () => {
    const ids = [...state.selectedLabelIds];
    if (!ids.length) {
      toast('請先勾選要刪除的標籤');
      return;
    }
    if (!confirm(`刪除所選 ${ids.length} 個標籤？\n雲端的 PDF 檔案也會一起刪除，無法復原。`)) return;
    await deleteLabels(ids);
  });

  $('dupKeepOneBtn').addEventListener('click', async () => {
    const extras = extraDuplicateIds(Object.values(state.labels));
    if (!extras.length) {
      toast('目前沒有重複的標籤');
      return;
    }
    if (!confirm(`每組重複只保留 1 筆（人工配對優先、其次最新上傳），刪除其他 ${extras.length} 筆？\n雲端 PDF 也會一併刪除。`)) return;
    const removed = await deleteLabels(extras);
    toast(`已刪除 ${removed} 筆重複標籤`);
  });

  $('dupKeepNewestBtn').addEventListener('click', async () => {
    const plan = newestSameNameExtras(Object.values(state.labels));
    const extras = plan.flatMap(item => item.remove.map(label => label.id));
    if (!extras.length) {
      toast('沒有「同名不同版本」的重複標籤');
      return;
    }
    const preview = plan.slice(0, 4)
      .map(item => `・${item.keeper.filename || item.keeper.nameFromFile}（保留最新）`).join('\n');
    const more = plan.length > 4 ? `\n…還有 ${plan.length - 4} 組` : '';
    if (!confirm(`有 ${plan.length} 組同名檔案，共 ${extras.length} 筆多餘：\n${preview}${more}\n\n`
      + '每組保留「最新上傳」的那一筆；如果最新的那筆還沒配對，會把舊那筆的配對搬過去。\n'
      + '雲端檔案也會一起刪除，無法復原。確定嗎？')) return;
    let moved = 0;
    const movedIds = [];
    for (const item of plan) {
      if (!item.donor) continue;
      const keep = item.keeper;
      for (const field of MATCH_TRANSFER_FIELDS) keep[field] = item.donor[field] ?? null;
      keep.updatedAt = nowISO();
      try { await db.putLabel(keep); } catch (err) { console.warn('[keepNewest] 配對搬移儲存失敗', err); }
      movedIds.push(keep.id);
      moved += 1;
    }
    const removed = await deleteLabels(extras);
    if (movedIds.length) {
      await markLabelDirty(movedIds);
      try { await syncMatchMetadata(); } catch { /* 失敗會留在待上傳 */ }
    }
    updateStats();
    renderMatchList();
    toast(`已刪除 ${removed} 筆同名舊檔${moved ? `，並搬移 ${moved} 筆配對` : ''}`);
  });

  $('dupSelectAllBtn').addEventListener('click', () => {
    const extras = extraDuplicateIds(Object.values(state.labels));
    for (const id of extras) state.selectedLabelIds.add(id);
    state.matchFilter = 'dup';
    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.filter === 'dup');
    });
    state.renderLimit = Math.max(state.renderLimit, extras.length + 10);
    renderMatchList();
    toast(`已勾選 ${extras.length} 筆多餘的重複標籤`);
  });

  /* 備份／診斷 */
  if ($('toolsBtn')) $('toolsBtn').addEventListener('click', openToolsModal);
  if ($('toolsCloseBtn')) $('toolsCloseBtn').addEventListener('click', closeToolsModal);
  if ($('toolsModal')) {
    $('toolsModal').addEventListener('click', async event => {
      const btn = event.target.closest('button[data-tool]');
      if (!btn) return;
      const tool = btn.dataset.tool;
      const status = $('toolsStatus');
      btn.disabled = true;
      try {
        if (tool === 'excel') {
          status.textContent = `已匯出 ${exportExcel().toLocaleString()} 筆商品`;
        } else if (tool === 'json') {
          status.textContent = `已匯出完整備份（${exportJsonBackup()} 筆標籤）`;
        } else if (tool === 'unmatched') {
          status.textContent = `已匯出 ${exportUnmatchedCsv()} 筆未配對標籤`;
        } else if (tool === 'rematch') {
          const total = Object.values(state.labels).filter(l => !l.deferred).length;
          if (!confirm(`用新的比對規則（忽略重量／容量）重新配對 ${total} 個標籤？\n人工配對的項目不會被覆蓋。`)) {
            status.textContent = '已取消';
            return;
          }
          status.textContent = '重新配對中…';
          await pipeline.rematchAll();
          await refreshStateFromPipeline();
          await markLabelDirty(Object.values(state.labels).filter(l => l.uploaded).map(l => l.id));
          if (state.cloudEnabled) await syncMatchMetadata();
          const matched = Object.values(state.labels).filter(l => l.matchedProductName).length;
          const review = Object.values(state.labels).filter(l => l.matchConfidence === 'review').length;
          status.textContent = `重新配對完成：已配對 ${matched} 筆（待確認 ${review} 筆）`;
          toast(`已重新配對：${matched} 筆有配對`);
        } else if (tool === 'usage') {
          const out = $('toolsUsageOut');
          if (out) out.textContent = '讀取用量中…';
          const data = await api.usage(24);
          const fmt = n => Number(n || 0).toLocaleString();
          const lines = [];
          lines.push(`近 ${data.hours || 24} 小時：${fmt(data.totals.requests)} 次請求`
            + `、D1 讀 ${fmt(data.totals.rowsRead)} 列、寫 ${fmt(data.totals.rowsWritten)} 列`
            + (data.totals.degraded ? `（其中 ${data.totals.degraded} 次是降級/額度用完）` : ''));
          if (data.byPath && data.byPath.length) {
            lines.push('');
            lines.push('吃最多列數的端點：');
            for (const row of data.byPath.slice(0, 6)) {
              lines.push(`・${row.path}：讀 ${fmt(row.rowsRead)} 列／寫 ${fmt(row.rowsWritten)} 列（${fmt(row.requests)} 次）`);
            }
          }
          if (data.byHour && data.byHour.length) {
            lines.push('');
            lines.push('近幾小時：');
            for (const row of data.byHour.slice(0, 6)) {
              lines.push(`・${row.hour}Z：讀 ${fmt(row.rowsRead)} 列／寫 ${fmt(row.rowsWritten)} 列（${fmt(row.requests)} 次）`);
            }
          }
          if (data.topSources && data.topSources.length) {
            lines.push('');
            lines.push('來源（User-Agent）：');
            for (const row of data.topSources) lines.push(`・${row.ua}：${fmt(row.requests)} 次、讀 ${fmt(row.rowsRead)} 列`);
          }
          if (out) out.textContent = lines.join('\n');
          status.textContent = '用量統計寫在 R2（stats/），不佔用 D1 額度。';
        } else if (tool === 'diagnose') {
          const { unmatched, noCandidate } = exportDiagnostics();
          status.textContent = `診斷完成：${unmatched} 筆未配對，其中 ${noCandidate} 筆在商品庫找不到接近的商品`;
        }
      } catch (err) {
        status.textContent = `失敗：${err.message}`;
      } finally {
        btn.disabled = false;
      }
    });
  }

  /* 稍後處理 */
  if ($('bulkDeferBtn')) $('bulkDeferBtn').addEventListener('click', () => deferSelected(true));
  if ($('bulkUndeferBtn')) $('bulkUndeferBtn').addEventListener('click', () => deferSelected(false));

  /* 格式管理 */
  if ($('keepWdfxBtn')) $('keepWdfxBtn').addEventListener('click', keepOnlyWdfx);
  if ($('deletePdfBtn')) $('deletePdfBtn').addEventListener('click', deleteAllPdf);

  /* 清除雲端資料 */
  if ($('clearCloudBtn')) $('clearCloudBtn').addEventListener('click', openClearCloudModal);
  if ($('clearCloudCancelBtn')) $('clearCloudCancelBtn').addEventListener('click', closeClearCloudModal);
  if ($('clearCloudConfirmBtn')) $('clearCloudConfirmBtn').addEventListener('click', runClearCloud);
  if ($('clearCloudConfirmInput')) {
    $('clearCloudConfirmInput').addEventListener('input', event => {
      $('clearCloudConfirmBtn').disabled = event.target.value.trim() !== '清除';
    });
  }
  if ($('clearCloudModal')) {
    $('clearCloudModal').addEventListener('click', event => {
      if (event.target === $('clearCloudModal')) closeClearCloudModal();
    });
  }

  /* 編輯標籤視窗 */
  const replaceBtn = $('editLabelReplaceBtn');
  const replaceInput = $('editLabelReplaceInput');
  if (replaceBtn && replaceInput) {
    replaceBtn.addEventListener('click', () => {
      if (!state.editingLabelId) return;
      replaceInput.value = '';
      replaceInput.click();
    });
    replaceInput.addEventListener('change', async event => {
      const file = event.target.files && event.target.files[0];
      const id = state.editingLabelId;
      if (!file || !id) return;
      replaceBtn.disabled = true;
      const originalText = replaceBtn.textContent;
      replaceBtn.textContent = '📤 上傳中…';
      try {
        const result = await replaceLabelFile(id, file);
        if (result.ok) closeEditLabelModal();
      } catch (err) {
        console.error('[replace] 取代失敗', err);
        toast(`取代失敗：${humanizeCloudError(err.message)}`);
      } finally {
        replaceBtn.disabled = false;
        replaceBtn.textContent = originalText;
        replaceInput.value = '';
      }
    });
  }

  $('editLabelSaveBtn').addEventListener('click', async () => {
    const id = state.editingLabelId;
    if (!id) return;
    const ok = await renameLabel(id, $('editLabelNameInput').value);
    if (ok) closeEditLabelModal();
  });
  $('editLabelPickBtn').addEventListener('click', () => {
    const id = state.editingLabelId;
    if (!id) return;
    closeEditLabelModal();
    openMatchModal(id);
  });
  $('editLabelDeleteBtn').addEventListener('click', async () => {
    const id = state.editingLabelId;
    if (!id) return;
    const label = state.labels[id];
    if (!confirm(`刪除標籤「${label ? (label.nameFromFile || label.filename) : id}」？雲端 PDF 也會刪除。`)) return;
    closeEditLabelModal();
    await deleteLabels([id]);
  });
  $('editLabelCloseBtn').addEventListener('click', closeEditLabelModal);
  $('editLabelModal').addEventListener('click', event => {
    if (event.target === $('editLabelModal')) closeEditLabelModal();
  });

  $('bulkUnlinkBtn').addEventListener('click', async () => {
    const ids = [...state.selectedLabelIds];
    if (!ids.length) {
      toast('請先勾選要解除的項目');
      return;
    }
    if (!confirm(`確定解除所選 ${ids.length} 個標籤的配對？`)) return;
    const updates = [];
    for (const id of ids) {
      const label = state.labels[id];
      if (!label) continue;
      for (const p of state.products) if (p.labelId === id) p.labelId = null;
      label.productId = null;
      label.matchedProductName = null;
      label.matchSource = null;
      label.matchScore = null;
      label.matchConfidence = null;
      label.matchGap = null;
      label.matchWhy = null;
      label.updatedAt = nowISO();
      updates.push(label);
    }
    await db.putLabels(updates);
    await db.putProducts(state.products);
    state.selectedLabelIds.clear();
    matcher.setManualLabelIds(manualLabelIdSet());
    updateStats();
    renderMatchList();
    await markLabelDirty(ids);
    if (state.cloudEnabled) await syncMatchMetadata();
    toast(pendingCount() ? `已解除 ${ids.length} 項配對（${pendingCount()} 筆待上傳）` : `已解除 ${ids.length} 項配對`);
  });

  // 手動配對視窗
  $('modalSearchInput').addEventListener('input', event => {
    const q = event.target.value;
    clearTimeout(modalSearchTimer);
    modalSearchTimer = setTimeout(async () => {
      if (!q.trim()) {
        renderModalProducts(state.products.slice(0, 40));
        return;
      }
      renderModalProducts(await matcher.search(q, 40));
    }, 180);
  });
  $('modalProductList').addEventListener('click', event => {
    const button = event.target.closest('button[data-pick]');
    if (button) confirmMatch(Number(button.dataset.pick));
  });
  $('modalCloseBtn').addEventListener('click', closeMatchModal);
  $('matchModal').addEventListener('click', event => {
    if (event.target === $('matchModal')) closeMatchModal();
  });

  // 搜尋頁
  $('searchBtn').addEventListener('click', () => doSearch($('barcodeInput').value));
  $('barcodeInput').addEventListener('keydown', event => {
    if (event.key === 'Enter') doSearch(event.target.value);
  });
  $('searchResults').addEventListener('click', event => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    if (button.dataset.action === 'share') shareLabel(button.dataset.id);
    if (button.dataset.action === 'preview') previewLabel(button.dataset.id);
  });

  // 預覽視窗
  $('previewCloseBtn').addEventListener('click', closePreview);
  $('previewModal').addEventListener('click', event => {
    if (event.target === $('previewModal')) closePreview();
  });
  $('prevPageBtn').addEventListener('click', async () => {
    if (state.preview.page > 1) {
      state.preview.page--;
      await renderPreviewPage();
    }
  });
  $('nextPageBtn').addEventListener('click', async () => {
    if (state.preview.pdf && state.preview.page < state.preview.pdf.numPages) {
      state.preview.page++;
      await renderPreviewPage();
    }
  });
  $('previewShareBtn').addEventListener('click', () => {
    const id = state.preview.labelId;
    closePreview();
    if (id) shareLabel(id);
  });
  $('previewOpenBtn').addEventListener('click', () => {
    if (state.preview.url) window.open(state.preview.url, '_blank', 'noopener');
  });
  $('previewDownloadBtn').addEventListener('click', async () => {
    const label = state.labels[state.preview.labelId];
    if (!label) return;
    try {
      fallbackDownload(asFile(await getLabelBlob(label), label.filename, labelMime(label)));
    } catch (err) {
      toast(`無法下載：${err.message}`);
    }
  });

  // 條碼掃描（搜尋頁：用尾 6 碼搜尋）
  $('scanBtn').addEventListener('click', async () => {
    if (state.scanning) {
      await stopScanner();
      return;
    }
    try {
      await startScanner({
        containerId: 'reader',
        button: $('scanBtn'),
        onText: text => {
          const tail = barcodeTail6(text);
          $('barcodeInput').value = tail;
          doSearch(tail);
          toast('掃描成功，已使用尾 6 碼搜尋');
        }
      });
    } catch (err) {
      toast(`無法開啟相機：${err.message || '請確認權限'}`);
    }
  });

  // 條碼掃描（掃碼台：直接查這支商品的標籤）
  if ($('scanDeskCamera')) {
    $('scanDeskCamera').addEventListener('click', async () => {
      if (state.scanning) {
        await stopScanner();
        return;
      }
      try {
        await startScanner({
          containerId: 'readerDesk',
          button: $('scanDeskCamera'),
          onText: text => {
            const input = $('scanDeskInput');
            if (input) input.value = text;
            scanDeskLookup(text);
          }
        });
      } catch (err) {
        toast(`無法開啟相機：${err.message || '請確認權限'}`);
      }
    });
  }

  $('clearDataBtn').addEventListener('click', async () => {
    if (!confirm('確定清除所有「本機」資料？雲端 D1 / R2 資料不會被刪除。')) return;
    if (!confirm('再確認一次：本機商品、標籤與 PDF 快取都會被清除，且無法復原。')) return;
    await db.clearAllLocal();
    state.products = [];
    state.labels = {};
    state.selectedLabelIds.clear();
    matcher.setProducts([]);
    pipeline.setProducts([]);
    pipeline.setLabels({});
    jobsView.reset();
    updateStats();
    renderMatchList();
    hideStatus('excelStatus');
    hideStatus('pdfStatus');
    $('searchResults').innerHTML = '';
    toast('已清除本機資料');
  });
}

/** 共用相機掃描：成功讀到條碼後呼叫 onText，並且只觸發一次。 */
async function startScanner({ containerId, button, onText }) {
  const container = $(containerId);
  if (!container) throw new Error('找不到掃描畫面');
  container.classList.add('show');
  if (button) button.textContent = '⏹ 停止掃描';
  const scanner = new Html5Qrcode(containerId);
  state.scanning = scanner;
  state.scannerButton = button;
  let handled = false;
  try {
    await scanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 270, height: 130 }, aspectRatio: 1.5 }, text => {
      if (handled) return;
      handled = true;
      onText(text);
      stopScanner();
    }, () => {});
  } catch (err) {
    await stopScanner();
    throw err;
  }
}

async function stopScanner() {
  const scanner = state.scanning;
  const button = state.scannerButton;
  state.scanning = null;
  state.scannerButton = null;
  if (scanner) {
    try {
      await scanner.stop();
      scanner.clear();
    } catch { /* ignore */ }
  }
  ['reader', 'readerDesk'].forEach(id => {
    const el = $(id);
    if (el) el.classList.remove('show');
  });
  if (button) button.textContent = button.id === 'scanDeskCamera' ? '📷 開啟相機掃描' : '📷 開啟相機掃描條碼';
  const searchBtn = $('scanBtn');
  if (searchBtn) searchBtn.textContent = '📷 開啟相機掃描條碼';
}

/* ------------------------------------------------------------------ 啟動 */

async function boot() {
  bindEvents();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw-v6.js', { updateViaCache: 'none' })
        .catch(err => console.warn('Service Worker 註冊失敗', err));
    });
  }

  try {
    state.products = await db.getProducts();
    state.labels = await db.getLabels();
    // 上次已刪除但雲端沒確認的 → 不要因為本機還留著記錄就顯示出來
    await loadTombstones();
    await loadPendingLabelSync();
    await loadScanRecent();
    updateScanDeskSummary();
    for (const id of Object.keys(state.tombstones)) {
      if (state.labels[id]) {
        try { await db.deleteLabelRecord(id); } catch { /* ignore */ }
        delete state.labels[id];
      }
    }
    // 修正舊資料：商品指向不存在的標籤
    for (const product of state.products) {
      if (product.labelId && !state.labels[product.labelId]) product.labelId = null;
    }
    for (const label of Object.values(state.labels)) {
      if (label.productId == null) continue;
      const product = state.products.find(p => p.id === label.productId);
      if (product && !product.labelId) product.labelId = label.id;
    }
    pipeline.setProducts(state.products);
    pipeline.setLabels(state.labels);
    matcher.setProducts(state.products);
    matcher.setManualLabelIds(manualLabelIdSet());
    updateStats();
    renderMatchList();

    // 回復上次未完成的匯入（若有）
    const savedJobs = await db.getJobs();
    if (savedJobs.length) {
      await pipeline.restore(savedJobs);
      for (const job of pipeline.getJobs()) jobsView.update(job);
      jobsView.summary(pipeline.summary());
    }

    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }

    cloudReady = loadCloudData();
    await cloudReady;
    updateStats();
    renderMatchList();
  } catch (err) {
    console.error('初始化失敗', err);
    showStatus('cloudStatus', `初始化失敗：${err.message}`, 'error');
  }
}

// 全域函式（供 HTML 內既有的 inline 呼叫與除錯使用）
window.app = {
  state,
  db,
  reloadCloud: () => { cloudReady = loadCloudData(); return cloudReady; },
  pipeline,
  matcher,
  previewLabel,
  shareLabel,
  openMatchModal,
  unlinkLabel,
  confirmMatch,
  doSearch,
  syncAllToCloud,
  getLabelBlob,
  mergeRemoteLabels,
  contentHash,
  makeLabelId,
  replaceLabelFile,
  findSameNameConflicts,
  replaceConflictsWithNewFiles,
  applyPendingReplaceMatches,
  newestSameNameExtras,
  acceptSuggestion,
  acceptSelectedSuggestions,
  isSizeReview,
  hasSuggestion,
  applyRemoteDeletions,
  humanizeCloudError,
  // 標籤編輯 / 重複管理（測試與除錯用）
  renderMatchList,
  deleteLabels,
  renameLabel,
  openEditLabelModal,
  closeEditLabelModal,
  duplicateMap,
  extraDuplicateIds,
  labelDupKey,
  openClearCloudModal,
  runClearCloud,
  closeClearCloudModal,
  keepOnlyWdfx,
  deleteAllPdf,
  setDeferred,
  deferAllUnmatched,
  flushTombstones,
  loadTombstones,
  clearTombstones,
  syncMatchMetadata,
  relinkProductsFromLabels,
  loadPendingLabelSync,
  markLabelDirty,
  pendingCount,
  exportExcel,
  exportJsonBackup,
  exportUnmatchedCsv,
  exportDiagnostics,
  diagnoseLabel,
  openToolsModal,
  scanDeskLookup,
  scanDeskShowProduct,
  labelMime,
  fileNameFor,
  fallbackDownload,
  asFile,
  shareLabel,
  prefetchScanFile,
  findProductByCode,
  findLabeledProductsByName,
  labelsByProductId,
  labelForProduct,
  loadScanRecent,
  pushScanRecent,
  renderScanRecent,
  switchTab,
  diffProducts,
  buildProductsFromRows,
  applyExcelDiff,
  openExcelDiffModal,
  importExcel,
  formatSummary,
  formatOf
};

boot();
