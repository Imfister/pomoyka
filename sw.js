'use strict';
// Кеш содержит только файлы приложения. Записи и вложения остаются в IndexedDB.
const CACHE = 'pomoyka-static-v33';
const SHELL = './index.html?v=33';
const ASSETS = [SHELL, './style.css?v=33', './app.js?v=33', './i18n.js?v=33', './manifest.webmanifest?v=5', './icon-180.png?v=5', './icon-192.png?v=5', './icon-512.png?v=5', './trash-swipe.png', './copy-icon.png'];
const scope = new URL('./', self.location.href);
const index = new URL('./index.html', scope);

self.addEventListener('install', event => {
  const requests = ASSETS.map(asset => new Request(new URL(asset, scope), {cache:'reload'}));
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(requests)));
});

// Новый worker ждёт закрытия клиентов предыдущей версии.
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith('pomoyka-static-') && key !== CACHE).map(key => caches.delete(key))
  )));
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  // HTML и его ресурсы берутся из кеша одной версии.
  const isShell = event.request.mode === 'navigate' &&
    (url.pathname === scope.pathname || url.pathname === index.pathname);
  const key = isShell ? SHELL : event.request;
  event.respondWith(caches.open(CACHE).then(cache => cache.match(key)).then(found => found || fetch(event.request)));
});
