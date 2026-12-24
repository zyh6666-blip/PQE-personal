/* ============================================================
 * sw.js · 考研EP系统 Service Worker（v2 重写版）
 * 适配版本：v1.6.0.2「单词新生代」
 * ------------------------------------------------------------
 * 核心策略：版本化缓存 + stale-while-revalidate
 *   1. 每个 SW_VERSION 对应独立缓存桶，发新版 = 换新桶，旧桶
 *      在 activate 时整体清除，杜绝新旧文件混搭；
 *   2. 导航请求：缓存命中立即返回（秒开），同时后台拉取
 *      最新副本写回缓存，下一次访问即为新版；
 *   3. 完整性防线：只有「含 FILE-MARKER + 以 </html> 收尾
 *      + 体积达标」的完整副本才允许进缓存，截断文件直接
 *      拒绝，防止污染缓存后永远刷不出新版；
 *   4. 新版接管时自动刷新已打开的页面（clients.navigate），
 *      无需再手动狂点刷新。
 * 约定：仅处理同源 GET，其余一律放行网络。
 * ============================================================ */

const SW_VERSION = 'v1.6.0.2-20261225';
const CACHE_NAME = 'kaoyan-ep-index-' + SW_VERSION;

const MIN_BYTES = 500 * 1024;               // 完整性判定线（字节）
const MARK_HEAD = 'FILE-MARKER: kaoyan-ep-index';
const CACHE_KEYS = ['./', 'index.html'];    // 覆盖根路径与显式文件名两种访问

/* ---------- 工具 ---------- */

async function isCompleteCopy(res) {
  try {
    if (!res || !res.ok) return false;
    if (res.headers.has('content-length')) {
      const n = parseInt(res.headers.get('content-length'), 10);
      if (!isNaN(n) && n < MIN_BYTES) return false;
    }
    const text = await res.clone().text();
    if (text.length < MIN_BYTES) return false;
    if (text.indexOf(MARK_HEAD) === -1) return false;
    return /<\s*\/html\s*>\s*$/i.test(text.slice(-400));
  } catch (e) {
    return false;
  }
}

async function readFirstHit(cache) {
  for (const key of CACHE_KEYS) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  return null;
}

async function storeBoth(cache, res) {
  await cache.put('index.html', res.clone());
  await cache.put('./', res.clone());
}

async function purgeOldCaches(except) {
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter(k => k.indexOf('kaoyan-ep-index-') === 0 && k !== except)
      .map(k => caches.delete(k))
  );
}

/* ---------- install：预缓存完整副本 ----------
 * 网络不可用时从旧版缓存继承一份，避免离线安装期出现
 * "旧桶已删、新桶没货"的真空。 */
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    let ready = false;

    for (const key of CACHE_KEYS) {
      try {
        const res = await fetch(key, { cache: 'no-cache' });
        if (res.ok && await isCompleteCopy(res)) {
          await storeBoth(cache, res);
          ready = true;
          break;
        }
      } catch (e) { /* 该路径不可用时尝试下一个 */ }
    }

    if (!ready) {
      const names = await caches.keys();
      for (const name of names) {
        if (name === CACHE_NAME || name.indexOf('kaoyan-ep-index-') !== 0) continue;
        const old = await caches.open(name);
        const hit = await readFirstHit(old);
        if (hit && await isCompleteCopy(hit)) {
          await storeBoth(cache, hit);
          ready = true;
          break;
        }
      }
    }

    await self.skipWaiting();
  })());
});

/* ---------- activate：清旧桶 + 接管 + 自动刷新已开页面 ---------- */
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await purgeOldCaches(CACHE_NAME);
    await self.clients.claim();
    // 新版接管后，把所有已打开的本站页面自动重载到新版
    try {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of list) {
        try {
          if (client.url && new URL(client.url).origin === self.location.origin) {
            client.navigate(client.url);
          }
        } catch (e) { /* 单个页面刷新失败不影响其他 */ }
      }
    } catch (e) { /* matchAll 不可用时跳过自动刷新 */ }
  })());
});

/* ---------- fetch ----------
 * 导航请求：有缓存先出缓存（秒开），后台网络更新缓存；
 *           无缓存等网络；彻底离线给可读提示。
 * 其他同源 GET：网络优先，失败回缓存。 */
async function serveNavigation(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await readFirstHit(cache);

  const network = fetch(req, { cache: 'no-cache' })
    .then(async res => {
      if (res.ok && await isCompleteCopy(res)) await storeBoth(cache, res);
      return res;
    })
    .catch(() => null);

  if (cached) { network.catch(() => {}); return cached; }

  const res = await network;
  if (res) return res;

  return new Response(
    '⚠️ 当前离线且本地尚无完整缓存。\n请联网打开一次本应用，之后即可离线使用。',
    { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
  );
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(serveNavigation(req));
    return;
  }

  event.respondWith(
    fetch(req).catch(() => caches.match(req))
  );
});
