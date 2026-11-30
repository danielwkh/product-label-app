# 商品標籤助手 — 174 個 PDF 卡住問題：完整診斷與重構報告

- 分析對象：`danielwkh/product-label-app` `main` @ `9e0352f`（"Persist only new PDF batches"，2026-11-19）
- 本報告產出的程式碼：同一個 repository 的修改版（見「檔案清單」）
- 測試環境：Node 20.20.2 + fake-indexeddb + JSDOM + Miniflare（D1/R2 模擬）
- 未動到任何 D1 / R2 既有資料；所有遷移都是「只新增欄位」

---

## 0. 結論先講

### 0.1 先講一個關鍵事實：你的商品庫是 22,481 筆

在寫報告前我先讀了正式環境的 `/api/bootstrap`：

| 項目 | 數量 |
|---|---|
| D1 商品 | **22,481** |
| D1 標籤 | 2（舊格式 id `label_1795098969295_yupd7a`…，無 `content_hash`） |

這個數字改變了整個診斷的權重。舊版 `findBestMatch()` 對**每一個 PDF** 都會執行一次
`matchFuse.search(normalizeName(fileName))`，而 `matchFuse` 是 22,481 筆商品的 Fuse 索引。

我用真實商品名稱實測（`tools/bench-real-catalog.mjs`）：

| 舊版配對路徑 | 每檔 | 174 檔 |
|---|---|---|
| **含 Fuse（＝正式環境實際行為）** | **1,220 ms** | **212 秒（3.5 分鐘）** |
| 不含 Fuse（只算 `products.forEach` + `matchScore`） | 23 ms | 4 秒 |
| 新版（索引 + Worker） | **2.3 ms** | **0.41 秒** |

也就是說：**光是「自動配對」這一步，舊版在桌機上就要 3.5 分鐘完全佔住主執行緒，iPhone 上 10 分鐘跑不完完全合理** —— 這正是你觀察到的「逐個 PDF 上傳很慢，10 分鐘仍未完成」。而配對卡住時，UI 完全沒有辦法更新，所以進度條也不會動。

### 0.2 「停在 10 / 174」

**「停在 10 / 174」不是隨機卡頓，而是三個設計缺陷疊加的必然結果，而且「10」這個數字是程式碼裡 `processed % 10 === 0` 的批次存檔點。**

1. 舊版把 174 個 PDF 的處理寫成**一個大 `for` 迴圈 + 一條 await 鏈**，整段只有 `try { ... } finally { cloudSyncing=false }`，**沒有任何 per-file 錯誤處理**。
2. 迴圈裡第一次「批次寫入 IndexedDB」發生在 `processed % 10 === 0`，也就是**第 10 個檔案**。只要這次 `saveLabelsLocal()` 的 transaction 失敗（空間不足）或永遠不完成（iOS 背景/鎖屏的 transaction 停擺），錯誤就會衝出整個迴圈：`updateStats()`、`renderMatchList()`、雲端上傳、完成訊息**全部不會執行**，畫面就永遠停在最後一次 `showStatus()` 印出的「本機處理中：10 / 174」。
3. 讓「第一次就失敗」變得很容易的原因是：舊版標籤 id 是 `label_{Date.now()}_{random}`，**沒有內容去重**。每次重試、每次重新選擇，都在 IndexedDB 再塞 174 份 Blob；而且 Blob 直接存在 `labels` 記錄裡，App 一啟動 `getAll('labels')` 就把全部 PDF 反序列化進記憶體。於是「越試越卡、越卡越試」。

我用 Node 把 HEAD 版本的實際函式原封不動抽出來重跑，**兩種失敗模式都精準重現「10 / 174」**（見第 3 節 T1、T2）。

---

## 1. 舊版程式碼實際流程（逐行追蹤）

`index.html` 第 92 行是唯一的 PDF 匯入進入點，等價於：

```js
$('pdfInput').addEventListener('change', async e => {
  const files = [...e.target.files].filter(isPdf);
  cloudSyncing = true;
  try {
    for (const [index, file] of files.entries()) {
      showStatus('pdfStatus', `本機處理中：${index + 1} / ${files.length}`);
      await new Promise(r => setTimeout(r, 0));          // ① 讓出主執行緒
      const id = `label_${Date.now()}_${Math.random()...}`; // ② 隨機 id，無法去重
      const label = { ..., blob: file };                  // ③ Blob 存在 label 記錄內
      labels[id] = label;
      await applyAutoMatch(label, false, false);          // ④ 同步 O(商品數) 掃描
      if ((index + 1) % 10 === 0) {
        await saveLabelsLocal(newLabels.splice(0));       // ⑤ 第 10、20、30… 個檔案存檔
      }
    }
    await saveLabelsLocal(newLabels);
    await saveProducts(products);                          // ⑥ 整張商品表重寫
  } finally {
    cloudSyncing = false;                                  // 只有這一行會執行
  }
  // ⑦ 到這裡才會更新畫面 + 上傳雲端；上面拋錯就永遠到不了
  updateStats(); renderMatchList();
  await syncLabelsCloudBatch(...);
});
```

### 阻塞點 ①：`setTimeout(0)` 讓出主執行緒 —— 在 iOS 上會變成暫停

`await new Promise(r => setTimeout(r, 0))` 看起來很安全，但 iOS Safari 在頁面進入背景（鎖屏、切 App、省電）時會凍結 timer。使用者選完 174 個 PDF 後把手機放下 / 螢幕熄掉，這個 `await` 就永遠不會 resolve，迴圈停住，也不會拋錯。

### 阻塞點 ⑤：第一個 `await` 是「寫 10 個 Blob」

`saveLabelsLocal()` 開一個 `readwrite` transaction，一次 `put` 10 個含 PDF Blob 的記錄：

```js
async function saveLabelsLocal(list){
  const db = await openDB(), tx = db.transaction('labels','readwrite'), store = tx.objectStore('labels');
  list.forEach(label => store.put(label));
  return new Promise((res,rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
```

- **沒有 `onabort`**、**沒有 timeout**。iOS 在儲存壓力或背景狀態下，transaction 會停在 pending，`oncomplete` 永遠不觸發 → `await` 永久 pending，沒有錯誤可以捕捉。
- 失敗時（`QuotaExceededError`）`rej` 會讓錯誤往外拋，**整個批次直接結束**，而且因為事件監聽器是 async 函式，錯誤只會變成 unhandled promise rejection，**使用者看不到任何訊息**。

### 阻塞點 ④：`applyAutoMatch` 對每個檔案掃描全部商品

`findBestMatch()`：

```js
products.forEach(p => { ... codes.some(c => fileDigits.includes(c)) ... });  // 全部商品
matchFuse.search(normalizeName(fileName)).slice(0,20)                       // 全部商品的 Fuse 掃描
if (!candidateMap.size) products.slice(0,300)                               // 再 300 個
```

`matchScore()` 內部又對每個候選做 `normalizeName` / `compact` / `tokens` / `dice`（多個 regex + NFKC + Set 建立）。

而且 `matchFuse` 是**全部商品**的 Fuse 索引。用你的真實商品名稱（22,481 筆）實測：

| 動作 | 每檔耗時 |
|---|---|
| `matchFuse.search()`（22,481 筆 × 3 個 key、threshold 0.55） | **≈1,197 ms** |
| `products.forEach` 條碼掃描 + `matchScore` | ≈23 ms |
| **合計** | **1,220 ms** |

174 個檔案 → **212 秒**，而且**全部在主執行緒**。所以：
- 進度文字就算寫進 DOM，瀏覽器也沒有機會重繪 → 使用者看到「沒有進度」。
- 使用者一旦切走 App 或鎖屏，`setTimeout(0)` 被凍結，迴圈停擺。
- iOS 的 watchdog 也可能在長時間主執行緒阻塞後直接重載頁面。

`getLabelProduct()` 在 `renderMatchList()` 裡也是 `products.find()`，22,481 筆 × 標籤數，又一輪 O(標籤 × 商品)。

### 阻塞點 ⑥：`saveProducts(products)` 每批都整表重寫

```js
async function saveProducts(list){
  const tx = db.transaction('products','readwrite');
  s.clear(); list.forEach(p => s.put(p));       // 整張表刪掉再寫
  ...
  if (cloudEnabled && !cloudSyncing) await syncProductsCloud(list);  // replace:true → DELETE FROM products
}
```

商品多時這是一個大 transaction；而 `syncProductsCloud()` 第一批帶 `replace: i === 0`，伺服器端會執行 **`DELETE FROM products`**。在 `bulkRematchBtn`、Excel 匯入等路徑 `cloudSyncing` 是 `false`，只要當下本機商品清單是空的或只有部分（例如雲端讀取失敗、只匯入一小份 Excel），**整個 D1 商品表會被清空**。這是資料遺失等級的風險，必須修。

### 其他潛伏問題

| 位置 | 問題 | 影響 |
|---|---|---|
| `syncLabelsCloudBatch` | `Object.values(labels)[batchStart + i]` 用陣列索引對應標籤 | 只要有一個標籤被刪除或 `labels` 重新排序，就會上傳到錯的標籤（PDF 內容與 D1 記錄對不上） |
| 同上的 4 路並行 | `Promise.all(pending.slice(i,i+4))` 無重試 | 一個上傳失敗整批 `catch`，剩下的檔案不會再試 |
| `loadAllLabels()` | `labels` store 內含 Blob，`getAll()` 一次全部載入 | 174 個 PDF 各 1–3MB → iPhone 記憶體不足，Safari 直接終止分頁（看起來像「App 自動重新載入」） |
| Excel 匯入 | `for (const l of Object.values(labels)) await applyAutoMatch(l)` 且 `persist=true` | 每個標籤各自一次 IDB 寫入 + 一次雲端 PATCH（174 次往返），極慢 |
| `renderMatchList()` | 每次全文重畫，且在迴圈結束後才跑 | 174 列 DOM + 每列 `getLabelProduct()` 又 `products.find()`（O(標籤×商品)） |
| `sw.js` / `sw-v5.js` | 連 `index.html` 都 cache-first | **部署新版後，手機仍然執行舊的 index.html**；使用者會覺得「改了還是卡」，其實根本沒載到新版 |
| `content-disposition` / R2 讀取 | `object.body` 直出、無 Range | iPhone 上大 PDF 預覽較容易失敗（已加 Range 支援） |

---

## 2. 逐項回答你指定的檢查點

| 你要求檢查的項目 | 結論 |
|---|---|
| **IndexedDB transaction 是否因大量 Blob 阻塞或超 quota** | **是，主因之一。** 一次 transaction 寫 10 個含 PDF 的記錄；`oncomplete` 沒有 timeout/`onabort`。iOS 在背景會讓 transaction 停擺（不是失敗，是永遠 pending）。加上沒有去重，重試會持續累積 Blob 直到 quota 爆掉。已在 T1/T2 重現。 |
| **iOS Safari 對大量 File object 的限制** | 選 174 個檔案本身可以（檔案 App 支援多選），但每個 `File` 都是「延遲讀取」的 handle，**不要**一次讀完、不要建立 174 個 object URL。新版只讀「頭/中/尾各 128KB」算指紋，其餘完全交給瀏覽器與 R2 串流。 |
| **自動配對是否仍逐檔掃描整個商品陣列** | **是。** `products.forEach` + `Fuse.search` 全庫 + `matchScore` 逐個重算，O(PDF 數 × 商品數)。新版改成建索引 + 倒排候選。 |
| **Promise / await / `transaction.oncomplete` 死鎖** | **是，主因之一。** 沒有 timeout、沒有 `onabort`，`await` 可以永久 pending；外層沒有 per-file try/catch，第一個失敗就吞掉整批。 |
| **Service Worker 攔截或快取錯誤** | **有，嚴重但屬於「症狀放大器」。** `/api/` 有排除、非 GET 有排除，但 `index.html` 用 cache-first，導致修正後的手機仍跑舊版。已改成 shell/JS network-first（3 秒超時回快取），vendor 才 cache-first。 |
| **R2 上傳是否在本機處理階段被意外觸發** | 沒有（有 `cloudSyncing` 旗標擋住），但**這個旗標同時讓 `saveProducts()` 的雲端同步被跳過**，造成本機／雲端商品不一致；而拿到旗標之外的 `bulkRematchBtn`、Excel 路徑又會觸發 `DELETE FROM products`。已改成階段分離 + 只合併不刪除。 |
| **174 個 PDF 是否因之前失敗而重複累積在 IndexedDB** | **是。** 每次匯入都產生新的隨機 id，舊資料不會被覆蓋。新版 id = `內容 hash + 檔名 hash`，同一份 PDF 永遠是同一個 id。另外 v2→v3 遷移會把舊資料裡的 Blob **搬到獨立 store**（不刪資料）。 |
| **進度 UI 是否因主執行緒阻塞無法更新** | **是。** 配對在主執行緒跑 O(F×P)，且 `renderMatchList()` 整表重畫。新版配對在 Web Worker、每列只更新自己那一格 DOM。 |

---

## 3. 壓力測試與重現實驗結果

> 執行方式：`cd tools && npm install && node tools/stress-test.mjs`
> 資料：5,000 個商品、174 個 PDF（80KB–900KB，合計 79.7MB），檔名模擬實際情況（完全同名／加「-營養標示」／含條碼／12% 對不到商品）。

### 3.1 重現舊版卡在「10 / 174」

| 測試 | 結果 |
|---|---|
| **T1** 舊流程，第 1 次批次存檔丟出 `QuotaExceededError` | 處理到 **10 / 174** 後中止；錯誤名稱 `QuotaExceededError`；`finally` 之後的更新與上傳全部沒跑 → **畫面永久停在「本機處理中：10 / 174」** |
| **T2** 舊流程，transaction 永不完成（模擬 iOS 背景／鎖屏） | 1.2 秒後仍未結束（永久 pending），處理到 **10 / 174**；沒有錯誤、沒有逾時可以救 |

