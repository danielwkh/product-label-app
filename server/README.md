# 自架版（fnOS / Docker）：把 Cloudflare 換成自家 NAS

同一份 API 程式（`functions/api/[[path]].js`）與同一份前端，
差別只在資料放哪裡：

| Cloudflare | 自架版 |
| --- | --- |
| D1（SQLite） | `data/labels.sqlite`（同一個 SQLite） |
| R2（標籤檔案） | `data/files/objects/`（本機資料夾） |
| Pages Functions | `server/index.mjs`（Node，直接呼叫同一支 handler） |

## 一、在 fnOS 上跑起來

1. fnOS 應用中心 → Docker → 新增 **Compose** 專案。
2. 把 `server/docker-compose.yml` 貼進去（或把整個 repo 放上 NAS 後執行
   `docker compose -f server/docker-compose.yml up -d --build`）。
3. 開 `http://<NAS-IP>:8080` → 應該看到掃碼台。

> ARM 機（Apple Silicon 上的 UTM、RK3xxx 等）也可以用：`better-sqlite3` 會自動抓 arm64 預編譯檔。

## 二、把資料搬過來

**方法 A（雲端可讀時，最完整）**

```bash
# 在 NAS 上（或先在 Mac 上跑，再複製 data/ 上去）
DATA_DIR=./server/data node server/import-from-cloud.mjs
```

會把商品、標籤、配對、版本號，以及**每個標籤檔案本體**都抓下來。

**方法 B（雲端讀不到時，例如額度用完）**

1. 在電腦上開網頁 → 「🧰 備份／診斷」→ 匯出完整備份（JSON）。
2. 把 JSON 放到 NAS：
   ```bash
   DATA_DIR=./server/data node server/import-from-backup.mjs 完整備份_xxx.json
   ```
3. 這一步只搬「資料」（商品 + 標籤 + 配對）；檔案本體請之後用方法 A 補，
   或在網頁上重新上傳 `.wdfx`。

搬完把手機的網頁改成 NAS 的網址即可（本機快取會自動對版本）。

## 三、手機在外面也要能用（重點）

手機瀏覽器的相機（掃碼台的「📷 開啟相機掃描」）**只允許在 HTTPS 下使用**，
所以直接開 `http://192.168.1.50:8080` 在店裡可以用，但**相機不能開**、外出也連不到。
三個可行做法（都是免費）：

| 做法 | 外出可用 | HTTPS | 說明 |
| --- | --- | --- | --- |
| **Cloudflare Tunnel**（推薦） | ✅ | ✅ 自動 | NAS 裝 `cloudflared`，一條指令把 8080 接到你的網域；不用開 port、不用固定 IP |
| Tailscale（+ `tailscale serve`） | ✅ | ✅ | 手機要常駐 Tailscale；完全不需要公開網域 |
| 只在家／店裡 WiFi | ❌ | 需自簽憑證 | 最省事但外出不能用、iPhone 相機還要手動信任憑證 |

Cloudflare Tunnel 範例（在 NAS 上）：

```bash
docker run -d --name cloudflared --restart unless-stopped --network host \
  cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <你的 tunnel token>
```

（在 Cloudflare Zero Trust → Networks → Tunnels 建一條，公開主機名稱指向 `http://localhost:8080`。）

> 注意：這樣「資料」在你手上（SQLite + 檔案在 NAS），Cloudflare 只負責轉發流量，
> **不會消耗 D1 / R2 的任何額度**。

## 四、備份（自架唯一的風險）

```bash
# 每天備份資料目錄（SQLite 建議用 .backup，避免寫到一半）
sqlite3 data/labels.sqlite ".backup 'backup/labels-$(date +%F).sqlite'"
tar czf backup/files-$(date +%F).tar.gz -C data files
```

再讓 fnOS 的排程（或 rsync）把 `backup/` 同步到另一顆硬碟／另一台機器。
**Mac 一睡、VM 一壞，資料就只有這份備份。**

## 五、每天自動備份（建議做法：Cloudflare 當主服務，資料每天落在 NAS）

不用搬家，也不用維運伺服器：**服務照舊跑在 Cloudflare，NAS 每天抓一份完整備份**。
哪天雲端停擺（額度用完、政策改變、意外），直接用備份啟動自架版即可。

```bash
# 手動跑一次看看
DATA_DIR=/vol1/label-app/data node server/backup-from-cloud.mjs
```

做的事：
1. 抓商品 + 標籤 + 配對 → 寫進 `data/labels.sqlite`
2. **只下載本機沒有的標籤檔案本體** → `data/files/objects/`（第二次之後幾乎不耗流量）
3. 留一份當日 SQLite 快照 → `data/snapshots/labels-YYYY-MM-DD.sqlite`（預設保留 30 天）
4. 寫 `manifest-YYYY-MM-DD.json`（筆數、檔案數、版本號）
5. 雲端讀不到時 **不會動上一份備份**，只記錄原因並回結束碼 2

### fnOS 排程（每天 03:00）

fnOS → 控制台 → 工作排程（或 SSH 用 `crontab -e`）：

```cron
0 3 * * * cd /vol1/label-app/repo && DATA_DIR=/vol1/label-app/data /usr/bin/node server/backup-from-cloud.mjs >> /vol1/label-app/backup.log 2>&1
```

用 Docker 跑的話：

```bash
docker exec label-app node server/backup-from-cloud.mjs
```

> 備份目錄請放在 fnOS 會被「快照／RAID／外接硬碟同步」涵蓋的位置。
> 別只放在同一顆碟上 —— 那不是備份，是複本。

### 從備份還原（雲端真的不能用時）

```bash
# 1) 把某一天的快照放回資料目錄
cp data/snapshots/labels-2026-11-30.sqlite data/labels.sqlite
# 2) 起自架版
DATA_DIR=/vol1/label-app/data node server/index.mjs     # 或 docker compose up -d
# 3) 手機把網址換成自架版（先確認 HTTPS：Tunnel 或 Tailscale，見第三節）
```

還原流程本身也有測試（`node server/backup-smoke.mjs` 第 4 段：拿快照起服務，商品／標籤／檔案／`.wdfx` 類型全部一致）。

## 六、測試

```bash
cd server && npm install
node smoke.mjs          # 18 項：health / 商品 / .wdfx 上傳下載 / 靜態檔 / 重開後資料還在
node backup-smoke.mjs   # 13 項：備份 / 不重複下載 / 雲端掛掉不破壞舊備份 / 從快照還原
```
