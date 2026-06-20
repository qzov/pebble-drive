/**
 * 下载代理 - Cloudflare Pages Functions
 *
 * 功能：转发所有 /download/* 请求到真实后端
 * [[token]] 是动态路由语法，匹配分享 Token
 */
import { handleCacheTimestamp, proxyToBackend } from '../_shared/proxy-utils.js';

export async function onRequest(context) {
    const { request, env } = context;

    // 防缓存时间戳检查
    const redirectResponse = handleCacheTimestamp(request);
    if (redirectResponse) return redirectResponse;

    // 代理到后端
    return proxyToBackend(request, env, 'Download');
}
