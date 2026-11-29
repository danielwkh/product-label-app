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

## 五、測試

```bash
cd server && npm install
node smoke.mjs     # 18 項：health / 商品 / .wdfx 上傳下載 / 靜態檔 / 重開後資料還在
```