兩者都精準落在 10，因為 10 就是 `processed % 10 === 0` 的第一個存檔點。

### 3.2 舊版配對成本

**合成資料（5,000 商品、不含 Fuse）**

| 項目 | 數值 |
|---|---|
| 每個檔案 `findBestMatch` | **8 ms** |
| 推估 174 個檔案 | **1,310 ms**（純桌機 Node） |
| `matchScore` 呼叫次數 | **870,000 次**（全部在主執行緒） |

**生產規模（22,481 個真實商品名稱，`node tools/bench-real-catalog.mjs`）**

```
舊版（含 Fuse，實際生產行為）
  Fuse 索引建立        : 59.1ms
  每檔 findBestMatch   : 1220.4ms
  174 檔推算           : 212.3 秒（全部在主執行緒）

舊版（不含 Fuse，只算 products.forEach + matchScore）
  每檔                 : 23.3ms
  174 檔推算           : 4.0 秒

新版（索引 + Worker）
  索引建立（一次）     : 900.6ms（在 Worker 內，不影響 UI）
  174 檔配對           : 406.1ms（每檔 2.33ms）
  配對成功             : 154 / 174
  相對舊版（含 Fuse）  : 523× 快
```

### 3.3 新版配對（索引 + Worker）

| 項目 | 5,000 商品 | 20,000 商品 |
|---|---|---|
| 建立索引（只做一次） | 96–145 ms | 337–595 ms |
| 配對 174 個檔案 | 198–239 ms | 515–568 ms |
| 平均每檔 | **1.1–1.4 ms** | 2.9–3.3 ms |
| 最佳解與「暴力比對全部商品」不一致 | **0 筆**（174 檔全部一致，見 T4） | — |

T4 用「暴力掃描全部商品」當作正確答案的基準：174 個檔案中，**實際會採用的配對結果 0 筆不一致**；僅有 18 筆是「同樣都判定不配對，但低信心候選不同」，不影響任何實際結果。

### 3.4 新版端到端（174 個 PDF）

| 指標 | 結果 |
|---|---|
| **本機階段**（指紋 + 存檔 + 配對，174 檔 / 79.7MB） | **675–777 ms（每檔 3.9–4.5 ms）** |
| 含雲端上傳（模擬 15% 失敗 + 重試、並行 2） | 18.5 s（其中 15% 檔案各退避重試一次，其餘為網路時間） |
| 標籤數 | 174（無重複） |
| 自動配對成功 | 151 / 174 = **87%**（12% 的檔案本來就故意對不到商品） |
| Blob 寫入次數 | **174**（每檔剛好一次） |
| 上傳呼叫 / 成功 / 重複 | 198 / 174 / **0** |
| 上傳最大並行 | **2**（符合設定） |
| 狀態分佈 | `done: 174`，**0 失敗** |

### 3.5 其他行為驗證

| 測試 | 結果 |
|---|---|
| **T7 冪等性**：同一批 174 個 PDF 再選一次 | 新增標籤 **0**、Blob 重寫 **0**、上傳呼叫 **0**，全部標記 `已存在（略過）`，458 ms |
| **T8 單檔失敗隔離**：第 3 個檔案讀取失敗 | `done: 173 / failed: 1`，失敗檔案有明確原因，其餘照常完成 |
| **T9 暫停 / 繼續** | 暫停後 60ms 內處理數不變（16 → 16），繼續後 `done: 174`，已完成的沒有重做 |
| **T10 匯入前偵測到空間不足** | 自動切「雲端優先」：Blob 寫入 **0**、174 個 metadata 全留、上傳 174 成功 |
| **T10b 執行到一半才 `QuotaExceededError`** | 只失敗 1 次就切換模式，其餘 173 個照樣完成 |
| **T11 API 安全性** | `mode=merge` 不 DELETE；舊客戶端 `replace:true` **不再 DELETE**；只有 `mode=replace` + `confirm:"REPLACE_ALL"` 才 DELETE |
| **T12 R2 去重** | 同一份 PDF 再上傳 → `{deduped:true}`，R2 PUT 次數 **0** |

### 3.6 真瀏覽器流程（JSDOM 整合測試，`node tools/ui-smoke.mjs`）

```
=== UI 靜態檢查 ===
  app.js 使用的元素 id: 40 / index.html 提供的 id: 54 / 缺少的 id: (無)
=== 模擬上傳 Excel（3,000 商品）===
  statProducts: 3000 · IndexedDB 商品數: 3000
=== 模擬選取 174 個 PDF ===
  立即顯示的總數: 共 174 個 · 完成 0 · 進行中 3 · 待處理 171   ← 不用等 I/O
  job rows: 174 {"ready":174}
  pdfStatus: 本批 174 個 PDF：已完成 174 個、自動配對 149 個。
  耗時: 1255ms
=== 結果 ===
  IndexedDB 標籤數: 174 · 已配對: 146 · Blob 數: 174 (11.9MB)
  條碼尾 6 碼 311051 搜尋結果含商品: true
  matchSummary: 顯示 174 / 174 個標籤 · 已配對 146 · 待確認 0 · 未配對 28
=== 重新選取同一批 ===
  標籤數 174 / Blob 數 174（沒有增加）
=== 判定 === ✅ 全部通過
```

### 3.7 Pages Functions + D1 + R2（Miniflare 真 SQLite / R2，`node tools/api-integration.mjs`）

```
✅ 建立 products / labels 資料表
✅ 第一次寫入 1,200 個商品
✅ 舊 payload (replace:true) 不會清空商品表         ← 修掉資料遺失風險
✅ 部分更新後商品總數不變
✅ 174 個 PDF 全部寫入 D1（174 筆，34.7ms/檔）
✅ R2 有 174 個物件 / 大小與原檔一致 / content-type 正確
✅ 重複上傳回報 deduped，資料列數不變
✅ 完整下載 200 + 正確大小
✅ Range 請求回 206 且只傳 1KB（content-range: bytes 0-1023/373788）
✅ 一次請求更新 174 筆配對（1.4s）
✅ 商品 label_id 同步連結
✅ bootstrap 回傳 1,200 商品 / 174 標籤 / hash
✅ health 回報 D1/R2 狀態
✅ 刪除後 D1 與 R2 都少一筆
✅ 缺少 DB binding 時回 503 與清楚訊息
=== 17 / 17 通過 ===
```

> 註：以上數字是在 Node/JSDOM/Miniflare 環境測得。**iPhone 實機的 I/O 一定更慢**，但關鍵改善是「結構性」的：每個檔案獨立、可重試、有 timeout、不再有 O(F×P) 主執行緒掃描、不重複寫入同一份 Blob。舊版在同樣環境下光是「模擬一次失敗」就再也回不來。

---

## 4. 新架構

```
index.html                 ← 只有畫面與樣式；<script type="module" src="./js/app.js">
js/app.js                  ← 事件綁定、搜尋、預覽、分享、手動配對、Excel
js/core/text.js            ← 正規化（與舊版完全相同的行為）
js/core/matcher.js         ← 索引式配對（純函式，可測試、可跑在 Worker）
js/core/match.worker.js    ← Web Worker：模糊比對移出主執行緒
js/core/hash.js            ← 內容指紋（大小 + 頭/中/尾取樣 → SHA-256）
js/core/queue.js           ← 有限並行佇列：重試、退避、暫停/繼續
js/core/pipeline.js        ← 每個檔案的狀態機（本機階段 / 雲端階段分離）
js/store/db.js             ← IndexedDB v3：metadata 與 Blob 分開、tx timeout
js/store/api.js            ← Pages Functions 客戶端
js/ui/jobs-view.js         ← 逐列更新的進度 UI
sw-v6.js                   ← App shell / JS 用 network-first
functions/api/[[path]].js  ← API：去重、批次同步、Range、非破壞性 merge
schema.sql / migrations/   ← 只新增欄位
```

### 4.1 每個檔案的狀態機

```
pending → hashing → saving → matching → ready → uploading → done
                 ↘ duplicate（同 hash + 同檔名，完全不重做）
                 ↘ failed（單檔失敗，可重試，不影響其他檔案）
```

UI 每一列會顯示「待處理 / 計算指紋 / 本機保存 / 配對中 / 已配對 / 上傳中 / 完成 / 已存在（略過）/ 失敗」，失敗列直接顯示原因。

### 4.2 本機階段與雲端階段完全分離

- 本機階段是**單一 runner**（一次一個檔案），每個檔案的 Blob 用**自己的小 transaction** 寫入（`durability: 'relaxed'`、15 秒 timeout、有 `onabort`、自動重試）。
- 每完成一個檔案的配對，**立刻**把它丟進上傳佇列；本機階段不必等網路。
- 上傳佇列：並行 2（可調）、每次請求 180 秒逾時、失敗退避重試、`pause()/resume()`、`onIdle()`。
- 沒有任何 `Promise.all(174)`。

### 4.3 去重（解決「重複累積」）

```
contentHash = SHA-256(大小 | 前 128KB | 中 128KB | 後 128KB)
labelId     = "L" + contentHash[0..20] + "-" + fnv1a(正規化檔名)
Blob 在 IndexedDB 以 contentHash 為 key（同內容只存一份）
R2 key  = labels/{labelId}.pdf（重複上傳直接略過）
D1      = id 主鍵 upsert（不會產生第二列）
```

### 4.4 大量商品不再逐檔掃描（解決 O(F×P)）

建立索引時，每個商品只做一次 `normalize / compact / tokenize / dice 預處理`，並建立三種倒排索引：

1. **條碼尾 6 碼** → 直接命中候選
2. **字元 bigram** → 中英文檔名都能命中（「義美小泡芙」→ `義美`、`美小`、`小泡`…）
3. **空白分隔詞**

配對時只對「幾十到幾百個候選」計分（計分公式與舊版完全相同，分數、信心等級、判斷依據都一致），並在 Web Worker 執行。5,000 商品：**每檔 1.1ms**。

### 4.5 IndexedDB 空間策略（解決 quota）

1. 匯入前用 `navigator.storage.estimate()` 估算：可用空間 < 需求 × 1.35 → 直接進「雲端優先」模式。
2. 匯入中若 `putBlob` 拋 `QuotaExceededError` → 即刻切換雲端優先，**後續 173 個照樣完成**（T10b）。
3. 雲端優先模式：本機只存 metadata（商品、檔名、hash、配對結果、R2 連結），PDF 從 R2 串流預覽／分享，完全不佔本機空間。
4. App 啟動時 `getAll('labels')` 不再包含任何 Blob（v2→v3 遷移會把舊 Blob 搬到獨立 store）。

### 4.6 Service Worker

- `index.html`、`js/*` → **network-first（3 秒超時）**，離線才用快取 → 部署後不會再「跑了舊版」。
- `vendor/*` → cache-first（很少變動）。
- `/api/*`、非 GET、含 `Range` 的請求 → 完全不攔截。
- `activate` 清掉所有舊 cache（`sw.js`、`sw-v4`、`sw-v5` 的 cache 都會被刪除）。

---

## 5. 保留的既有功能（都有測試或程式碼對照）

| 功能 | 狀態 |
|---|---|
| 條碼尾 6 碼搜尋 | ✅ `doSearch()` + `barcodeTail6` 完全保留（JSDOM 測試驗證） |
| 掃碼（html5-qrcode） | ✅ 保留，掃到後自動帶入尾 6 碼 |
| 手動配對 / 解除配對 / 人工鎖定 | ✅ 保留；人工配對不會被自動配對覆蓋，批次重新配對會跳過 |
| 配對管理（篩選、排序、勾選、批次操作） | ✅ 保留，改成分頁渲染（每次 60 列，可載入更多） |
| PDF.js 本地離線預覽 | ✅ 保留（`vendor/`，無 CDN），並加上 Range 下載 |
| Web Share API 分享到 WePrint | ✅ 保留，含不支援時的「下載後手動分享」備援 |
| D1 / R2 雲端共用 | ✅ 保留（binding 名稱 `DB`、`LABELS` 不變） |
| IndexedDB 離線快取 | ✅ 保留（metadata + Blob，容量不足時自動改雲端優先） |
| 上傳 Excel 後自動重新配對 | ✅ 保留，改成 Worker 分批執行 + 進度顯示 |

---

## 6. 檔案清單

### 新增

| 檔案 | 用途 |
|---|---|
| `js/app.js` | 主程式（原本 index.html 內的所有 JS） |
| `js/core/text.js` | 正規化與相似度（與舊版行為相同） |
| `js/core/matcher.js` | 索引式配對 + 暴力比對（測試用） |
| `js/core/match.worker.js` | 配對 Worker |
| `js/core/hash.js` | 內容指紋 / 穩定 label id |
| `js/core/queue.js` | 有限並行佇列（重試、暫停、繼續） |
| `js/core/pipeline.js` | 匯入狀態機 |
| `js/store/db.js` | IndexedDB v3（含 v2→v3 Blob 遷移） |
| `js/store/api.js` | API 客戶端 |
| `js/ui/jobs-view.js` | 進度 UI |
| `sw-v6.js` | 新版 Service Worker |
| `migrations/0002_labels_hash.sql` | 既有 D1 的欄位升級（只新增） |
| `tools/*` | 測試工具（fixtures / stress-test / ui-smoke / api-integration） |

### 修改

