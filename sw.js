const CACHE_NAME = 'aruskas-pwa-v188';
const SHARE_CACHE_NAME = 'aruskas-share-target-v1';
const ICON_NAMES = 'airplane apple-logo baby bank barbell basket bicycle book book-open bowl-food bread briefcase buildings bus calendar camera car chart-line-up cloud coffee coins cooking-pot credit-card currency-circle-dollar desktop device-mobile drop film-strip first-aid first-aid-kit fish fork-knife game-controller gas-pump gift globe hamburger hand-coins hand-heart hands-praying heart house house-line laptop leaf lightning map-pin microphone money motorcycle music-notes paint-brush park paw-print person-simple-run phone pencil-simple piggy-bank pill popcorn question receipt receipt-x savings-sheep shield-check shopping-bag shopping-cart sneaker squares-four storefront student graduation-cap suitcase sun t-shirt train users-three wallet wifi-high'.split(' ');
const APP_SHELL = ['./', './index.html', './config.js', './account-client.js?v=20261219.1', './id-finance.js?v=20261218.2', './manifest.json?v=20261218-2', './warm-ui.css?v=20261218.16', './ui-icons.js?v=20261023.1', './savings-core.js?v=20261024.3', './receipt-store.js?v=20261021.1', './receipt-pdf.js?v=20261021.1', './receipt-pdf-text.js?v=20261212.1', './receipt-pdf-render.js?v=20261212.2', './receipt-gallery.js?v=20261021.5', './receipt-backup.js?v=20261021.1', './receipt-analysis.js?v=20261212.1', './mutation-import.js?v=1', './shortcut-date.js?v=20261212.2', './icons/icon-192-v3.png', './icons/icon-512-v3.png', './icons/icon-maskable-192-v3.png', './icons/icon-maskable-512-v3.png', './icons/favicon-16-v2.png', './icons/favicon-32-v2.png', ...ICON_NAMES.map(name => `./icons/category/${name}.svg`)];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME && key !== SHARE_CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const title = String(formData.get('title') || '').trim();
    const text = String(formData.get('text') || '').trim();
    const url = String(formData.get('url') || '').trim();
    let fileEntry = null;
    for (const val of formData.values()) {
      if (val && typeof val === 'object' && typeof val.arrayBuffer === 'function' && val.size > 0) {
        fileEntry = val;
        break;
      }
    }
    const cache = await caches.open(SHARE_CACHE_NAME);
    const meta = {
      title,
      text,
      url,
      hasFile: !!fileEntry,
      fileName: fileEntry?.name || 'bukti-transfer.jpg',
      mimeType: fileEntry?.type || 'image/jpeg',
      createdAt: Date.now()
    };
    await cache.put('./__shared_meta__', new Response(JSON.stringify(meta), {
      headers: { 'Content-Type': 'application/json' }
    }));
    if (fileEntry) {
      await cache.put('./__shared_file__', new Response(fileEntry, {
        headers: { 'Content-Type': fileEntry.type || 'application/octet-stream' }
      }));
    } else {
      await cache.delete('./__shared_file__');
    }
  } catch (err) {
    // Fallback gracefully to app shell even if share payload could not be parsed
  }
  return Response.redirect('./index.html?shared=1', 303);
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(handleShareTarget(event.request));
    return;
  }
  if (event.request.method !== 'GET') return;

  if (url.pathname.startsWith('/api/')) return;
  const isHtml = event.request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname === '/' || url.pathname.endsWith('/');

  if (isHtml) {
    // Network-first for HTML pages so development changes & updates load immediately
    event.respondWith(
      fetch(event.request)
        .then(response => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request).then(cached => cached || caches.match('./index.html')))
    );
    return;
  }

  // Stale-while-revalidate / cache-first for other static assets
  event.respondWith(
    caches.match(event.request).then(cached => {
      const fetchPromise = fetch(event.request).then(response => {
        if (response && response.status === 200) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => null);
      return cached || fetchPromise;
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) { if ('focus' in c) return c.focus(); }
      if (self.clients.openWindow) return self.clients.openWindow('./index.html');
    })
  );
});
