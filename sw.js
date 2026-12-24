/**
 * 考研成长系统 · Service Worker
 * 适配版本：v1.6.0.2「单词新生代」
 * SW 版本：v1.6.0.2-20261225-r2
 *
 * 职责：缓存 index.html 本体，实现「发新版 → 用户端自动更新」。
 *
 * 核心机制：
 *  1. 每个 SW_VERSION 对应独立缓存桶，发新版 = 换新桶，旧桶整体废弃
 *  2. install 时拉取全新副本；离线则继承旧桶里的完整副本，绝不装残缺文件
 * 3. activate 时清旧桶 + 接管所有窗口 + 自动刷新页面（无需用户手动刷）
 * 4. 导航请求：缓存优先 + 后台比对；发现新版本立即换新并刷新
 * 5. fetch 期间节流调用 registration.update() —— 开着 App 也能检出更新
 *    （专治 iOS 独立 App 只有冷启动才检查更新的毛病）
 */
const SW_VERSION = 'v1.6.0.2-20261225-r2';
const CACHE_NAME = 'kaoyan-ep-index-' + SW_VERSION;
const MIN_BYTES  = 500 * 1024;
const MARK_HEAD  = 'FILE-MARKER: kaoyan-ep-index';
const CACHE_KEYS = ['./', './index.html', 'index.html'];

function isCompleteCopy(buf, text) {
  if (!buf || buf.byteLength < MIN_BYTES) return false;
  if (text.indexOf(MARK_HEAD) === -1) return false;
  var tail = text.slice(-400);
  return /<\/html\s*>/i.test(tail);
}

function readFirstHit(cache) {
  var i = 0;
  function next() {
    if (i >= CACHE_KEYS.length) return Promise.resolve(null);
    var key = CACHE_KEYS[i++];
    return cache.match(key).then(function (hit) { return hit || next(); });
  }
  return next();
}

function storeBoth(cache, res) {
  return Promise.all([
    cache.put('./', res.clone()),
    cache.put('./index.html', res.clone())
  ]).catch(function () {});
}

function purgeOldCaches() {
  return caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) {
      if (k.indexOf('kaoyan-ep-index-') === 0 && k !== CACHE_NAME) {
        return caches.delete(k);
      }
    }));
  });
}

/* ---------- install：准备新缓存桶 ---------- */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      var tryFresh = fetch('./index.html', { cache: 'reload' }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text().then(function (text) {
          if (!isCompleteCopy(res, text)) throw new Error('incomplete copy');
          var fresh = new Response(text, {
            headers: { 'Content-Type': 'text/html; charset=UTF-8' }
          });
          return storeBoth(cache, fresh).then(function () { return true; });
        });
      });
      var tryInherit = caches.keys().then(function (keys) {
        var i = 0;
        function next() {
          if (i >= keys.length) return false;
          var k = keys[i++];
          if (k.indexOf('kaoyan-ep-index-') !== 0 || k === CACHE_NAME) return next();
          return caches.open(k).then(function (old) {
            return readFirstHit(old);
          }).then(function (hit) {
            if (!hit) return next();
            return hit.text().then(function (text) {
              if (!isCompleteCopy(hit, text)) return next();
              var copy = new Response(text, {
                headers: { 'Content-Type': 'text/html; charset=UTF-8' }
              });
              return storeBoth(cache, copy).then(function () { return true; });
            });
          });
        }
        return next();
      });
      return Promise.race([
        tryFresh.catch(function () { return false; }),
        new Promise(function (resolve) { setTimeout(function () { resolve(false); }, 8000); })
      ]).then(function (got) {
        if (got) return;
        return tryInherit.catch(function () {});
      });
    }).then(function () { return self.skipWaiting(); })
  );
});

/* ---------- activate：清旧桶 + 接管窗口 + 自动刷新 ---------- */
self.addEventListener('activate', function (event) {
  event.waitUntil(
    purgeOldCaches()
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

/* ---------- 开着 App 也能检出更新（节流） ---------- */
var lastUpdateCheck = 0;
function maybeCheckUpdate() {
  var now = Date.now();
  if (now - lastUpdateCheck < 60 * 1000) return;
  lastUpdateCheck = now;
  try { self.registration.update(); } catch (e) {}
}

/* ---------- fetch：导航缓存优先 + 后台换新 ---------- */
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.mode === 'navigate' || (req.method === 'GET' && req.headers.get('accept') || '').indexOf('text/html') !== -1) {
    event.respondWith(serveNavigation(req));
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
      return caches.match(req).then(function (hit) {
        return hit || new Response('', { status: 503 });
      });
    })
  );
});

function serveNavigation(req) {
  return caches.match(req, { ignoreSearch: true }).then(function (cached) {
    var network = fetch('./index.html', { cache: 'no-cache' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text().then(function (text) {
          if (!isCompleteCopy(res, text)) throw new Error('incomplete');
          var fresh = new Response(text, {
            headers: { 'Content-Type': 'text/html; charset=UTF-8' }
          });
          return caches.open(CACHE_NAME).then(function (cache) {
            return storeBoth(cache, fresh).then(function () { return fresh; });
          });
        });
      })
      .catch(function () { return null; });

    if (cached) {
      network.then(function (fresh) {
        if (fresh) {
          self.clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then(function (clients) {
              clients.forEach(function (c) {
                try { c.navigate(c.url); } catch (e) {}
              });
            });
        }
      });
      return cached;
    }

    return network.then(function (fresh) {
      if (fresh) return fresh;
      return new Response(
        '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>离线</title></head>' +
        '<body style="font-family:sans-serif;padding:40px;text-align:center;">' +
        '<h2>📡 网络不可用</h2><p>且本机无缓存副本，请联网后重试。</p></body></html>',
        { headers: { 'Content-Type': 'text/html; charset=UTF-8' } }
      );
    });
  });
}