| 檔案 | 變更 |
|---|---|
| `index.html` | 只剩版面；PDF 卡片加上「選擇資料夾」、匯入進度卡片（狀態／進度條／暫停／繼續／重試失敗／清除完成）、儲存空間顯示；改用 `<script type="module">` |
| `functions/api/[[path]].js` | 商品批次改為 merge（DELETE 需 `confirm:"REPLACE_ALL"`）；上傳去重（`content_hash`/`size`）；新增 `POST /api/labels/sync`、`GET /api/health`；PDF 支援 Range；`ensureSchema()` 自動補欄位；R2 `put` 改傳 File（避免無長度串流被拒） |
| `schema.sql` | `labels` 加上 `content_hash`、`size` 與索引 |
| `README.md` | 更新架構、測試、部署說明 |

### 未變更（刻意保留）

- `_routes.json`（仍只把 `/api/*` 交給 Functions）
- `wrangler.toml`（binding 名稱 `DB` / `LABELS`、資料庫與 bucket 名稱完全不變）
- `vendor/*`（PDF.js、SheetJS、html5-qrcode 仍在本地；`fuse.min.js` 保留但不再使用）
- `sw.js`、`sw-v4.js`、`sw-v5.js`（保留檔案避免舊註冊 404；新版註冊的是 `sw-v6.js`）

---

## 7. 部署步驟（Cloudflare Pages）

> 前提：`DB` / `LABELS` binding 與 bucket 都不變，**不會重建或清空任何資料**。
>
> ⚠️ 新版把 JS 拆成 `js/` 下的 ES modules，`index.html` 仍是唯一入口，但**不能再用 file:// 雙擊開啟**（瀏覽器會擋模組載入）。
> Cloudflare Pages、GitHub Pages、`python3 -m http.server` 都正常。若你原本的習慣是「把 index.html 丟到某個地方就能跑」，請改成連同 `js/` 目錄一起部署。

### 步驟 1：推送程式碼

```bash
cd product-label-app
git add -A
git commit -m "Refactor PDF import: per-file state machine, worker matching, dedupe, resume"
git push origin main
```

Cloudflare Pages 會自動重新部署（Build command 留空、Output directory = `/`）。

### 步驟 2：D1 欄位升級（二選一）

**A. 讓 API 自動補（最省事）**：部署後第一次呼叫 `/api/bootstrap` 或上傳時，`ensureSchema()` 會用 `PRAGMA table_info` 檢查並 `ALTER TABLE ADD COLUMN`。只新增欄位，不動任何資料。

**B. 手動執行（建議，可在部署前先做）**

```bash
npx wrangler d1 execute product-label-app --remote --file=./migrations/0002_labels_hash.sql
```

若欄位已存在會回報 `duplicate column name`，可以忽略。

### 步驟 3：驗證（含「資料沒有被刪」的對照）

**部署前的基準（2026-11-19 讀取正式環境）：**

| 項目 | 數量 |
|---|---|
| D1 `products` | **22,481** |
| D1 `labels` | **2** |

**部署後請確認這兩個數字沒有變少：**

```bash
curl -s https://product-label-app.pages.dev/api/bootstrap \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('products',j.products.length,'labels',j.labels.length)})"
# 期望：products 22481（或更多）、labels ≥ 2
```

如果數字變少，請立即 `git revert` 並回報 —— 但在新版程式碼裡，唯一的 `DELETE FROM products` 需要 `{"mode":"replace","confirm":"REPLACE_ALL"}`，前端不會送出這個組合（T11 已驗證）。

### 步驟 4：驗證

```bash
# 1) API 與資料筆數
curl https://product-label-app.pages.dev/api/health
# {"ok":true,"d1":true,"r2":true,"products":...,"labels":...}

# 2) 前端是新版（應該看得到「匯入進度」卡片）
curl -s https://product-label-app.pages.dev/ | grep -c "jobList"     # 應為 1

# 3) JS 模組可取得
curl -s -o /dev/null -w "%{http_code}\n" https://product-label-app.pages.dev/js/app.js   # 200
```

### 步驟 5：手機端確認

1. 用 Safari 開啟網址（會自動註冊 `sw-v6.js`，舊 cache 會被清掉）。
2. 「上傳」頁應看到新的 **📥 匯入進度** 卡片。
3. 一次選 174 個 PDF → 立刻看到「共 174 個 · 待處理 174」。
4. 過程中可暫停／繼續；完成後失敗的檔案會列出原因，按「↻ 重試失敗」只重跑失敗的。

> 若手機仍然看到舊畫面：請確認 `curl` 取到的 HTML 含 `jobList`（伺服器端已是新版）。若是舊版，代表 Pages 還沒部署完成；若伺服器端是新版但你看到舊畫面，表示該分頁還被舊 Service Worker 控制 —— 這是舊 SW 的 cache-first 行為造成的，新版 SW 一旦接管就不會再發生（可在 Safari 設定中查看「網站資料」確認 cache 已更新）。

### 步驟 6：回滾

```bash
git revert <commit>   # 或 git reset --hard <上一個 commit> && git push -f
```

資料層無需回滾：`content_hash` / `size` 是額外欄位，舊版程式碼會忽略它們。

---

## 8. 開發與測試

```bash
cd tools
npm install                # fake-indexeddb、jsdom、miniflare
node stress-test.mjs       # 舊版重現 + 新版壓測（T1–T12）
node ui-smoke.mjs          # JSDOM：真實 DOM 綁定 + 174 檔匯入 + 搜尋
node api-integration.mjs   # Miniflare：真 SQLite + R2，23 項 API 檢查（含 meta/ETag/revision）
node bench-real-catalog.mjs            # 用線上真實商品目錄量測新舊配對成本（可加 products.json 參數）
```

本機跑整個網站（含 Functions）：

```bash
npx wrangler pages dev . --d1 DB=product-label-app --r2 LABELS
```

---

## 9. 已知限制與建議的下一步

1. **iOS 前景限制**：本機階段已把每個檔案縮到 4ms 級別，但 174 × 1.5MB 的寫入仍受裝置 I/O 限制。若使用者常在鎖屏狀態下匯入，建議用「雲端優先」模式（設定裡可手動選擇），讓 PDF 直接進 R2。
2. **伺服器端配對**（可選）：目前配對在 Worker 完成後用 `POST /api/labels/sync` 上傳結果。若要完全免除手機 CPU 負擔，可把 `matcher.js` 直接搬到 Pages Function 執行「上傳後自動配對」；架構上已預留（`labels/sync` 就是同一個資料介面）。
3. **商品載入**：bootstrap 仍是一次回傳全部商品（22,481 筆約 2–3MB JSON），但**只在 revision 變動時才發生**：平常開頁只讀 2 列 meta。商品數再翻倍時建議改成 `/api/products?since=` 增量同步（介面已預留 revision）。
   另外索引建立（22k 商品約 0.9 秒）在 Worker 內完成；只有 Worker 不可用時才會退回主執行緒（且延後到第一次真正需要配對時才建立，不會卡在啟動階段）。
4. **PDF 指紋取樣**：目前用「大小 + 頭/中/尾各 128KB」，對同一份 PDF 重新掃描、重新命名後的去重仍有效；若需要「跨檔名」去重，可改成完整檔案 SHA-256（成本較高）。

---

## 10. 部署記錄

| 項目 | 內容 |
|---|---|
| 部署時間 | 2026-11-19（UTC+8 下午） |
| 推送 commit | `5890bac`、`89c5d26`、`d7026c2`（`9e0352f → main`，fast-forward） |
| 部署方式 | GitHub push → Cloudflare Pages 自動建置 |
| 驗證結果 | `node tools/deploy.mjs verify` **全綠** |

驗證項目（正式站 `https://product-label-app.pages.dev`）：

```
✅ index.html 是新版（含匯入進度 UI）
✅ 已註冊 sw-v6.js
✅ /js/app.js 47,260 字元 · /js/core/pipeline.js 21,059 字元
✅ /js/core/match.worker.js · /js/core/matcher.js · /sw-v6.js 內容正確
✅ vendor：pdf.min.mjs / pdf.worker.min.mjs / xlsx.full.min.js / html5-qrcode.min.js 全部 200
✅ /api/health：products 22481 / labels 2 / r2 true
✅ 商品數 22481 → 22481（+0）
✅ 標籤數 2 → 2（+0）
✅ Range 請求回 206（bytes 0-1023/67981）
```

正式環境端到端自我測試（建立 → 重複上傳 → 批次配對同步 → 下載 → Range → 刪除）：

```
起始            labels 2
上傳            ok, deduped=false
重複上傳        ok, deduped=true      ← R2 未重寫、D1 未新增列
批次配對同步    ok, count=1
下載            200, 2048 bytes
Range           206, bytes 0-99/2048
建立後          labels 3
刪除後          labels 2              ← 測試資料完全清除
D1 欄位         content_hash / size 已自動補上（bootstrap 回傳 hash 欄位）
```

> 部署未動到任何既有資料：商品 22,481 筆、既有 2 筆舊格式標籤都保持原樣。

---

## 11. 事故與修正：D1 免費額度用盡（2026-11-19）

### 症狀

1. 手機開啟網站，紅色橫幅顯示「雲端 API 尚未啟用」——但 Cloudflare 設定完全正常。
2. 之後 `/api/health` 回 `D1_ERROR: Your account has exceeded D1's free tier daily row read limit`，
   `/api/bootstrap` 回 `error code: 1101`。

### 兩個真正的原因

**原因 A（誤判，前端）：** `loadCloudData()` 把「雲端 bootstrap」與「寫入本機 IndexedDB 快取」
包在同一個 `try` 裡。iOS 上單一交易寫 22,481 筆會超過 60 秒逾時 → 例外 → `catch` 把
`state.cloudEnabled` 設成 `false`，於是畫面顯示「雲端 API 尚未啟用」，而且按「同步」會直接中止。
資料其實完全沒問題，是錯誤訊息騙了操作者。

**原因 B（真的把額度燒完，後端）：** 免費方案每天 5,000,000 列讀取。

| 動作 | 舊版讀取列數 | 新版讀取列數 |
|---|---|---|
| `/api/health`（每 8 秒被 deploy verify 輪詢） | 約 45,000（兩次 `COUNT(*)` 掃 22,481 列） | **2** |
| 每次開啟頁面 `/api/bootstrap` | 22,481 | 0（revision 相同時不呼叫） |
| 每次開啟頁面的版本檢查 | — | **2**（`/api/meta`） |
| 標籤清單 | 22,481 + 標籤 | 只有標籤（數十列） |
| 同 revision 再次 bootstrap | 22,481 | 0（邊緣快取／ETag 304） |

以 5,000,000 ÷ 22,481 ≈ **220 次全量 bootstrap／天**，再加上 verify 每 8 秒的 `COUNT(*)`，
額度在半天內就會用完。用完之後**任何**讀取都會失敗，所以 App 看起來像「雲端沒設定」。

### 修正

1. **後端** `functions/api/[[path]].js`
   - 新增 `meta` 表（`products_revision` / `labels_revision`），寫入商品或標籤時 `bumpRevision()`。
   - `/api/health` 只讀 2 列 meta，**全檔已無 `COUNT(*)`**。
   - 新增 `/api/meta`（2 列）、`/api/labels`（只有標籤）。
   - `bootstrap` 用 `revision` 當 ETag 與 `caches.default` 邊緣快取 key，支援 `If-None-Match → 304`
     （304 不會讀商品表）。
2. **前端** `js/app.js`
   - 開頁先打 `/api/meta`；revision 與本機記錄相同 → **直接用本機快取**（只補抓標籤），完全不碰商品表。
   - revision 不同才 `bootstrap`，並把新 revision 寫進 IndexedDB（`cloudRevision`）。
   - 本機快取寫入改成獨立 `try`：失敗只顯示「本機快取寫入失敗（不影響雲端）」，
     絕不再把 `cloudEnabled` 設回 `false`。
   - 商品快照分塊寫入（`saveProductsChunked`），並用簽章比對避免每次重寫 22,481 筆。
3. **錯誤訊息** `js/store/api.js`：D1 錯誤會翻成
   「雲端資料庫暫時不可用（D1 免費額度每日 UTC 午夜重置，或可升級方案）」，
   不再讓人誤會是「沒啟用」。
4. **部署驗證** `tools/deploy.mjs`：等待上線只輪詢靜態 `index.html`（**0 次 D1 讀取**），
   驗證階段只查一次資料筆數。
5. **資料庫**：`schema.sql` 與 `migrations/0003_meta_revision.sql` 只新增 `meta` 表，
   **不動 products / labels 既有資料**（`CREATE TABLE IF NOT EXISTS` + `INSERT OR IGNORE`）。

### 測試（全部通過）

```
tools/cloud-smoke.mjs       7 個情境、20 項斷言  ✅（含「重開頁不重抓 22,481 列」、「revision 變動才重抓」）
tools/api-integration.mjs   23 / 23             ✅（含 /api/meta 不含商品、ETag 304、revision 遞增）
tools/ui-smoke.mjs                              ✅（174 檔、搜尋、配對管理）
tools/stress-test.mjs       T1–T12              ✅（含 174 檔端到端、暫停/繼續、去重）
```

### 給使用者的結論

- 這次「雲端沒啟用」是**前端錯誤處理**造成的誤報，不是 Cloudflare 設定問題；已修正。
- 帳號的 **D1 免費每日列讀取額度**在事發當天已用完，UTC 午夜（香港時間早上 8 點）自動重置。
  重置前雲端資料讀不到，App 會用本機快取運作。
- 修正後一次正常開頁只需 **約 2–4 列讀取**（原本 22,481 列），
  等同每天可開頁數從約 220 次提升到數十萬次級別。
- 若仍想完全避免免費額度風險：Cloudflare 方案升級到 Workers Paid（D1 讀取額度大幅提高）。

### 實際部署與上線驗證（2026-11-19 20:07 UTC）

