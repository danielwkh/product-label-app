# 自架版：fnOS / 任何支援 Docker 的 NAS 都能用
# 重點：這台容器同時提供「網頁」與「/api/*」，資料存在 /data volume
FROM node:22-bookworm-slim AS deps
WORKDIR /app/server
# better-sqlite3 有預編譯檔，但備好編譯工具比較保險（ARM 機器尤其）
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY server/package.json ./
RUN npm install --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data
# 前端的靜態檔與 API 程式（Cloudflare 與自架共用同一份程式碼）
COPY index.html manifest.json sw-v6.js ./
COPY js ./js
COPY vendor ./vendor
COPY functions ./functions
COPY schema.sql ./
COPY server ./server
COPY --from=deps /app/server/node_modules ./server/node_modules
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=10s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>r.json()).then(j=>process.exit(j.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.mjs"]
