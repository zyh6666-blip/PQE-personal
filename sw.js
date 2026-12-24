/**
 * 考研成长系统 · Service Worker
 * 适配版本：v1.6.0.2「单词新生代」
 * SW 版本：v1.6.0.2-20261225-r3
 *
 * r3 修复（针对"版本退回旧版"问题）：
 *  1. 【病根】旧版用 caches.match() 搜索全站所有缓存桶——10 月老 SW 留下的
 *     远古缓存桶（v1.5.7 等）永远清不掉、还被优先命中。r3 只用 caches.open(本桶)
 *     精确匹配，其它桶一律不碰、不读。
 *  2. activate 清空【全部】缓存桶（不限前缀），老桶彻底火化。
 *  3. 砍掉 install 的"离线继承旧桶"逻辑——宁可空桶也不装远古副本。
 *  4. 导航请求改为 网络优先：联网必得最新版；断网才回落本桶缓存。
 *  5. activate 自动刷新已打开页面；fetch 期间节流检查更新（开着 App 也能收新版）。
 */
const SW_VERSION = 'v1.6.0.2-20261225-r3';
const CACHE_NAME = 'kaoyan-ep-index-' + SW_VERSION;
const MIN_BYTES  = 500 * 1024;
const MARK_HEAD  = 'FILE-MARKER: kaoyan-ep-index';

function isCompleteCopy(res, text) {
  return text.length >= MIN_BYTES &&
         text.indexOf(MARK_HEAD) !== -1 &&
         /<\/html\s*>/i.test(text.slice(-400));
}

function storeIndex(cache, text) {
  var res = new Response(text, {
    headers: { 'Content-Type': 'text/html; charset=UTF-8' }
  });
  return Promise.all([
    cache.put('./', res.clone()),
    cache.put('./index.html', res.clone())
  ]).catch(function () {});
}

/* ---------- install：只装全新副本，绝不继承旧桶 ---------- */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return fetch('./index.html', { cache: 'no-cache' })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.text();
        })
        .then(function (text) {
          if (!isCompleteCopy(null, text)) throw new Error('incomplete');
          return storeIndex(cache, text);
        })
        .catch(function () { /* 离线/失败：空桶照样激活，联网后自然补上 */ });
    }).then(function () { return self.skipWaiting(); })
  );
});

/* ---------- activate：清【所有】缓存桶 + 接管 + 自动刷新 ---------- */
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k !== CACHE_NAME) return caches.delete(k);
      }));
    })
      .then(function () { return self.clients.claim(); })
      .then(function () {
        return self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      })
      .then(function (clients) {
        clients.forEach(function (c) {
          try { c.navigate(c.url); } catch (e) {}
        });
      })
  );
});

/* ---------- 开着 App 也能检出更新（节流 60s） ---------- */
var lastUpdateCheck = 0;
function maybeCheckUpdate() {
  var now = Date.now();
  if (now - lastUpdateCheck < 60 * 1000) return;
  lastUpdateCheck = now;
  try { self.registration.update(); } catch (e) {}
}

/* ---------- 导航请求：网络优先，断网回落本桶 ---------- */
function serveNavigation() {
  var network = fetch('./index.html', { cache: 'no-cache' }).then(function (res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.text().then(function (text) {
      if (!isCompleteCopy(null, text)) throw new Error('incomplete');
      return caches.open(CACHE_NAME).then(function (cache) {
        return storeIndex(cache, text).then(function () {
          return new Response(text, {
            headers: { 'Content-Type': 'text/html; charset=UTF-8' }
          });
        });
      });
    });
  });

  var timeout = new Promise(function (resolve) {
    setTimeout(function () { resolve(null); }, 6000);
  });

  return Promise.race([network, timeout]).then(function (fresh) {
    if (fresh) return fresh;
    return caches.open(CACHE_NAME).then(function (cache) {
      return cache.match('./').then(function (hit) {
        return hit || cache.match('./index.html');
      });
    }).then(function (hit) {
      if (hit) return hit;
      return new Response(
        '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>离线</title></head>' +
        '<body style="font-family:sans-serif;padding:40px;text-align:center;">' +
        '<h2>\u{1F4E1} 网络不可用</h2><p>且本机无缓存副本，请联网后重试。</p></body></html>',
        { headers: { 'Content-Type': 'text/html; charset=UTF-8' } }
      );
    });
  });
}

/* ---------- fetch ---------- */
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.mode === 'navigate' ||
      (req.method === 'GET' && (req.headers.get('accept') || '').indexOf('text/html') !== -1)) {
    event.respondWith(serveNavigation());
    return;
  }
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  maybeCheckUpdate();

  event.respondWith(
    fetch(req).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function () {
      return caches.open(CACHE_NAME).then(function (cache) {
        return cache.match(req);
      }).then(function (hit) {
        return hit || new Response('', { status: 503 });
      });
    })
  );
});