| 項目 | 結果 |
|---|---|
| 推送 | `main` = `3a2dac2`（`71367bf → ae01274 → 17b5c6c → 3a2dac2`） |
| 靜態檔 | 線上 `index.html`、`js/app.js`(56,539B)、`js/store/api.js`(4,563B)、`js/core/pipeline.js`、`js/core/matcher.js`、`sw-v6.js` 與本地 **SHA-256 完全一致** |
| Functions | `/api/meta`、`/api/labels` 路由已存在（部署前是 404） |
| `/api/meta` 回應 | `{"cloud":true,"degraded":true,"schemaError":"D1_ERROR: no such table: meta"}` |
| `/api/health` 回應 | `{"ok":false,...,"metaTable":false,"schemaError":"D1_ERROR: ... exceeded ... free tier daily row read limit"}` |

**為什麼 meta 表還沒建起來**：`CREATE TABLE IF NOT EXISTS meta` 本身需要讀 schema，而當天的列讀取額度已經用完，
所以 DDL 也被擋下（`ensureSchema` 會記下 `schemaError` 並在每次請求時重試）。
**額度在 UTC 午夜（香港 08:00）重置後，第一個 API 請求就會自動建立 `meta` 表，不需要手動跑 SQL。**

在此期間的預期行為（已用 `deploy check` / curl 驗證）：

- `deploy check` → `✅ Functions 是新版（/api/meta 路由存在）` + `⚠️ API 可連線，但 D1 今天讀不到資料`
- 手機開啟 App → 顯示 `無法連線雲端：D1_ERROR: ... exceeded ... ｜雲端資料庫暫時不可用（D1 免費額度每日 UTC 午夜重置，或可升級方案）`，
  **不再是誤導的「雲端 API 尚未啟用」**；本機 IndexedDB 資料仍可瀏覽、搜尋、看 PDF。
- 額度重置後 → 第一次開頁做一次全量 bootstrap 並建立 `meta` 表，之後開頁只需約 2 列讀取。

---

## 12. 額度重置後的正式站複驗（2026-11-20 05:56 UTC / 13:56 HKT）

`meta` 表在額度重置後**由 API 自動建立**（`degraded:false`），不需要手動跑 SQL。

### `tools/live-verify.mjs`：20 / 20 通過

```
=== 1. 便宜的版本檢查 ===
✅ /api/meta 200、degraded:false、不含商品陣列
✅ x-d1-rows-read: 2

=== 2. bootstrap ===
✅ 200，2,279ms，3,299KB
✅ 商品 22,481（資料一筆沒少）
✅ 標籤 176（174 筆有新 hash，2 筆舊格式）
✅ 每個標籤都有 hash 欄位
✅ ETag W/"bootstrap-3.5" + x-data-revision
✅ 帶 If-None-Match 回 304（0 次商品表讀取）

=== 3. /api/labels ===
✅ 只回 176 個標籤（71.3KB），完全不含 22,481 筆商品

=== 4. Range ===
✅ 206 bytes 0-1023/67981

=== 5. 端到端 ===
✅ 上傳（deduped:false）→ 重複上傳（deduped:true，R2 沒重寫）
✅ labels_revision 由 1 → 3（寫入會遞增，前端才知道要更新）
✅ 批次配對同步 count:1
✅ 下載內容一致（191 bytes）· Range 206 bytes 0-99/191
✅ 刪除暫存標籤，標籤數回到 176（測試資料完全清除），revision 3 → 5
```

`node tools/deploy.mjs verify`：**驗證通過**（前端 7 項、vendor 4 項、health、商品 22,481 / 標籤 176、Range 206）。

### 讀取成本對照（正式站實測）

| 情境 | D1 讀取列數 | 備註 |
|---|---|---|
| 一般開頁（revision 沒變） | `/api/meta` **2 列** + `/api/labels` 176 列 = **178** | 原本 22,481 |
| 開頁且 revision 變了 | 22,481（一次）+ 之後走上面那條 | 有 `cache-control: max-age=60` 與 ETag |
| 再次請求 bootstrap 且 revision 未變 | **0**（304） | 已實測 `status=304` |
| `/api/health` | **2 列** | 原本約 45,000 |

以 500 萬列/日計算：修正前約 **220 次開頁**就會用完；修正後一般開頁約 178 列，
可支撐**約 28,000 次開頁／日**，等於同一個免費額度下安全邊界提高約 126 倍。

---

## 13. 新增：標籤編輯與重複標籤清理（2026-11-21）

需求：使用者反映「有些標籤、有些資料是錯的」，主要是**同一份 PDF 出現多筆重複**，
希望可以自己修改／刪除標籤。

### 新增功能

| 功能 | 位置 | 說明 |
|---|---|---|
| 🔁 重複篩選 | 配對管理 → 篩選列 | 以 PDF 內容指紋（`hash`）判定；舊資料沒有 hash 時退回用名稱比對。按鈕上直接顯示「多出幾筆」 |
| 重複提示橫幅 | 配對管理上方 | 顯示「發現 N 組重複，共 M 筆多餘」，兩個一鍵按鈕 |
| 保留這筆，刪除其他 N 筆 | 每筆重複標籤上 | 由使用者自己決定留哪一筆，其他同內容的刪掉 |
| 每組只留一筆 | 橫幅按鈕 | 自動選擇保留：人工配對 → 已配對 → 最新上傳 |
| 勾選多餘的 | 橫幅按鈕 | 把每組多餘的自動勾選起來，可再人工確認後批次刪除 |
| ✏️ 編輯標籤 | 每筆標籤 → 編輯 | 改「顯示名稱」；同一個視窗可直接「改成其他商品」或「刪除此標籤」 |
| 🗑 刪除所選標籤 | 批次動作列 | 勾選後一次刪除，雲端 PDF 一起刪 |
| 重複標記 | 每筆標籤上 | `重複 ×3` 標籤，一眼看出同組有幾筆 |

### 刪除時會做的事（三個地方一起清）

1. **雲端 D1**：刪除 `labels` 那一列、把 `products.label_id` 清空
2. **雲端 R2**：刪除 `labels/<id>.pdf`；批次刪除用 `POST /api/labels/bulk-delete`（一次請求，最多 300 筆）
3. **本機 IndexedDB**：刪除標籤記錄；Blob **只有在沒有其他標籤共用同一個 hash 時**才刪除（避免把還在用的檔案刪掉）

刪除與改名都會遞增 `labels_revision` / `products_revision`，其他裝置下次開頁就會更新。

### API 變更

- `PATCH /api/labels/:id` 改為**部分更新**：只改 body 有帶的欄位。
  這修掉一個潛在資料問題：舊版一律覆寫，若前端只送 `nameFromFile` 會把配對資料洗掉。
  新增支援 `nameFromFile`（標籤顯示名稱，上限 300 字元）。
- 新增 `POST /api/labels/bulk-delete`，body `{ "ids": [...] }`（上限 300 筆）。
  會先刪 R2 物件，再用 `DB.batch()` 一次清 D1，最後遞增版本號。

### 測試

`tools/label-edit-smoke.mjs`（JSDOM + fake-indexeddb，**33 / 33 通過**）：

```
1. 重複偵測      3 筆同 hash 的群組與 2 筆群組都正確辨識，多餘 3 筆、篩選數字 3、列表有「重複 ×3」
2. 保留這筆       指定保留人工配對那筆 → 其他 2 筆消失；共用 Blob 沒有被誤刪
3. 每組只留一筆   自動保留「人工配對 → 最新上傳」那筆，重複數字歸零、橫幅消失
4. 修改名稱       IndexedDB 與畫面都更新，配對資料沒有被洗掉
5. 刪除單筆       IndexedDB 記錄與 Blob 都刪除，統計同步
6. 批次刪除       勾選 2 筆一次刪除，選取清單清空，本機只剩 2 個 Blob
```

回歸測試：`ui-smoke`（174 檔、搜尋、配對管理）✅、`cloud-smoke`（雲端同步 7 情境）✅、
`api-integration` **32 / 32** ✅（新增改名與批次刪除 9 項）、`stress-test` T1–T12 ✅。

`sw-v6.js` 版本由 `v9` → `v10`，確保手機拿到新的 `app.js`（舊快取不會卡住）。

---

## 14. 新增：支援 PDF 以外的檔案（.wdfx 等 WePrint 可讀格式）

背景：使用者把 PDF 轉成 `.wdfx`（WePrint App 讀得到），但原本的選擇器
`accept="application/pdf,.pdf"` 會讓這些檔案在 iPhone 上變成灰色不能選；
即使選進來，`intake()` 也會用 `/\\.pdf$/` 把它們全部過濾掉。

### 改法：改用「檔頭位元組」判斷格式，不再看副檔名

新增 `js/core/filetype.js`：

| 檔頭 | 判定 | 站內行為 |
|---|---|---|
| `%PDF-` | `kind: 'pdf'` | PDF.js 預覽（**改名成 .wdfx 的 PDF 也能預覽**）|
| JPEG / PNG / GIF / WebP / HEIC / BMP / TIFF | `kind: 'image'` | 直接顯示圖片 |
| `PK\x03\x04` / OLE / PostScript 等 | `kind: 'file'` | 保存、上傳、分享；不預覽 |
| 其他（例如真正的二進位 .wdfx） | `kind: 'file'`，保留原 mime 與副檔名 | 保存、上傳、分享；不預覽 |

### 具體變更

1. **`index.html`**：`選擇多個 PDF` → `選擇多個檔案`，移除 `accept` 限制（iOS 才能選到 `.wdfx`）。
2. **`js/core/pipeline.js`**
   - `intake()` 改為 async：先讀每個檔案的檔頭再建立 job（174 個檔案約 30ms）。
   - 不再用副檔名過濾；job / label 增加 `kind`、`mime`、`ext`。
   - `nameFromFile` 改成去掉**任何**副檔名（原本只去 `.pdf`）。
3. **`js/app.js`**
   - 預覽分三路：PDF → PDF.js、圖片 → `<img>`、其他 → 「此格式無法在網站內預覽，請直接分享到 WePrint 或下載」。
   - 分享／下載保留**原始檔名與 Content-Type**（WePrint 靠這兩者判斷格式）。
   - 標籤列表顯示格式徽章（例如 `WDFX（不支援預覽）`、`PNG（可預覽）`）。
4. **`functions/api/[[path]].js`**
   - R2 物件 key 由 `labels/<id>.pdf` 改為 `labels/<id>.<ext>`，並存 `mime` 欄位（`ensureSchema` 會自動 `ALTER TABLE`）。
   - 上傳改用真正的 Content-Type；下載回應帶回儲存的 mime，`?download=1` 時用 `attachment`。
5. **`schema.sql` / `migrations/0004_label_mime.sql`**：新增 `mime TEXT DEFAULT 'application/pdf'`（純新增欄位）。

### 測試

`tools/filetype-smoke.mjs`（**24 / 24 通過**）：

```
1. 檔頭判斷：PDF 改名 .wdfx → pdf；PNG/JPEG → image；DOCX → file；未知二進位 → file（保留 .wdfx）
2. 匯入流程：3 個檔案（.wdfx 的 PDF、PNG、真 .wdfx）全部收下，kind 正確，Blob 都寫入本機
3. 站內預覽：圖片顯示 <img>；未知格式顯示「無法在網站內預覽」並提示可用 WePrint
4. 上傳／分享：表單帶 mime=application/octet-stream、ext=wdfx、原始檔名；
   分享出去的檔案名稱仍是 洗髮精 400ml.wdfx、type=application/pdf
```

回歸：`api-integration` 32/32 ✅、`ui-smoke` ✅（174 PDF）、`label-edit-smoke` 38/38 ✅、`stress-test` T1–T12 ✅。

### 上線與驗證（2026-11-24 15:03 UTC）

`main` = `45f8e07`（Cloudflare Pages 已建置）。正式站實測 **14 + 20 項全部通過**：

```
✅ index.html：id="pdfInput" multiple（已移除 accept，iOS 可選 .wdfx）
✅ /js/core/filetype.js 已上線；/js/app.js 含「無法在網站內預覽」
✅ /api/health ok、meta 表存在（products_revision 5 / labels_revision 7）
✅ 既有 176 筆標籤的 mime 欄位自動補上預設值（176/176）
✅ 上傳 .wdfx（副檔名 wdfx、mime octet-stream）：檔案名、mime、顯示名稱都正確
✅ 下載 Content-Type: application/octet-stream（不再硬寫 application/pdf）
✅ Content-Disposition 保留 洗髮精 400ml.wdfx（inline 與 ?download=1 的 attachment）
✅ Range 206（bytes 0-9/69）對非 PDF 副檔名同樣正常
✅ bootstrap 商品 22,481 筆不變、ETag 304、標籤 176 筆
✅ 測試用暫存標籤已刪除，標籤數回到 176
```

### 修正：`.wdfx` 選得到但「上傳不到」

上線後使用者回報選了 `.wdfx` 沒有任何反應，原因是 **`handlePdfSelection()` 自己又做了一次副檔名過濾**：

```js
const files = Array.from(fileList || []).filter(f => /\.pdf$/i.test(f.name || ''));   // ← 把 .wdfx 全丟掉
if (!files.length) { toast('沒有可處理的 PDF'); return; }
```

`pipeline.intake()` 已經改成看檔頭，但畫面層這一關沒改，所以檔案在進入流程前就被丟棄（只跳一個小 toast，
很容易漏看）。修正內容：

1. `handlePdfSelection()` 不再用副檔名過濾，只排除 0 bytes 的檔案，並在狀態列說明原因
   （例如 iCloud 檔案還沒下載完成）。
