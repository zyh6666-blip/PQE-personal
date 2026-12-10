/* ============================================================
 * sw.js · 考研EP系统 离线服务工作者（Service Worker）
 * 适配版本：v1.5.7.1「优化换新」 · build 20261112-0112
 * ------------------------------------------------------------
 * 作用：
 *   1. 把单文件应用 index.html 完整副本缓存进 Cache Storage，
 *      离线 / 弱网 / 添加到主屏幕后均可秒开；
 *   2. 在线时每次打开后台静默拉取最新版，下次刷新即生效
 *      （stale-while-revalidate，不打扰当前使用）；
 *   3. 完整性防线：只有「文件头含 FILE-MARKER 且正文以
 *      </html> 收尾且体积达标」的完整副本才允许进缓存——
 *      呼应页脚完整性徽标，杜绝截断文件污染缓存。
 *
 * 约定：
 *   - 仅处理同源 GET 请求，其余一律放行给网络
 *   - 部署新版本时把 SW_VERSION 一起改掉，旧缓存自动清理
 * ============================================================ */

const SW_VERSION  = 'v1.5.7.1-20261112';
const CACHE_NAME  = 'kaoyan-ep-index-' + SW_VERSION;

/* 完整副本判定线（按字节）：
 * 当前单文件实际体积远大于此值；截断下载通常远小于它。
 * 若以后文件结构变化导致缓存不进，优先检查/调大此值。 */
const MIN_BYTES = 500 * 1024;

const MARK_HEAD = 'FILE-MARKER: kaoyan-ep-index';

/* 缓存键：同时覆盖「目录根 /」与「index.html」两种访问路径 */
const CACHE_KEYS = ['./', 'index.html'];

/* ------------------------------------------------------------
 * 完整性校验：头标记 + 收尾标签 + 最小体积，三者全过才算完整
 * ------------------------------------------------------------ */
async function isCompleteCopy(res) {
  try {
    if (!res || !res.ok) return false;
    if (res.headers.has('content-length')) {
      const len = parseInt(res.headers.get('content-length'), 10);
      if (!isNaN(len) && len < MIN_BYTES) return false;
    }
    const text = await res.clone().text();
    if (text.length < MIN_BYTES) return false;
    if (text.indexOf(MARK_HEAD) === -1) return false;
    return /<\s*\/html\s*>\s*$/i.test(text.slice(-400));
  } catch (e) {
    return false;
  }
}

async function readCached(cache) {
  for (const key of CACHE_KEYS) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  return null;
}

async function writeCache(cache, res) {
  await cache.put('index.html', res.clone());
  await cache.put('./', res.clone());
}

/* ------------------------------------------------------------
 * install：预缓存完整副本；网络不可用时从旧版缓存继承一份，
 * 避免"离线时新 SW 安装把旧缓存清了却补不上"的真空期。
 * ------------------------------------------------------------ */
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    let ok = false;

    for (const key of CACHE_KEYS) {
      try {
        const res = await fetch(key, { cache: 'no-cache' });
        if (res.ok && await isCompleteCopy(res)) {
          await writeCache(cache, res);
          ok = true;
          break;
        }
      } catch (e) { /* 离线或单个路径不可用，继续尝试 */ }
    }

    if (!ok) {
      const keys = await caches.keys();
      for (const name of keys) {
        if (name === CACHE_NAME || name.indexOf('kaoyan-ep-index-') !== 0) continue;
        const old = await caches.open(name);
        const hit = await readCached(old);
        if (hit && await isCompleteCopy(hit)) {
          await writeCache(cache, hit);
          ok = true;
          break;
        }
      }
    }

    await self.skipWaiting();
  })());
});

/* ------------------------------------------------------------
 * activate：清掉旧版本缓存，立即接管所有已打开页面
 * ------------------------------------------------------------ */
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter(k => k.indexOf('kaoyan-ep-index-') === 0 && k !== CACHE_NAME)
        .map(k => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

/* ------------------------------------------------------------
 * fetch：
 *   页面导航  → 有缓存先出缓存（秒开），后台网络更新缓存；
 *               无缓存则等网络；彻底离线给可读提示。
 *   其他同源静态 GET（favicon 等） → 网络优先，失败回缓存。
 * ------------------------------------------------------------ */
async function handleNavigation(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await readCached(cache);

  const network = fetch(req, { cache: 'no-cache' })
    .then(async res => {
      if (res.ok && await isCompleteCopy(res)) await writeCache(cache, res);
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
    event.respondWith(handleNavigation(req));
    return;
  }

  event.respondWith(
    fetch(req).catch(() => caches.match(req))
  );
});
