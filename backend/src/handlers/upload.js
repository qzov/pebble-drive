/**
 * 文件上传处理器
 */
import { generateFileId } from '../utils/id.js';
import { uploadToR2, getStorageUsage } from '../services/r2.js';
import { saveFileMetadata } from '../services/database.js';
import { createErrorResponse } from '../middleware/error.js';
import { getValidatedConfig, validateFileSize, validateFileType } from '../services/config.js';
import { checkUploadRateLimit, incrementUploadCount } from '../services/rateLimit.js';

export async function handleUpload(request, env) {
    if (request.method !== 'POST') {
        return createErrorResponse('Method not allowed', 405);
    }

    try {
        const config = getValidatedConfig(env);

        const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';

        const rateLimitCheck = await checkUploadRateLimit(env, clientIP, config);
        if (!rateLimitCheck.allowed) {
            return new Response(JSON.stringify({
                error: '上传频率超过限制',
                message: `您在 ${Math.floor(config.uploadRateWindow / 60)} 分钟内已上传 ${rateLimitCheck.currentCount} 次，超过限制（${config.uploadRateLimit} 次）`,
                retryAfter: rateLimitCheck.retryAfter,
                details: {
                    currentCount: rateLimitCheck.currentCount,
                    limit: config.uploadRateLimit,
                    windowSeconds: config.uploadRateWindow
                }
            }), {
                status: 429,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*',
                    'Retry-After': rateLimitCheck.retryAfter
                }
            });
        }

        // 预检查 Content-Length，防止超大请求体耗尽 Worker 内存（128MB 上限）
        const contentLength = parseInt(request.headers.get('Content-Length') || '0');
        if (contentLength > config.maxFileSizeBytes + 1024 * 1024) { // 文件 + 1MB form 开销
            return createErrorResponse(
                `请求体过大（最大支持 ${config.maxFileSizeMB}MB）`,
                413
            );
        }

        const formData = await request.formData();
        const file = formData.get('file');

        if (!file) {
            return createErrorResponse('未提供文件', 400);
        }

        const fileName = file.name;
        const fileSize = file.size;
        const contentType = file.type || 'application/octet-stream';

        const sizeValidation = validateFileSize(fileSize, config);
        if (!sizeValidation.valid) {
            return new Response(JSON.stringify({
                error: sizeValidation.error,
                details: sizeValidation.details
            }), {
                status: 413, // 413 Payload Too Large
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                }
            });
        }

        const typeValidation = validateFileType(fileName, config);
        if (!typeValidation.valid) {
            return new Response(JSON.stringify({
                error: typeValidation.error,
                details: typeValidation.details
            }), {
                status: 415, // 415 Unsupported Media Type
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                }
            });
        }

        // 从数据库聚合统计存储用量（O(1)，避免全量列出 R2 对象）
        const storageUsage = await getStorageUsage(env);
        const currentUsage = storageUsage.totalSize;
        const remainingSpace = config.storageQuotaBytes - currentUsage;

        if (fileSize > remainingSpace) {
            const usedGB = (currentUsage / (1024 * 1024 * 1024)).toFixed(2);
            const remainingGB = (remainingSpace / (1024 * 1024 * 1024)).toFixed(2);
            const fileGB = (fileSize / (1024 * 1024 * 1024)).toFixed(2);

            return new Response(JSON.stringify({
                error: '存储空间不足',
                message: `当前已使用 ${usedGB} GB，剩余 ${remainingGB} GB，无法上传 ${fileGB} GB 的文件`,
                details: {
                    quotaGB: config.storageQuotaGB,
                    usedGB: parseFloat(usedGB),
                    remainingGB: parseFloat(remainingGB),
                    fileGB: parseFloat(fileGB)
                }
            }), {
                status: 413, // 413 Payload Too Large
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                }
            });
        }

        const fileId = generateFileId();

        await uploadToR2(env, fileId, file, contentType);

        const metadata = {
            id: fileId,
            name: fileName,
            size: fileSize,
            type: contentType,
            uploadDate: new Date().toISOString(),
            downloadUrl: '/api/download?id=' + fileId
        };

        await saveFileMetadata(env, metadata);

        await incrementUploadCount(env, clientIP, config);

        return new Response(JSON.stringify(metadata), {
            status: 200,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            }
        });

    } catch (error) {
        console.error('Upload error:', error);
        return createErrorResponse('上传失败，请稍后重试', 500);
    }
}