2. 上傳卡片加入可展開的「選不到檔案？」4 步說明（分享 → 儲存到「檔案」 → 瀏覽 → 灰色代表頁面是舊版）。
3. 卡片右下角加 **介面版本 3.1** 標記：以後只要看這個就知道手機跑的是不是新版。
4. 進度摘要改口徑「本批 N 個檔案」（原本寫 PDF）。

測試：`tools/filetype-smoke.mjs` 增加「從真正的 `<input type=file>` 選 .wdfx」情境（**28 / 28 通過**），
`ui-smoke`（174 個 PDF）也重新通過。

### 加強：抓「同名不同檔」的重複（PDF ↔ 轉檔後的 .wdfx）

使用者的實際資料（2026-11-24）：**359 筆標籤 = 172 個 .pdf + 187 個 .wdfx**。
因為 `.wdfx` 是 PDF 轉檔來的，兩者**內容 hash 不同**，所以原本只比 hash 的重複偵測抓不到，
造成「同一張標籤在清單裡出現兩次」。

改成兩層判定：

| 層級 | 判定方式 | 標記 | 例子 |
|---|---|---|---|
| 1 | 內容指紋 `hash` 相同 | `重複 ×N` | 同一份 PDF 上傳兩次 |
| 2 | 名稱相同（去掉副檔名、空白、`_`、`（）` 等檔名雜訊後只比中英數字） | `同名 ×N` | `白象…標籤_7x4.pdf` 與 `白象…標籤_7x4.wdfx` |

- 「多餘的」清單演算法：先每組同內容只留一筆 → 每種內容取代表 → 同名群組再只留一筆，
  因此**不會重複計算**，得到的是最小刪除集。
- 「保留這筆，刪除其他 N 筆」優先用同名群組，讓使用者自己決定要留 PDF 還是 `.wdfx`。
- 橫幅會說明兩種重複各幾筆。

以使用者現有資料計算：**44 組同名重複、共 45 筆多餘**（同內容重複 0 筆）。

測試：`tools/label-edit-smoke.mjs` **44 / 44**（新增「同名不同檔」情境，含保留 `.wdfx` 後刪掉 PDF），
`filetype-smoke` 28/28、`ui-smoke` 全數通過。

---

## 15. 介面調整：分頁順序、清除雲端資料（2026-11-24）

### 分頁順序互換

`搜尋/掃碼` 移到最前面並設為預設開啟的頁面，順序變成
**搜尋/掃碼 → 配對管理 → 上傳**（原本是 上傳 → 配對管理 → 搜尋/掃碼）。
`sw-v6.js` 版本 `v10 → v11`，確保手機拿到新介面。

### 清除雲端資料（危險操作，三重保護）

`上傳` 分頁最下方新增 **「🧨 清除雲端資料…」**（與「清除所有本地資料」分開）。

視窗內可選三種範圍：

| 選項 | 會刪除 | 不會動到 |
|---|---|---|
| **只清除標籤與 PDF**（預設） | D1 `labels` 全部＋R2 `labels/` 全部檔案＋商品 `label_id` 清空 | 商品 22,481 筆 |
| **全部清除** | 上列 + 商品 | — |
| **只清除商品** | 商品全部 | 標籤與 PDF |

三重保護：
1. 視窗先顯示目前筆數（標籤 / 商品），避免清錯東西。
2. 必須在輸入框打「**清除**」兩個字，按鈕才會啟用。
3. 按下去再跳出一次 `confirm()`；伺服器端也要求 `confirm === '清除'`，並驗證 `scope` 只能是 `labels / products / all`。

清除後：
- 伺服器會 **同時刪 R2 物件**（`list` 分批 1000 筆 + `delete(keys)` 批次）與 D1 資料，並遞增 revision。
- 前端會同步清掉本機 IndexedDB 的標籤／Blob（或商品），避免下次「同步」把舊資料傳回雲端。
- 完成後自動 `reloadCloud()`，畫面立刻反映。

測試：`tools/api-integration.mjs` **39 / 39**（新增 6 項：錯誤確認字串被拒、scope 不合法被拒、清標籤不動商品、
商品 `label_id` 清空、R2 歸零、清商品歸零），`tools/label-edit-smoke.mjs` **57 / 57**
（新增分頁順序、視窗顯示筆數、必須輸入「清除」才能按、送出內容正確、本機同步清空）。

---

## 16. 「不想再留 PDF」→ 只保留 .wdfx（2026-11-24）

使用者需求：轉成 `.wdfx` 之後不想再保留 PDF。用「清除雲端資料」會連 `.wdfx` 一起清掉，太粗暴，
因此在 **配對管理** 上方新增「格式」區塊：

```
格式：PDF 172 個 · WDFX 187 個
[🧹 每組只保留 .WDFX]  [🗑 刪除所有 PDF]
```

### 🧹 每組只保留 .WDFX（建議）

- 依「同名」（去副檔名與檔名雜訊）分組，每組只保留 `.wdfx`，刪掉同組的 PDF。
- **配對會先轉移**：若該組的 PDF 有人工配對、而 `.wdfx` 沒有，會先把 `productId / matchedProductName /
  matchSource / matchScore / matchConfidence / matchGap / matchWhy` 複製到 `.wdfx`
  （本機 IndexedDB + 雲端 PATCH + 商品的 `label_id` 一起改），再刪 PDF。
- 若 `.wdfx` 本身已經有配對，不會被覆蓋。
- 沒有 `.wdfx` 版本的 PDF（孤兒）**不會被這個按鈕刪除**，狀態列會提示「還有 N 個 PDF 沒有 .wdfx 版本」。

### 🗑 刪除所有 PDF

- 連孤兒 PDF 一起刪；若有孤兒會多跳一個確認視窗，明確告知「刪除後就完全沒有檔案了」。
- 沒有 PDF 時兩個按鈕自動停用。

### 刪除的實作

`deleteLabels()` 現在會把雲端 ID **每 250 筆一批**送出（伺服器上限 300），避免一次請求過大；
本機同步刪除 IndexedDB 記錄與 Blob（共用同一個 hash 的 Blob 不會誤刪）。

測試：`tools/label-edit-smoke.mjs` **70 / 70**（新增 13 項：格式統計、孤兒判定、配對轉移、
不覆蓋既有配對、商品 labelId 跟著搬、IndexedDB 同步、狀態列提示、按鈕停用）。
`ui-smoke` 全數通過。`sw-v6.js` 版本 `v11 → v12`。

---

## 17. 「稍後處理」：商品庫還沒有的標籤壓到最後（2026-11-24）

問題：使用者轉檔上傳的 `.wdfx` 有許多商品**還沒建進商品資料庫**，這些標籤在配對管理
（尤其按「最新上傳」排序時）全擠在最前面，擋住真正要處理的項目。

解法：每個標籤可以標記為 **⏳ 稍後處理**，此後：

- **一律排在清單最後**（不論用哪一種排序），不會再擋在頂部；
- 篩選器新增 **「⏳ 已延後 (N)」**，隨時可以找回；
- **「未配對」篩選會自動排除已延後的**，讓「未配對」只顯示現在真的能處理的；
- 統計列顯示「已延後 N」；
- 標記狀態存在 **D1 + IndexedDB**，換裝置也看得到。

操作方式：

| 位置 | 動作 |
|---|---|
| 每一筆標籤 | **⏳ 稍後處理** / **↩️ 取消延後** |
| 批次動作列 | **⏳ 延後所選**、**↩️ 取消延後** |
| 程式/測試 | `window.app.deferAllUnmatched()`（把目前所有未配對一次延後，有確認視窗） |

實作細節：

- `schema.sql` / `migrations/0005_label_deferred.sql` 新增 `labels.deferred INTEGER DEFAULT 0`（純新增欄位，API 首次請求自動 `ALTER`）。
- `PATCH /api/labels/:id` 支援 `deferred`（仍為部分更新，不會清掉配對）。
- `POST /api/labels/sync` 也支援 `deferred`，所以一次延後幾百筆只需 **一個請求**（前端每 200 筆一批）。

測試：`tools/api-integration.mjs` **42 / 42**（新增 3 項：PATCH deferred 不清配對、可取消、
`/api/labels` 回傳 deferred）；`tools/label-edit-smoke.mjs` **82 / 82**（新增 12 項：
延後後排最後、標記顯示、數字統計、未配對排除延後、已延後篩選、批次延後、取消還原、IndexedDB 持久化）。
`ui-smoke` 全數通過；`sw-v6.js` → `v13`。

### 順帶修正：商品與標籤「分開比版本」（大幅降低 D1 讀取）

上線後（2026-11-24 21:14 UTC）D1 免費額度再次用盡，原因是：**只要標籤有任何變動，
合併版本的 revision 就變**，於是下一次開頁又整包讀 22,481 列商品。

改成兩條版本線：

| 版本 | 什麼時候變 | 開頁成本 |
|---|---|---|
| `productsRevision` | 商品清單（Excel）變動 | 變了才 bootstrap（22,481 列） |
| `labelsRevision` | 上傳／配對／改名／延後／刪除 | 只補抓 `/api/labels`（幾百列） |

前端在 IndexedDB 分別記住這兩個版本（`cloudProductsRevision` / `cloudLabelsRevision`），
所以「只改標籤」的日子裡，開頁只讀 **2 列 meta（＋必要時幾百列標籤）**，完全不碰商品表。

`bootstrap` 回應也新增 `productsRevision` / `labelsRevision` 兩個欄位。

測試：`tools/cloud-smoke.mjs` 新增「只有標籤版本變動 → 完全不重抓商品」與
「只補抓標籤」兩項，全部通過（全 20 項）。

---

## 18. Excel 商品清單：先比對、只同步有變動的（2026-11-24）

問題：以前每次上傳 Excel 都會**整份 22,481 筆重傳**（分成 113 個請求），而且：
Excel 裡已移除的商品**雲端不會刪**（本機刪了，下次 bootstrap 又被拉回來 → 兩邊不一致）。

現在上傳 Excel 後，**先比對、跳出確認視窗、只送差異**：

```
📊 Excel 比對結果
商品清單.xlsx · 22,481 列
➕ 新增 12   ✏️ 修改 5   ➖ 刪除 3   ＝ 未變 22,461
（明細最多各列 50 筆，刪除的會標「⚠️ 有配對標籤」）
☑ 同時把雲端已不存在的 3 個商品刪除
    ⚠️ 其中 1 個有配對標籤 → 這些標籤會變成「未配對」（檔案不會刪除）
[套用 17 筆變更，刪除 3]  [取消]
```

### 比對規則

- **身分**：先比對條碼，再比對正規化名稱 → **同條碼改名只算「修改」**，不會變成「刪除＋新增」，
  商品的 `id`、標籤配對、`labelId` 全部保留。
- 四種結果：新增 / 修改（名稱、主條碼、第二條碼任一不同）/ 刪除（Excel 已沒有）/ 未變。
- 完全沒變的檔案：視窗只顯示「沒有任何變動」，按下去**不會送出任何請求**。

### 只送差異

| 動作 | 以前 | 現在 |
|---|---|---|
| 商品上傳 | 22,481 筆 → 113 個請求 | 只有變動的（通常 0–20 筆 → 1 個請求） |
| 刪除已移除商品 | 不會刪，會復活 | `POST /api/products/delete`（每批 ≤ 250） |
| 本機 IndexedDB | `replaceProducts` 整表重寫 | `putProducts` / `deleteProducts` 只動差異 |

`POST /api/products/delete {ids:[…]}`：
- 每批上限 300（超過回 400，前端自動分批）
- 同時把指向這些商品的標籤**解除配對**（`product_id`/`matched_product_name`/`match_*` 清空），
  **標籤檔案（R2）不會被刪**
- 遞增 `products_revision`（解除配對時也遞增 `labels_revision`）

### 順手修掉的兩個 bug

1. `findCol` 的模糊比對會把「第二條碼」欄位認成「條碼」，導致每次比對都誤判「修改」→
   改成「先精確、再包含、最後才反向包含」，並排除已用掉的欄位。
2. `applyExcelDiff` 重新配對前沒有先 `pipeline.setLabels(state.labels)`，在標籤尚未同步到 worker 時
   會把標籤清單清空 → 已補上。

測試：新增 `tools/excel-diff-smoke.mjs` **24 / 24**（真的產生 `.xlsx` → 比對 → 確認視窗 → 套用／取消／
取消勾選刪除／沒有變動）；`api-integration` **49 / 49**（新增 7 項 products/delete）；
`label-edit-smoke` **99 / 99**（新增 17 項比對與視窗）；`cloud-smoke`、`ui-smoke`、`filetype-smoke` 全數通過。
`sw-v6.js` → `v15`。

---

## 19. 修正「刪了 PDF，同步後又出現」（2026-11-25）

### 真正的成因

`deleteLabels()` 刪雲端失敗時**只做了 `console.warn`**（`toast` 說「下次連線補做」，但根本沒有補做機制）：

```js
} catch (err) {
  cloudFailed += chunk.length;
  console.warn('[labels] 雲端刪除失敗，僅刪除本機', err);   // ← 只警告
}
```

當時（11/24 21:14 UTC）D1 免費額度用完，**所有刪除寫入都回 500**：

1. 本機記錄刪掉了 → 畫面上 PDF 消失
2. 雲端那 127 筆還在
3. 使用者按「同步」→ `mergeRemoteLabels()` 把雲端那 127 筆原封不動合併回來
4. **PDF 全部復活**

（44 筆「有 .wdfx 版本」的 PDF 在額度用完前就刪成功了，所以正式站現在是 127 pdf / 187 wdfx。）

### 修正：刪除墓碑（tombstone）+ 自動重試

