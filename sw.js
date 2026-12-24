/**
 * 考研成长系统 · Service Worker
 * 适配版本：v1.6.0.2「单词新生代」
 * SW 版本：v1.6.0.2-20261225-r4
 *
 * 版本史：
 *  r2：重写版 —— 独立缓存桶 + activate 自动刷新 + 开着 App 节流检查更新
 *  r3：修"版本退回 1.5.7"——病根是 caches.match 会命中 10 月老 SW 留下的远古桶，
 *      改为只读本桶 + activate 清空全部缓存桶 + 砍继承。但引入了断网空白页的坑。
 *  r4：填坑 ——
 *      1. install 时若拉新失败，从【最新】旧桶迁移一份完整副本进本桶
 *         （只取最新，远古 1.5.7 桶永远不会被迁移，也不会被跨桶读取）；
 *      2. 导航请求 6 秒软超时：超时后不放弃，继续等网络最终结果——
 *         网络通了就给真页面，网络真断了才回落本机缓存/离线页；
 *      3. activate 依旧清空其它所有桶（老桶火化后不再复活）。
 */
const SW_VERSION = 'v1.6.0.2-20261225-r4';
const CACHE_NAME = 'kaoyan-ep-index-' + SW_VERSION;
const MIN_BYTES  = 500 * 1024;
const MARK_HEAD  = 'FILE-MARKER: kaoyan-ep-index';

function isCompleteCopy(text) {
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

/* 从旧桶里找【最新的】一份完整副本（桶名按版本字典序倒序 = 新的在前） */
function newestCompleteCopy() {
  return caches.keys().then(function (keys) {
    var candidates = keys.filter(function (k) { return k !== CACHE_NAME; })
                         .sort().reverse();
    var i = 0;
    function next() {
      if (i >= candidates.length) return null;
      var k = candidates[i++];
      return caches.open(k).then(function (c) {
        return c.match('./').then(function (hit) { return hit || c.match('./index.html'); });
      }).then(function (hit) {
        if (!hit) return next();
        return hit.text().then(function (text) {
          if (!isCompleteCopy(text)) return next();
          return text;
        });
      });
    }
    return next();
  });
}

function offlinePage() {
  return new Response(
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>离线</title></head>' +
    '<body style="font-family:sans-serif;padding:40px;text-align:center;">' +
    '<h2>📡 网络不可用</h2><p>本机暂无缓存副本。请联网后<b>杀掉 App 重开一次</b>即可恢复。</p></body></html>',
    { headers: { 'Content-Type': 'text/html; charset=UTF-8' } }
  );
}

/* ---------- install：优先全新副本；失败则从最新旧桶迁移（永不迁远古桶） ---------- */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return fetch('./index.html', { cache: 'no-cache' })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.text();
        })
        .then(function (text) {
          if (!isCompleteCopy(text)) throw new Error('incomplete');
          return storeIndex(cache, text);
        })
        .catch(function () {
          return newestCompleteCopy().then(function (text) {
            if (text) return storeIndex(cache, text);
          });
        });
    }).then(function () { return self.skipWaiting(); })
  );
});

/* ---------- activate：清空其它所有桶 + 接管窗口 + 自动刷新 ---------- */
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

/* ---------- 导航：网络优先，软超时后仍等网络最终结果 ---------- */
function serveNavigation() {
  var network = fetch('./index.html', { cache: 'no-cache' }).then(function (res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.text().then(function (text) {
      if (!isCompleteCopy(text)) throw new Error('incomplete');
      return caches.open(CACHE_NAME).then(function (cache) {
        return storeIndex(cache, text).then(function () {
          return new Response(text, {
            headers: { 'Content-Type': 'text/html; charset=UTF-8' }
          });
        });
      });
    });
  });

  var softTimeout = new Promise(function (resolve) {
    setTimeout(function () { resolve('WAITING'); }, 6000);
  });

  function fromCache() {
    return caches.open(CACHE_NAME).then(function (cache) {
      return cache.match('./').then(function (hit) {
        return hit || cache.match('./index.html');
      });
    }).then(function (hit) { return hit || offlinePage(); });
  }

  return Promise.race([network, softTimeout]).then(function (first) {
    if (first !== 'WAITING') return first;          // ≤6s 网络已返回
    return network.catch(function () { return fromCache(); });  // 继续等；真失败才用缓存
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
