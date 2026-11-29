/*
 * R2 相容層：用本機資料夾模擬 Cloudflare R2。
 *
 * 對應關係：
 *   R2 object  →  ${root}/objects/<encoded key>       （檔案本體）
 *                 ${root}/objects/<encoded key>.meta.json（contentType / customMetadata）
 *
 * 支援 API 檔案實際用到的介面：
 *   get(key, { range }) / put(key, value, opts) / head(key) / delete(key | keys[]) /
 *   list({ prefix, limit, cursor })
 */
import { mkdir, readFile, writeFile, unlink, stat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const encodeKey = key => Buffer.from(String(key), 'utf8').toString('base64url');
const decodeKey = name => Buffer.from(name, 'base64url').toString('utf8');

export function createR2(root) {
  const objectsDir = join(root, 'objects');
  let readyPromise = null;
  const ensureReady = () => {
    if (!readyPromise) readyPromise = mkdir(objectsDir, { recursive: true });
    return readyPromise;
  };

  const bodyPath = key => join(objectsDir, encodeKey(key));
  const metaPath = key => join(objectsDir, `${encodeKey(key)}.meta.json`);

  async function readMeta(key) {
    try {
      return JSON.parse(await readFile(metaPath(key), 'utf8'));
    } catch {
      return { httpMetadata: {}, customMetadata: {} };
    }
  }

  function toObject(key, buffer, meta, range) {
    return {
      key,
      size: buffer.length,
      range,
      httpMetadata: meta.httpMetadata || {},
      customMetadata: meta.customMetadata || {},
      httpEtag: `"${Buffer.from(`${key}:${buffer.length}`).toString('base64url').slice(0, 24)}"`,
      // 直接包成 Web ReadableStream：API 檔案用 new Response(object.body) 回傳
      body: new Response(buffer).body,
      async text() { return buffer.toString('utf8'); },
      async arrayBuffer() { return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length); },
      async blob() { return new Blob([buffer], { type: (meta.httpMetadata || {}).contentType || 'application/octet-stream' }); }
    };
  }

  const asBuffer = async value => {
    if (value == null) return Buffer.alloc(0);
    if (typeof value === 'string') return Buffer.from(value, 'utf8');
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value.arrayBuffer === 'function') return Buffer.from(await value.arrayBuffer());
    if (typeof value.stream === 'function') {
      const chunks = [];
      for await (const chunk of value.stream()) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    }
    return Buffer.from(String(value), 'utf8');
  };

  return {
    async get(key, options = {}) {
      await ensureReady();
      let buffer;
      try {
        buffer = await readFile(bodyPath(key));
      } catch {
        return null;
      }
      const meta = await readMeta(key);
      if (options.range) {
        const offset = Math.max(0, options.range.offset || 0);
        const length = options.range.length != null ? options.range.length : buffer.length - offset;
        return toObject(key, buffer.subarray(offset, offset + length), meta,
          { offset, length: Math.min(length, Math.max(0, buffer.length - offset)) });
      }
      return toObject(key, buffer, meta);
    },

    async put(key, value, options = {}) {
      await ensureReady();
      const buffer = await asBuffer(value);
      await writeFile(bodyPath(key), buffer);
      const meta = {
        httpMetadata: options.httpMetadata || {},
        customMetadata: options.customMetadata || {},
        savedAt: new Date().toISOString()
      };
      await writeFile(metaPath(key), JSON.stringify(meta));
      return { key, size: buffer.length, etag: `${buffer.length}` };
    },

    async head(key) {
      await ensureReady();
      try {
        const info = await stat(bodyPath(key));
        const meta = await readMeta(key);
        return {
          key,
          size: info.size,
          httpMetadata: meta.httpMetadata || {},
          customMetadata: meta.customMetadata || {},
          uploaded: info.mtime
        };
      } catch {
        return null;
      }
    },

    async delete(keys) {
      await ensureReady();
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        try { await unlink(bodyPath(key)); } catch { /* 已經不存在 */ }
        try { await unlink(metaPath(key)); } catch { /* 已經不存在 */ }
      }
    },

    async list(options = {}) {
      await ensureReady();
      const prefix = options.prefix || '';
      const limit = Math.min(Number(options.limit) || 1000, 1000);
      const all = (await readdir(objectsDir))
        .filter(name => !name.endsWith('.meta.json'))
        .map(name => decodeKey(name))
        .filter(key => key.startsWith(prefix))
        .sort();

      const start = options.cursor ? Math.max(0, Number(Buffer.from(String(options.cursor), 'base64url').toString('utf8')) || 0) : 0;
      const slice = all.slice(start, start + limit);
      const objects = [];
      for (const key of slice) {
        const info = await stat(bodyPath(key)).catch(() => null);
        if (!info) continue;
        const meta = await readMeta(key);
        objects.push({ key, size: info.size, uploaded: info.mtime, httpMetadata: meta.httpMetadata || {}, customMetadata: meta.customMetadata || {} });
      }
      const truncated = start + slice.length < all.length;
      return {
        objects,
        truncated,
        cursor: truncated ? Buffer.from(String(start + slice.length), 'utf8').toString('base64url') : undefined
      };
    }
  };
}