- 刪除時**先**在本機記下墓碑（`meta.labelTombstones`，上限 3000 筆，IndexedDB 保存）
- 雲端刪除**成功才清墓碑**；失敗就留著
- `mergeRemoteLabels()` 看到墓碑 → **直接跳過**（不會復活）
- `flushTombstones()` 在 **每次連線／每次同步**自動補刪，成功才清墓碑
- 狀態訊息明說：「`本機已刪除 N 筆；其中 M 筆雲端未確認，已排入重試（不會復活）`」
- 開頁時若本機還留著墓碑對應的舊記錄，會一併清掉

### 測試

`tools/cloud-smoke.mjs` 新增「情境 5」**9 項**，全部通過：

```
✅ 本機立刻看不到這個標籤
✅ 有記下「刪除待確認」的墓碑
✅ 同步後標籤沒有被拉回來（關鍵：以前會復活）
✅ 雲端其實還沒刪掉（模擬失敗中）
✅ 雲端恢復後會自動補刪
✅ 雲端真的刪掉了
✅ 墓碑清掉（不會無限重試）
```

`label-edit-smoke` 99/99、`api-integration` 49/49、`excel-diff-smoke` 24/24、
`ui-smoke`、`filetype-smoke` 全數通過。`sw-v6.js` → `v16`。

---

## 20. 「改名／配對沒有上傳到雲端」＋ D1 額度又被燒光（2026-11-25）

### 症狀 1：改了名字，雲端沒更新

`renameLabel()` 失敗時只說「稍後按『同步』會補送」，但**「同步」根本沒有送名稱**：

```js
// 舊 syncMatchMetadata() 只送這幾欄
{ id, productId, matchedProductName, matchSource, matchScore, matchConfidence, matchGap, matchWhy }
//                                                                    ↑ 沒有 nameFromFile
```

而且它每次都把 300 多個標籤**全部重送**（就算只改了一個）。

修正：
- 新增 **待上傳佇列**（`meta.pendingLabelSync`，IndexedDB 保存）：改名／配對／延後／批次重配／解除配對
  都先記 id，雲端確認成功才清掉；失敗就一直留著
- `syncMatchMetadata()` 改成**只送待上傳的那幾筆**，payload 加入 `nameFromFile`
- `POST /api/labels/sync` 支援 `name_from_file = COALESCE(?, name_from_file)`（沒帶就不動）
- 每次連線、每次按「同步」自動補送；狀態訊息顯示「還有 N 筆標籤改動尚未上傳」
- **新版第一次連線做一次完整對帳**（`cloudLabelsReconciled` 標記），把舊版沒送出去的改名補上
- 手動按「同步目前資料到雲端」＝完整對帳（所有標籤）

### 症狀 2：D1 免費額度 7 小時又用完（500）

根因：**配對／改名／刪除都會遞增 `products_revision`**，而前端看到商品版本變了就會重讀
**22,481 列商品**。使用者昨天到今天不停在配對改名，每次改動之後任何裝置開頁都要重讀一次
→ 5,000,000 列 ÷ 22,481 ≈ 222 次 bootstrap 就燒完。

修正：
- `labels/sync`、`PATCH /api/labels/:id`、`DELETE /api/labels/:id`、`labels/bulk-delete`
  **不再遞增 `products_revision`**（只遞增 `labels_revision`）
- 商品的標籤連結改成**由 labels 表推導**：新增 `relinkProductsFromLabels()`，開頁／同步後
  用 `label.productId` 重建 `product.labelId`（本機 IndexedDB 一併更新）
- 「同步」判斷商品是否有變動時**不再比對 `labelId`**

效果：配對／改名再頻繁，商品版本都不會動 → 不會再重讀 22,481 列。

### 測試

`cloud-smoke` 新增情境 6、7、8（**13 項**）全部通過：

```
✅ 本機名稱已改 / 記下「待上傳」
✅ 同步會把待上傳的送出去（含改好的名稱）
✅ 送出成功後清空待上傳
✅ 沒有改動時不會送任何標籤
✅ 只有 1 筆改動時只送 1 筆（不是全部）
✅ 配對／改名不會改動商品版本號 → 不會重新 bootstrap 22,481 列
```

`api-integration` 新增 9d（5 項）→ **54 / 54**：改名可批次補送、沒帶名稱不會清空、`labels_revision` 遞增
但 `products_revision` 不變。`label-edit-smoke` 99/99、`excel-diff-smoke` 24/24、`ui-smoke`、
`filetype-smoke`、`stress-test` 全部通過。`sw-v6.js` → `v17`。

---

## 21. 配對引擎改良（忽略重量／容量）＋ 備份／診斷（2026-11-25）

### 為什麼 314 個標籤只有 46 個配對成功

標籤檔名**沒有寫重量**，商品名稱**有寫**：

```
標籤：達利園瑞士卷草莓味_標籤_7x4cm
商品：達利園瑞士卷草莓味 240g
```

舊引擎是逐字比對（`compact(a).includes(compact(b))`），差一個 `240g` 就完全配不上。

### 新引擎（`js/core/text.js` + `js/core/matcher.js`）

1. **`compactWithoutSize()`**：把重量／容量（`240g`、`600ml`、`105克`、`300+20g`、`88g(11gx8)`）
   與標籤尺寸（`_標籤_7x4cm`、`(1)`、`x8`）去掉再做比對
2. **`sizesOf()` / `sizeConflict()`**：取出兩邊的規格；**兩邊都寫了但不同 → 判定衝突**
3. 計分：忽略重量後完全相同 `+430`、互相包含 `+240`、關鍵詞覆蓋與 dice 取「原始 / 忽略重量」較高者
4. **安全規則**：
   - 重量衝突 → 分數 ×0.55，信心上限 `review`（不可自動配）
   - 兩個候選分數差 < 40（例如同名 600ml / 900ml）→ `review`，**不亂挑**
   - 檔名含條碼 → 仍然最高優先
5. 索引也加了「忽略重量」的 bigram 倒排，避免候選被漏掉

實測（`tools/match-engine-smoke.mjs` **23 / 23**）：

```
✅ 達利園瑞士卷草莓味_標籤_7x4cm → 達利園瑞士卷草莓味 240g（high, 740 分）
✅ 佳得樂檸檬味運動飲料_標籤_7x4cm → 600ml，但庫內同時有 900ml → 只標「待確認」
✅ 佳得樂檸檬味運動飲料330ml_標籤 → 不會被當成 high
✅ 完全無關的標籤不會亂配
✅ 效能：22,481 商品，每次配對 0.49ms
```

### 備份／診斷（配對管理 → 🧰 備份／診斷）

| 按鈕 | 內容 |
|---|---|
| 📊 匯出 Excel | 22,481 筆商品 + 標籤名稱 + 配對方式 + 信心（另加一張「未配對標籤」） |
| 🗄 匯出 JSON 完整備份 | 商品與標籤的全部 metadata（含 hash、ext、上傳時間） |
| 📝 匯出未配對清單（CSV） | 未配對標籤 + 最接近的商品 + 分數 + 原因（UTF-8 BOM，Excel 不亂碼） |
| 🔍 配對診斷報告（CSV） | 每筆未配對：最接近商品／分數／信心／與第二名差距／原因／**可行動判斷** |
| 🎯 用新引擎重新配對全部 | 一次重跑所有標籤（人工配對保留），結束報告「已配對 N 筆（待確認 M 筆）」 |

診斷的「判斷」欄會給：`可自動配對（按「重新配對」）` / `請人工確認` / `分數太低，建議手動配對` /
`商品庫可能沒有這支商品`——直接告訴使用者下一步做什麼。

全部離線計算，**不增加任何 D1 讀取**。

測試：`label-edit-smoke` 新增 §13（18 項）→ **117 / 117**；`match-engine-smoke` 新增 23 項；
其餘 `api 54/54`、`cloud` 全部、`excel-diff 24/24`、`ui`、`filetype 28/28` 全部通過。`sw-v6.js` → `v19`。

---

## 22. 掃碼台：掃一下條碼 → 直接出標籤（2026-11-25）

### 為什麼要這個

配對完成後，日常只剩「拿商品 → 印它的標籤」。原本要「搜尋 → 從一堆結果挑 → 開預覽 → 分享」四步，
而且搜尋範圍是整個商品庫（22,481 支）與整個檔案庫。

**掃碼台把範圍縮到「有標籤的商品」**（使用者的 314 支），掃一下就只有一個答案。

### 分頁順序

```
📷 掃碼台（預設）  ·  🔍 搜尋  ·  配對管理  ·  上傳
```

### 掃碼台的行為

| 輸入 | 結果 |
|---|---|
| 完整條碼（掃描槍／相機／手打） | 直接顯示該商品的標籤 + `👁 預覽` `🖨 WePrint` `⬇ 下載` |
| 尾 6 碼且唯一 | 同上，並標示「用尾 6 碼找到」 |
| 尾 6 碼對到多支 | 列出候選讓使用者點（不猜） |
| 商品存在但沒有標籤 | 紅色卡片「⚠️ 這支商品還沒有標籤」+ `⬆️ 上傳標籤` / `🔗 去配對管理` |
| 商品庫沒有這個條碼 | 「❓ 商品庫沒有這個條碼」（可能是新商品或打錯） |
| 輸入文字 | 只搜「有標籤的商品」；多個結果才列出來 |

- 掃描槍：數字會自動打進輸入框並觸發 Enter → 立即查詢；查完輸入框自動選取，下一支直接覆蓋
- 相機：`📷 開啟相機掃描`（Html5Qrcode，與搜尋頁共用同一套 `startScanner()`）
- **最近掃過**：最多 12 筆，存在本機（`meta.scanDeskRecent`），點一下立刻回到那支商品
- 標題下方顯示「可掃描 N 支有標籤的商品（商品庫共 22,481 支）· 還有 M 個標籤未配對」

### 測試

`label-edit-smoke` 新增 §14（23 項）→ **140 / 140**：

```
✅ 掃碼台是預設分頁、摘要只算有標籤的商品
✅ 完整條碼 / 尾 6 碼都能找到並顯示標籤與格式
✅ 沒有標籤 → 紅色警告 + 上傳／配對入口
✅ 不存在的條碼 → 明確說明
✅ 名稱搜尋只在「有標籤的」範圍內
✅ 按「上傳標籤」「去配對管理」會切換分頁
✅ 最近掃過不重複、最多 12 筆、可點回
✅ 分頁順序：掃碼台 → 搜尋 → 配對管理 → 上傳
```

其餘：`ui-smoke` 全部通過、`match-engine 23/23`、`excel-diff 24/24`、`cloud` 全部、`api 54/54`、
`filetype 28/28`。`sw-v6.js` → `v20`。

---

## 23. `.wdfx` 被當成 PDF 的問題（WePrint / 微打）

**症狀**：iPhone 分享選單有檔案但用途不清；按下網頁按鈕開不了；Android 下載到手的是 **PDF**。

**真正原因（三處，全部在伺服器端的「相信資料庫」與用戶端的預設值）**

1. `labelMime()` 預設回傳 `application/pdf`，未知副檔名一律變 PDF。
2. 上傳 `POST /api/labels` 沒收到 `mime` 就寫 `application/pdf`，所以 `.wdfx` 入庫就被標成 PDF。
3. `labels/:id/file` 直接信 `row.mime`，把 `.wdfx` 內容用 `application/pdf` 送出去 → Android 瀏覽器照 MIME 命名/用 PDF 檢視器開。

另外，同一個商品同時有 `PDF` 和 `WDFX` 兩份時，舊的 `labelsByProductId()` 取「先找到的那份」，常拿到 PDF。

**修正**

| 位置 | 改動 |
| --- | --- |
| `js/app.js` | `labelMime()` 改由副檔名決定（pdf→`application/pdf`、圖檔→`image/*`、其餘→`application/octet-stream`）；`asFile()` 同 |
| `js/app.js` | `labelPreference()`：同商品 **非 PDF 優先**（`.wdfx` 優先），`labelsByProductId()` 全部改用它 |
| `js/app.js` | `fileNameFor()`：分享／下載的檔名一律 `.wdfx`；`shareLabel(id, blob)` 可先取好 blob 再分享（iOS 要在點擊的同一拍內呼叫 share） |
| `js/app.js` | `shareLabel()` 先以正確類型分享；若系統不接受才改用 `application/pdf` 讓 App 出現，**檔名仍是 `.wdfx`** |
| `js/app.js` | 下載提示分平台：Android「點該檔案 →「開啟方式」→ 選微打 / WePrint」；iPhone「檔案 App → 長按 → 分享 → 微打」 |
| `js/app.js` | 掃碼台 `prefetchScanFile()`：查到標籤就先把 blob 抓好，卡片顯示「✓ 檔案已準備好，按「WePrint」直接分享」；只有 PDF 版本時警告「⚠️ 這是 PDF 版本」 |
| `functions/api/[[path]].js` | 檔案端點改用副檔名決定 `Content-Type` 與 `Content-Disposition`（非 PDF 用 `attachment` + `.wdfx` 檔名） |
| `functions/api/[[path]].js`／`js/store/api.js` | 上傳時 `mime` 由副檔名計算，不再預設 PDF |
| `migrations/0006_fix_label_mime.sql` | 一次性修正既有 `labels.mime`（依檔名） |

**測試**：`api-integration 62/62`（新增 §5b 7 項，含「舊資料 mime 錯誤也要正確送出」），
`label-edit 152/152`（新增 §15 12 項：類型、檔名、.wdfx 優先、掃碼台預抓、分享、下載提示），
`filetype 30/30`、`ui-smoke` 全部、`match-engine 23/23`、`excel-diff 24/24`、`cloud` 全部。

**平台限制（要跟操作員說清楚）**：手機瀏覽器**不能**直接叫起另一個 App。iPhone 唯一的路是
「分享選單 → 微打」；Android 是「分享 → 微打」或「開啟方式 → 微打」。檔案本身必須是 `.wdfx`，
所以本頁不再提供 PDF 給 WePrint，只有該商品真的沒有 `.wdfx` 時才會提示。

