// PebbleDrive Service Worker
const CACHE_VERSION = 'pebbledrive-v1.4.0';
const CACHE_NAME = `${CACHE_VERSION}`;

const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/logo.svg',
    '/apple-touch-icon.png',
    '/icon-192.png',
    '/icon-512.png',
    '/manifest.json',
    '/js/app.js',
];

const CDN_PATTERNS = [
    /cdn\.tailwindcss\.com/,
    /cdnjs\.cloudflare\.com/,
    /cdn\.jsdelivr\.net/,
    /fonts\.googleapis\.com/,
    /fonts\.gstatic\.com/,
];

self.addEventListener('install', (event) => {
    console.log('[SW] 安装中...', CACHE_VERSION);

    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => {
                console.log('[SW] 缓存静态资源');
                return cache.addAll(STATIC_ASSETS);
            })
            .then(() => {
                console.log('[SW] 安装完成');
                return self.skipWaiting();
            })
            .catch((error) => {
                console.error('[SW] 安装失败:', error);
            })
    );
});

self.addEventListener('activate', (event) => {
    console.log('[SW] 激活中...', CACHE_VERSION);

    event.waitUntil(
        caches.keys()
            .then((cacheNames) => {
                return Promise.all(
                    cacheNames.map((cacheName) => {
                        if (cacheName !== CACHE_NAME) {
                            console.log('[SW] 删除旧缓存:', cacheName);
                            return caches.delete(cacheName);
                        }
                    })
                );
            })
            .then(() => {
                console.log('[SW] 激活完成');
                return self.clients.claim();
            })
    );
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    const url = new URL(request.url);

    if (request.method !== 'GET') {
        return;
    }

    if (url.pathname.startsWith('/api/')) {
        return;
    }

    if (CDN_PATTERNS.some(pattern => pattern.test(url.href))) {
        event.respondWith(
            fetch(request)
                .then((response) => {
                    return response;
                })
                .catch(() => {
                    return caches.match(request);
                })
        );
        return;
    }

    event.respondWith(
        caches.match(request)
            .then((cachedResponse) => {
                if (cachedResponse) {
                    console.log('[SW] 从缓存返回:', url.pathname);
                    return cachedResponse;
                }

                return fetch(request)
                    .then((response) => {
                        if (!response || response.status !== 200 || response.type !== 'basic') {
                            return response;
                        }

                        const responseToCache = response.clone();

                        caches.open(CACHE_NAME)
                            .then((cache) => {
                                cache.put(request, responseToCache);
                            });

                        return response;
                    })
                    .catch((error) => {
                        console.error('[SW] 网络请求失败:', url.pathname, error);

                        if (request.headers.get('accept').includes('text/html')) {
                            return caches.match('/index.html');
                        }

                        throw error;
                    });
            })
    );
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }

    if (event.data && event.data.type === 'CLEAR_CACHE') {
        event.waitUntil(
            caches.delete(CACHE_NAME)
                .then(() => {
                    console.log('[SW] 缓存已清理');
                    event.ports[0].postMessage({ success: true });
                })
        );
    }
});

console.log('[SW] Service Worker 已加载', CACHE_VERSION);
