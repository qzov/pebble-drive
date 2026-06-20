/**
 * 文件下载处理器
 */
import { getFromR2 } from '../services/r2.js';
import { getFileById } from '../services/database.js';
import { createErrorResponse } from '../middleware/error.js';

export async function handleDownload(request, env) {
    if (request.method !== 'GET') {
        return createErrorResponse('Method not allowed', 405);
    }

    const url = new URL(request.url);
    const fileId = url.searchParams.get('id');

    if (!fileId) {
        return createErrorResponse('File ID required', 400);
    }

    try {
        const file = await getFromR2(env, fileId);

        const metadata = await getFileById(env, fileId);

        const headers = new Headers();
        const contentType = file.httpMetadata?.contentType || 'application/octet-stream';
        headers.set('Content-Type', contentType);
        headers.set('Content-Length', file.size.toString());

        const previewableTypes = ['application/pdf', 'image/', 'text/', 'video/', 'audio/'];
        const isPreviewable = previewableTypes.some(type => contentType.includes(type));

        // 清理文件名，防止 HTTP 头注入（CRLF、引号等特殊字符）
        const safeFilename = (metadata?.name || 'download')
            .replace(/[\x00-\x1f\x7f]/g, '')  // 移除控制字符（含 CR/LF）
            .replace(/"/g, "'")                 // 双引号替换为单引号
            .replace(/\\/g, '_')                // 反斜杠替换
            .trim()
            || 'download';
        const encodedFilename = encodeURIComponent(safeFilename);
        const disposition = isPreviewable ? 'inline' : 'attachment';
        headers.set('Content-Disposition', `${disposition}; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`);

        headers.set('Access-Control-Allow-Origin', '*');

        return new Response(file.body, { headers });

    } catch (error) {
        console.error('Download error:', error);
        return createErrorResponse('文件不存在或已过期', 404);
    }
}