**舊資料自動修正（不用手動跑 SQL）**：`migrations/0006` 的內容已內建到 `ensureSchema()`，
部署後第一次請求就會把「檔名不是 .pdf 但 mime 被存成 application/pdf」的列改成
`application/octet-stream`（只改 mime 欄位，不動檔案、不動配對），並在 `meta` 寫 `mime_fix_0006 = 1`
確保只跑一次。若當時 D1 額度用完會自動跳過，額度恢復後第一次請求再補做。
（`api-integration` 新增 §5c 6 項驗證這個自動修正。）

`sw-v6.js` → `v21`。

---

## 24. D1 免費額度救回：商品表／標籤表搬到 R2 快取

**為什麼會爆**：免費額度是「每日 500 萬列**讀取**」。每次開頁若真的掃商品表，就是 22,481 列
（500 萬 ÷ 22,481 ≈ 222 次/天）。不是容量問題（資料只有幾 MB），是讀取放大。

**做法（`functions/api/[[path]].js`）**

- 新增 `loadProducts()` / `loadLabels()`：查詢結果以 `cache/products.json`、`cache/labels.json`
  存在 R2，物件內含產生時的 revision；讀取前先用 `meta`（2 列）比對 revision，
  相符就直接回 R2，**完全不碰 D1**。
- revision 不符 → 重掃一次 D1 並覆寫快取（只有匯入／改資料那一次要付全額）。
- 快取遺失／R2 異常 → 自動退回直接查 D1，功能不受影響。
- 「清除雲端資料」只處理 `labels/` 前綴，不會誤刪 `cache/`，也不會因為快取而漏刪檔案。

**實測**（`api-integration` §7e，用 Proxy 包 D1 直接數查詢次數）：
暖機後開頁 **0 次商品表查詢、0 次標籤表查詢**；revision 不符會自動重讀；快取刪掉會自動重建。

**測試**：`api-integration` **78/78**、label-edit **152/152**、filetype **30/30**、
ui-smoke 全部、match-engine 23/23、excel-diff 24/24、cloud 全部。

**評估文件**：`/home/user/deliverable/d1-vs-turso-assessment.md`（Turso／Supabase／Neon 免費額度比較、
遷移工時 4～5 小時、風險清單、建議先觀察一週）。

`/api/health` 的 `build` 改成 `r2-cache-1`，用來確認正式站已換版。


---

## 25. 驗證：電腦上改標籤名 → 其他裝置看得到

`api-integration` 新增 §7f（5 項）：

- PATCH 改名成功，且 **`labels_revision` 會遞增**（其他裝置就是靠這個知道要更新）；
- 模擬手機開頁走 `/api/labels` → **拿到的是新名字**（R2 快取不會回舊資料）；
- 改名不會動到商品名稱／條碼（只改標籤）；
- 雲端寫入失敗時，用 `labels/sync` 帶 `nameFromFile` 補送有效（離線改名不會消失）。

`api-integration` **83/83**。

**正式站狀態（2026-11-27 00:26 UTC）**：`ok:true`、`mimeFix:"done"`、`build:"r2-cache-1"`；
`/api/labels` 回 314 筆（**187 octet-stream / 127 application/pdf**），舊資料的 mime 已自動修正完成。

---

## 26. 「雲端 API 500」這種看不懂的訊息全面改掉

截圖上那行「還有 127 個已刪除的標籤卡在雲端：雲端 API 500（下次同步會再試）」是舊行為：
把伺服器原始錯誤直接印給操作員，看不出要等還是要修。

`humanizeCloudError()` 重寫，並套用到所有「雲端寫入／刪除／同步」的錯誤顯示：

| 原始錯誤 | 現在顯示 |
| --- | --- |
| `exceeded D1's free tier daily row read limit` | 雲端資料庫今日額度已用完（香港時間每天早上 8:00 自動重置；這不是你的操作錯誤…） |
| `daily write limit exceeded` | 雲端今日「寫入」次數已用完（例如今天匯入了太多次 Excel）… |
| 只有 `500`（伺服器沒回原因） | 雲端暫時出錯（常見原因是今日額度用完或 Cloudflare 忙碌）。稍後再按一次「同步」；若持續出現，開 `/api/health` 看實際原因 |
| `R2 binding LABELS is not configured` | 雲端檔案儲存還沒設定好（R2 未綁定），請通知管理員 |
| `Failed to fetch` | 連不上網路（或 Cloudflare 暫時不可用），稍後會自動補送 |

`label-edit` 新增 §16（8 項）驗證訊息品質：**160/160**。`sw-v6.js` → `v22`。

---

## 27. 「電腦刪光標籤，手機還看得到」的真正原因

**症狀**：在電腦按了刪除（雲端 `/api/labels` 確認回 `[]`、`labelsRevision` 已遞增），
但 iPhone / Android 開網頁仍然看到全部標籤。

**根因**：`mergeRemoteLabels()` 是「**只新增／更新**」的合併：
`const merged = { ...state.labels }` 然後把雲端回來的塞進去。
雲端回空陣列時，迴圈一次都不跑 → 本機的標籤原封不動。
也就是說 **雲端刪除從來沒有「往下」傳過**（只有「往上的刪除」有墓碑機制）。

**修正（`js/app.js`）**

- `mergeRemoteLabels(remoteLabels, { prune })` 回傳 `{ skipped, removed }`。
- `prune` 時，雲端清單裡沒有的標籤會被移除，但**刻意保守**，符合以下任一條就保留：
  1. 只存在本機、還沒上傳（`uploaded` / `remote` 都不是 true）→ 那是使用者還沒送出的東西；
  2. 有待上傳的改名／配對（`pendingLabelSync`）→ 不能吃掉使用者的修改；
  3. 沒有開 `prune`（一般合併）→ 一律不動。
- 只有在「雲端回的 `labelsRevision` 與 `meta` 一致」時才允許 prune，避免拿舊清單誤刪。
- 新增 `applyRemoteDeletions()`：一併清掉 IndexedDB 記錄、本機 Blob、商品連結（`relinkProductsFromLabels`），
  所以重新整理不會「復活」。
- 介面會提示「雲端已刪除 N 個標籤，已同步移除本機的備份」。

**測試**：`label-edit` 新增 §17（8 項）→ **168/168**。其餘：api 83/83、filetype 30/30、ui 全部、
match-engine 23/23、excel-diff 24/24、cloud 全部。`sw-v6.js` → `v23`。

**給使用者**：手機需要重新整理一次（或重開分頁）才會套用；之後就正常了。

---

## 28. 待確認 → 一鍵「採用建議」＋批次確認＋規格不同篩選（順手修掉一個真 bug）

### 新功能

| 位置 | 功能 |
| --- | --- |
| 每一筆待確認的標籤 | 新增 **「✅ 採用建議」**：一按就把系統的建議鎖成人工配對（`matchSource=manual`、`confidence=high`、`why=人工確認（採用系統建議）`），並同步雲端 |
| 篩選列 | 「待確認」旁顯示**可採用建議的筆數**；新增 **「⚠️ 規格不同」**（重量／容量與建議商品不同，最不該盲點確認），帶數量 |
| 勾選區 | 新增 **「✅ 確認所選（採用建議）」**：勾幾筆按一次全部鎖定；**只處理有建議的**，未配對的不會被亂配，並回報「已確認 N 筆；M 筆沒有建議所以略過」 |

鎖成人工之後，`批次重新配對` 會依既有規則**跳過**它（`matchSource === 'manual'`），並提示「跳過人工鎖定 N 項」。

### 順手修掉的真 bug（重要）

`bulkRematchBtn` 的處理函式裡，`updates` 宣告在 `for` 迴圈內，迴圈結束後第 3062 行還在使用它 →
**ReferenceError**。結果是：批次重新配對「畫面看起來有配好」，但
`markLabelDirty()` / `syncMatchMetadata()` / 狀態訊息**全部沒執行**，
所以雲端不會更新、也沒有任何提示。已改為迴圈外累積 `allUpdates`。
（測試 §18 用「按下去就丟錯」抓到這個問題。）

### 測試

`label-edit` 新增 §18（18 項，含「未配對不能被亂配」「確認後批次重新配對不可覆蓋」「跳過時要告知」）
→ **186/186**；ui 全部、api 83/83、filetype 30/30、match-engine 23/23、excel-diff 24/24、cloud 全部。
`sw-v6.js` → `v24`。

---

## 29. 找到額度一直爆的真正原因：R2 快取「從來沒寫成功」

`/api/health` 新增診斷（`cache.products` / `cache.labels`：在不在、revision 是否相符），
正式站回報：

```json
{"ok":false,"build":"r2-cache-2", ... , "cache":{"products":{"exists":false},"labels":{"exists":false}}}
```

**也就是：上一次（§24）做的 R2 大表快取，在正式環境一個字都沒寫進去。**

原因：`writeTableCache()` 用 `context.waitUntil()` 把 `R2.put()` 丟到背景。
在 Pages Functions 裡那個 promise 在回應結束後沒有真的完成 → 快取永遠不存在 →
**每次開頁（任何裝置）仍然掃 22,481 列**，`5,000,000 ÷ 22,481 ≈ 222` 次就爆。
這完全解釋了為什麼「明明做了快取，額度還是當天就見底」。

**修正**：`writeTableCache()` 改成 `await`，並在回應前確認寫入完成（只有「快取沒有、真的掃了一次 D1」那條路徑才付這個延遲）。
新增迴歸測試（`api-integration` §7e）：
「回應結束時，商品快取已經真的寫進 R2（不是 waitUntil 之後才寫）」→ **88/88**。

**驗證方式**：額度重置（UTC 00:00 / 香港 08:00）後第一次開網頁會建立快取；
之後 `https://product-label-app.pages.dev/api/health` 應該出現
`"cache":{"products":{"exists":true,"revision":"…","match":true}}`。

監測：`/home/user/work/watch-prod.mjs`（每 10 分鐘寫入 `prod-watch.log`）。

---

## 30. 方案 4：Cloudflare 當主服務 + 每天自動備份到 NAS

新增 `server/backup-from-cloud.mjs`（每天跑一次）：

1. 抓 `/api/bootstrap`（商品 + 標籤 + 配對）→ 寫進 `data/labels.sqlite`
2. **只下載本機沒有的標籤檔案本體**（`r2.head` 判斷）→ 第二次之後幾乎不耗流量
3. 每日 SQLite 快照 `data/snapshots/labels-YYYY-MM-DD.sqlite`（`db.backup()`，可還原到任何一天，預設保留 30 份）
4. `manifest-YYYY-MM-DD.json`（筆數 / 檔案數 / 版本號）
5. **雲端讀不到時不動任何舊備份**，翻成人話記錄原因，回結束碼 2（排程不會誤報成功，也不會刪東西）

`server/backup-smoke.mjs`（13 項，全過）：
連不上雲端 → code 2 且保留舊備份；第一次備份下載 2 個檔案本體；第二次 0 個（不重複下載）；
SQLite 筆數正確；manifest 正確；**用快照啟動自架版後商品／標籤／`.wdfx` 類型／檔案全部一致**。

`server/smoke.mjs` 18/18 仍綠。部署說明寫進 `server/README.md` 第五節（含 fnOS crontab 與還原步驟）。

---

## 31. 額度重置後的實測：每次開頁只讀 2 列（已驗證）

`/api/meta`、`/api/labels`、`/api/bootstrap` 現在都會回報實際的 D1 讀取列數
（`x-d1-rows-read`、`x-cache-hit`），額度問題可以直接量測，不用猜。

正式站實測（2026-11-30 00:26 UTC / 香港 08:26，額度重置後）：

| 端點 | 回應標頭 | 說明 |
| --- | --- | --- |
| `/api/meta` | `x-d1-rows-read: 2` | 版本檢查（每次開頁必經） |
| `/api/labels` | `x-cache-hit: labels` · `x-d1-rows-read: 1` | 標籤清單走 R2 快取 |
| `/api/bootstrap` | `x-cache-hit: products,labels` · `x-d1-rows-read: 2` | 22,574 商品 + 390 標籤，**只讀 2 列**（1.68s → 0.73s） |

`/api/health` 也確認快取正常：`products: exists=true, revision=548, rows=22574, match=true`。

**換算**：5,000,000 ÷ 2 = **250 萬次開頁/天**（修好前是 221 次）。

**測試**：`api-integration` **93/93**（新增：暖機後只讀 2 列、快取失效時如實回報 1,203 列、重建後回到 2 列）。
其餘：label-edit 186/186、ui 全部、filetype 30/30、cloud 全部、excel-diff 24/24、match-engine 23/23。

**剩下要注意的只有「寫入」**：一天 10 萬列，匯入一份 22,574 筆的 Excel 約 22,574 列寫入 →
**一天別匯入超過 3 次**（平常重複匯入同一份檔案，diff 匯入不會重寫沒變的資料）。

---

## 32. A＋B：標籤檔案「取代」與「同名上傳詢問」

### 為什麼會變重複（原本的規則）

標籤 id = `內容指紋 ＋ 檔名指紋`。所以「改了名再上傳」＝**新 id ＝多一筆**；
系統只會「新增」或「完全相同就跳過」，沒有「覆蓋」的概念。這不是刪不掉，是它被當成另一張標籤。

### A：編輯視窗新增「📤 上傳新檔案取代這個標籤」

