/**
 * PebbleDrive Backend API
 * Cloudflare Workers Entry Point
 */
import { corsMiddleware, addCorsHeaders } from './middleware/cors.js';
import { errorHandler } from './middleware/error.js';
import { handleRoute } from './routes.js';
import { ensureDatabase } from './utils/db-init.js';
import { cacheBustingMiddleware, addNoCacheHeaders } from './middleware/cache-busting.js';

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (request.method === 'OPTIONS') {
            return corsMiddleware();
        }

        try {
            await ensureDatabase(env);

            if (url.pathname.startsWith('/share/') || url.pathname.startsWith('/download/')) {
                const cacheBustingResponse = cacheBustingMiddleware(request);
                if (cacheBustingResponse) {
                    return cacheBustingResponse;
                }

                const response = await handleRoute(request, env);

                return addNoCacheHeaders(response);
            }

            if (url.pathname.startsWith('/api/')) {
                const response = await handleRoute(request, env);
                return addCorsHeaders(response);
            }

            if (env.ASSETS) {
                return env.ASSETS.fetch(request);
            }

            if (url.pathname === '/' || url.pathname === '') {
                return new Response(JSON.stringify({
                    message: 'PebbleDrive Backend API',
                    version: '1.4.0',
                    endpoints: '/api/*',
                    docs: 'https://github.com/qzov/pebble-drive'
                }), {
                    headers: { 'Content-Type': 'application/json' }
                });
            }

            // 404
            return new Response('Not Found', { status: 404 });
        } catch (error) {
            const errorResponse = errorHandler(error);
            return addCorsHeaders(errorResponse);
        }
    }
};
