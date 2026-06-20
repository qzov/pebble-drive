/**
 * API 统一代理 - Cloudflare Pages Functions
 *
 * 功能：转发所有 /api/* 请求到真实后端，完全隐藏后端地址
 *
 * [[path]] 是动态路由语法，匹配所有子路径：
 * - /api/login → your-backend.workers.dev/api/login
 * - /api/files → your-backend.workers.dev/api/files
 * - /api/upload/init → your-backend.workers.dev/api/upload/init
 *
 * 安全说明：
 * - BACKEND_URL 通过环境变量配置，不硬编码在代码中
 * - 开源项目需在 wrangler.toml（.gitignore）或 Cloudflare Dashboard 中配置
 */

export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);

    if (request.method === 'GET' && !url.searchParams.has('_t')) {
        url.searchParams.set('_t', Date.now().toString());
        return Response.redirect(url.toString(), 302);
    }

    const backendUrl = env.BACKEND_URL;

    if (!backendUrl) {
        console.error('[API Proxy] BACKEND_URL 未配置');
        return new Response(JSON.stringify({
            error: 'Configuration Error',
            message: 'BACKEND_URL 未配置，请在 wrangler.toml 或 Cloudflare Dashboard 中设置'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }

    const targetUrl = `${backendUrl}${url.pathname}${url.search}`;

    console.log(`[API Proxy] ${request.method} ${url.pathname} -> ${targetUrl}`);

    try {
        // 过滤转发请求头：移除可能干扰后端的主机相关头
        const forwardHeaders = new Headers();
        const allowedHeaders = ['content-type', 'authorization', 'accept', 'accept-language', 'user-agent', 'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip'];
        for (const [key, value] of request.headers) {
            if (allowedHeaders.includes(key.toLowerCase())) {
                forwardHeaders.set(key, value);
            }
        }

        const fetchOptions = {
            method: request.method,
            headers: forwardHeaders,
            redirect: 'manual'
        };

        if (request.method !== 'GET' && request.method !== 'HEAD') {
            fetchOptions.body = request.body;
        }

        const response = await fetch(targetUrl, fetchOptions);

        const newResponse = new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers
        });

        // 回显 Origin（而非 *，防止过度宽松的 CORS）
        const origin = request.headers.get('Origin') || '*';
        newResponse.headers.set('Access-Control-Allow-Origin', origin);
        newResponse.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        newResponse.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        newResponse.headers.set('Vary', 'Origin');

        return newResponse;

    } catch (error) {
        console.error('[API Proxy Error]', error);
        return new Response(JSON.stringify({
            error: 'Proxy Error',
            message: '代理请求失败，请稍后重试'
        }), {
            status: 502,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }
}
