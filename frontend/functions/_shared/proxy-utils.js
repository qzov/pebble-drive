/**
 * Pages Functions 代理工具模块
 * 消除 download 和 share 代理间的代码重复
 */

/**
 * 检测设备类型和网络状况
 */
export function getDeviceInfo(request) {
    const ua = request.headers.get('User-Agent') || '';
    const isMobile = /Mobile|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);

    const saveData = request.headers.get('Save-Data') === 'on';
    const downlink = request.headers.get('Downlink');
    const isSlowNetwork = saveData || (downlink && parseFloat(downlink) < 1.0);

    return { isMobile, isSlowNetwork };
}

/**
 * 获取动态时间窗口（毫秒）
 * - 桌面端快速网络：1000ms（1秒）
 * - 移动端正常网络：3000ms（3秒）
 * - 移动端弱网：5000ms（5秒）
 */
export function getTimeWindow(isMobile, isSlowNetwork) {
    if (isSlowNetwork) return 5000;
    if (isMobile) return 3000;
    return 1000;
}

/**
 * 处理防缓存时间戳重定向（共享逻辑）
 * @returns {Response|null} 需要重定向时返回 Response，否则返回 null
 */
export function handleCacheTimestamp(request) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return null;

    const currentTimestamp = url.searchParams.get('_t');

    if (!currentTimestamp) {
        url.searchParams.set('_t', Date.now().toString());
        return redirectResponse(url.toString());
    }

    const { isMobile, isSlowNetwork } = getDeviceInfo(request);
    const timeWindow = getTimeWindow(isMobile, isSlowNetwork);

    const now = Date.now();
    const timestamp = parseInt(currentTimestamp);
    const timestampAge = Math.abs(now - timestamp);

    const MAX_AGE = 3600000;
    if (timestampAge > MAX_AGE || timestampAge > timeWindow) {
        url.searchParams.set('_t', now.toString());
        return redirectResponse(url.toString());
    }

    return null;
}

/**
 * 构建代理请求并返回响应
 */
export async function proxyToBackend(request, env, proxyName) {
    const url = new URL(request.url);
    const backendUrl = env.BACKEND_URL;

    if (!backendUrl) {
        console.error(`[${proxyName} Proxy] BACKEND_URL not configured`);
        return new Response(JSON.stringify({
            error: 'Configuration Error',
            message: 'BACKEND_URL not configured'
        }), {
            status: 500,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }

    const targetUrl = `${backendUrl}${url.pathname}${url.search}`;
    console.log(`[${proxyName} Proxy] ${request.method} ${url.pathname} -> ${targetUrl}`);

    try {
        const fetchOptions = {
            method: request.method,
            headers: request.headers,
            redirect: 'manual'
        };

        if (request.method !== 'GET' && request.method !== 'HEAD') {
            fetchOptions.body = request.body;
        }

        const response = await fetch(targetUrl, fetchOptions);

        const newHeaders = new Headers(response.headers);
        newHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate, private, max-age=0');
        newHeaders.set('Pragma', 'no-cache');
        newHeaders.set('Expires', '0');
        newHeaders.set('X-Proxy-Time', Date.now().toString());
        newHeaders.set('Vary', 'User-Agent, Save-Data');

        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: newHeaders
        });

    } catch (error) {
        console.error(`[${proxyName} Proxy Error]`, error);
        return new Response(JSON.stringify({
            error: 'Proxy Error',
            message: 'Proxy request failed, please try again later'
        }), {
            status: 502,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
    }
}

function redirectResponse(location) {
    return new Response(null, {
        status: 307,
        headers: {
            'Location': location,
            'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
            'Pragma': 'no-cache',
            'Expires': '0',
            'Vary': 'User-Agent, Save-Data'
        }
    });
}