- **id、顯示名稱（你改過的）、配對關係全部保留**，只換檔案本體 / 原始檔名 / 指紋 / 大小 / 類型
- 舊的 R2 物件由伺服器刪掉（新程式：key 不同就刪舊的，避免孤兒檔）
- 本機舊 Blob 在沒有其他標籤共用時才刪除
- 檔案與檔名完全沒變 → 直接提示「不需要取代」，不會白做一次
- 雲端失敗會排入待上傳並在提示裡說明

### B：上傳時「同名但內容不同」→ 詢問取代或並存

- 比對**原始檔名**（不是顯示名稱，因為顯示名稱可能被你改過）
- 完全相同（同內容＋同檔名）→ 不問，走既有去重（狀態「重複」）
- 選「確定」＝取代：舊標籤（含雲端）刪除，**舊的配對先暫存**，新檔處理完自動接回
- 選「取消」＝並存：完全不動舊標籤

### 測試

- `label-edit` §19（A）11 項：id 不變、檔名/指紋/大小/類型都換新、名稱與配對保留、舊 Blob 清掉、內容相同時不重做
- `label-edit` §20（B）7 項：偵測同名衝突、相同檔案不算衝突、取代會移除舊標籤、配對自動接回、暫存清空不重複套
- `api-integration` §5d 10 項：同 id 換檔（pdf → wdfx）→ 新物件存在、**舊物件已刪**、資料列換新、改過的名稱保留、人工配對保留、下載拿到新檔

結果：label-edit **204/204**、api **102/102**、ui 全部、filetype 30/30、cloud 全部、excel-diff 24/24、match-engine 23/23。
`sw-v6.js` → `v25`；API `build` → `replace-1`。

---

## 33. C 案：🆕 同名只留最新（一鍵清同名舊版本）

**位置**：配對管理 → 🔁 重複 → 橫幅下方第三顆按鈕「🆕 同名只留最新」

與「每組只留一筆」的差別：

| | 分組依據 | 保留規則 |
| --- | --- | --- |
| 每組只留一筆 | 顯示名稱（`nameFromFile`）＋ 內容 | 人工配對 → 已配對 → 最新上傳 |
| **同名只留最新（新）** | **原始檔名**（`filename`，忽略副檔名） | **最新上傳的那一筆** |

做法：先比對原始檔名（使用者改過顯示名稱也會被歸在同一組），每組留下 `uploadedAt` 最新的一筆；
若最新的那筆還沒配對，而舊的那筆有配對 → **先把配對欄位搬過來**，再刪掉舊的（含雲端檔案）。
最新的那筆本身已配對時不搬，避免蓋掉新配對。

### 測試（label-edit §21，10 項）

```
✅ 同名多版本會被分成一組
✅ 每組只留最新上傳的那一筆
✅ 最新的沒配對時，會找到可以搬配對的舊標籤
✅ 不同檔名不會被併在一起（沐浴乳）
✅ 最新的那筆已配對時就不搬（避免蓋掉新配對）
✅ 按下按鈕後每組只剩一筆 / 留下的是最新的一筆
✅ 舊那筆的配對已搬到最新那筆 — 42 / 洗髮精 400ml
✅ 沒有動到不同檔名的標籤 / 有刪掉東西
```

結果：label-edit **214/214**、api 102/102、ui 全部、filetype 30/30、cloud 全部、excel-diff 24/24、match-engine 23/23。

---

## 34. 手機版面：按鈕縮小、貨品名稱完整顯示

### 使用者要求
「所有按鈕可以儘量縮小，但貨品名稱要全部顯示」，經確認：適度縮小（30px 高、批次 3 欄）、已配對商品名獨立一整行、預覽標題最多 2 行。

### 先查清楚的三件事
1. 卡片的名稱 `.fname` 本來就沒有省略號，會折行 —— **不是**它被截斷。
2. 真正被切掉的是 **預覽視窗標題** `.preview-head h3`（`nowrap` + `ellipsis`）。
3. 「已配對：商品名」被塞在 `.meta` 的 inline-block 小標籤裡，長名字會擠成一坨。

### 改動
| 項目 | 之前 | 之後 |
| --- | --- | --- |
| `.btn-sm` | 8×12 padding、.82rem、無最小高 | 6×8、.76rem、**min-height 30px** |
| 批次面板 `.bulk-actions` | 2 欄、按鈕 40px | **3 欄**、30px、gap 6 |
| 備份列 `.format-row` | 45%（兩排） | **30%（一排）**、字 .74rem |
| 篩選列 `.filter-row` | 橫向捲動（後面幾個看不到） | **自動換行，7 個全部看得到** |
| 卡片按鈕 `.label-actions` | min-width 110 → 2 顆一排 | **min-width 84**（≤390px 76）→ **3 顆一排** |
| 主色按鈕 | `width:100%` → 整排獨佔、卡片被撐高 | 多按鈕列改 `width:auto` |
| 已配對商品名 | `.meta` 小標籤 | **獨立一整行**（綠底左線、可完整換行） |
| 預覽標題 | 1 行省略號 | **最多 2 行**，不再切字 |

字串也縮短（tooltip 保留原意）：「✅ 確認所選（採用建議）」→「✅ 確認所選」、「↻ 批次重新配對」→「↻ 重新配對」、「🧹 每組只保留 .WDFX」→「🧹 只留 .WDFX」、「🗑 刪除所有 PDF」→「🗑 刪除 PDF」、重複橫幅說明 4 行 → 2 行。

### 實測（headless Chromium，390×844，iPhone 尺寸，真實版面而非 jsdom）

| 量測 | 之前 | 之後 |
| --- | --- | --- |
| 批次面板高度 | ~300px | **137px** |
| 備份列高度 | 72px（兩排） | **44px（一排）** |
| 標籤卡（6 顆按鈕） | 322px | **248px** |
| 標籤卡（8 顆按鈕） | 381px | **273px** |
| 一屏可見卡片 | 2.6 張 | **3.4 張** |
| 已配對名稱溢出 | — | **0px（完整顯示）** |

截圖：`/home/user/work/shot-match.png`（上半部）、`/home/user/work/shot-card.png`（卡片）。

### 測試
label-edit **224/224**（§22 新增 10 項：名稱完整、無 `…`、獨立一行、CSS 尺寸、主色按鈕 width:auto、預覽 2 行），
api 102/102、ui 全部、filetype 30/30、cloud 全部、excel-diff 24/24、match-engine 23/23。

---

## 35. 額度用完了嗎？→ 是，而且是重開機後 1 小時內燒完；先把「額度用完就不能用」這件事修掉

### 現場證據（2026-11-19 01:18 UTC = 09:18 HKT，重開約 1 小時後）

```
GET /api/health →
  ok:false, build:replace-1
  error: "D1_ERROR: Your account has exceeded D1's free tier daily row read limit"
  d1:true, r2:true
  cache.products { exists:true, revision:"548", rows:"22574" }
  cache.labels   { exists:true, revision:"1221", rows:"390" }
GET /api/meta → 200, degraded:true, x-d1-rows-read: 2
```

重點：**兩張 R2 快取都還在、而且版本沒變（548 / 1221）**。
所以不是「每次開頁掃 22,574 列」，也不是快取失效；是別的請求／帳號層級的讀取把 500 萬列燒掉。
（免費額度是「帳號層級」，同帳號其他 Worker／D1 的讀取也會一起算。）

### 真正該修的：額度用完 ＝ 整個 App 不能用

截圖那個錯誤是點「預覽」時 `/api/labels/<id>/file` 要查 D1 拿 `r2_key`，D1 一掛就整個檔案拿不到，
但**檔案本體在 R2 好好的**、key 就是 `labels/<id>.<ext>`。

### 改動（`resilient-1`）

| 端點 | 之前 | 之後 |
| --- | --- | --- |
| `/api/labels/<id>/file` | 先查 D1，查不到就 500 | D1 讀不到 → **用 R2 `list({prefix:'labels/<id>.'})` 直接找檔案**，預覽／下載照常 |
| `/api/labels` | D1 一掛就 500 | 版本讀不到 → **回最後一份 R2 快取**，標 `degraded` / `x-table-cache: stale-fallback` |
| `/api/bootstrap` | `readMeta` 一掛就 500 | 同上，**降級模式回快取**、`x-d1-rows-read: 0`、不寫邊緣快取 |
| 前端 `loadCloudData` | `meta.degraded` → 直接放棄、退回純本機 | **繼續走救援路徑**，顯示「雲端今日額度用完，顯示最後同步的資料（唯讀）」 |
| 前端合併 | 可能拿過期清單去刪本機標籤 | 降級時 **`prune` 一律關閉**（`state.cloudStale`），不會誤刪本機新標籤 |

### 測試（api-integration §5e，10 項）

用假的 `env.DB`（`prepare()` 直接丟出正式環境那句 D1 額度錯誤）驗證：

```
✅ 額度用完：bootstrap 仍回 200
✅ 額度用完：商品與標籤都從快取回來 — 1200 / 174
✅ 額度用完：完全不讀 D1（0 列）
✅ 額度用完：標籤清單仍可取得 — stale-fallback
✅ 額度用完：標籤檔案（預覽／下載）仍然拿得到 — 200 / 373,788 bytes
```

結果：api **112/112**、label-edit 224/224、ui 全部、cloud 全部、filetype 30/30、excel-diff 24/24、match-engine 23/23。

---

## 36. 用量統計（免費、不碰 D1）：下次額度被燒掉時直接看得出兇手

### 為什麼要這個
11/19 早上 D1 免費額度在重開後約 1 小時就燒完（500 萬列），但 Cloudflare 的用量細項只有帳號層級、
看不到「哪個端點」。使用者回答「沒特別做什麼」⇒ 需要伺服器端記錄才查得出來。

### 做法
- 每個 API 請求寫一個小物件到 R2：`stats/<YYYY-MM-DDTHH>/<ISO>-<rand>.json`
  - append-only（不做 read-modify-write）⇒ 不會有併發覆蓋、掉一筆也只掉一筆
  - 內容：`path`（id 會變成 `:id`）、method、status、`rowsRead`、`rowsWritten`、是否降級、country、UA、耗時
  - **完全不碰 D1**，所以額度用完時照樣記、照樣查
- `rowsRead` / `rowsWritten` 直接讀回應標頭 `x-d1-rows-read` / 新增的 `x-d1-rows-written`
  - 商品 bulk 匯入、商品刪除、標籤刪除等寫入端點現在都會回報自己寫了幾列（Excel 匯入一次 22,574 列就看得出來）
- 新端點 `GET /api/usage?hours=24` → 回 `totals`、`byPath`（吃最多列數的端點）、`byHour`、`topSources`（UA）
  - 順手清理 7 天前的統計（每次最多刪 300 個物件）
- UI：🧰 備份／診斷 → **「📈 雲端用量（誰在燒額度）」**，直接列出近 24 小時每個端點讀寫幾列

### 成本
1 次 R2 Class A 寫入／請求。R2 免費額度 100 萬 Class A／月，這個 App 一天幾百～幾千請求，用不到 1%。

### 測試（api-integration §5f，7 項）
```
✅ 用量端點可用 / 有記錄到請求 / 看得到是哪個端點（/api/labels、/api/bootstrap…）
✅ 記錄得到「讀了幾列」 / 有依小時彙總 / 統計物件存在 R2
✅ 額度用完時仍查得到用量（不碰 D1）
```

結果：api **119/119**、label-edit 224/224、ui 全部、cloud 全部、filetype 30/30、excel-diff 24/24、match-engine 23/23。

### 36b. 改成「每小時一份彙總」＋背景寫入（`usage-4`）

第一版「一個請求一個 R2 物件」的實測代價：`/api/usage?hours=24` 要讀上千個物件 → 4 秒以上，手機端會以為當掉。
改成：

- 記憶體累加（每個 isolate 一份）→ 每 **8 次請求或隔 15 秒**才寫一次 R2
- 寫入 `stats/hours/<YYYY-MM-DDTHH>.json`（每小時一個物件，讀-改-寫）
- 查詢 `hours=24` 只讀 ≤24 個物件（`Promise.all`）→ 實測 < 1 秒
- 用 `context.waitUntil` 背景寫，**不拖慢 API 回應**（先前 cache 用 waitUntil 失敗是因為「以為寫了其實沒寫」，這裡事後用 `/api/usage` 驗證得到，實測 15 筆全到）
- 併發偶爾少算幾筆（診斷夠用），7 天前的自動清掉

另外：`/api/meta` 回 `degraded` 時前端以前直接退回純本機，現在會繼續走救援路徑；狀態列會顯示
「已連線雲端：22,574 個商品… ※ 今日雲端額度用完，這是『最後同步』的資料（唯讀）」。

### 正式環境實測（額度用完的狀態下，無頭 Chromium 開真站）

```
cloudStatus: 已連線雲端：22,574 個商品、390 個標籤 ※ 今日雲端額度用完…（唯讀）
stats: labels 390 / products 22574          ← 以前這裡會是 0，整頁不能用
/api/usage?hours=2 → 15 筆請求，依端點／小時／UA 彙總
pageerrors: []                              ← 沒有任何 JS 錯誤
```

### 測試
api **123/123**（§5e 10 項、§5e-2 3 項、§5f 8 項）、label-edit 224/224、ui／cloud 全部、filetype 30/30、excel-diff 24/24、match-engine 23/23。

### 36c. 每次請求都寫（背景、合併）＋狀態列文案（`usage-5`）

- 免費方案的 isolate 隨時被回收 ⇒ 累積 8 次才寫會「少算」，而少算就失去診斷價值。
  改成**每次請求都 flush**，但用 `WeakMap` 鎖合併：正在寫的時候其他請求只累加，等這輪寫完再一次寫。
- 狀態列（兩條路徑都補上）：`已連線雲端：22,574 個商品、390 個標籤　※ 今日雲端額度用完，這是「最後同步」的資料（唯讀）…`
