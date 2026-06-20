/**
 * 分片上传初始化处理器
 * 创建 R2 Multipart Upload 并返回 uploadId
 * KV 操作：1 次 PUT
 */
import { generateFileId } from '../utils/id.js';
import { createErrorResponse } from '../middleware/error.js';
import { getValidatedConfig } from '../services/config.js';

export async function handleUploadInit(request, env) {
    if (request.method !== 'POST') {
        return createErrorResponse('Method not allowed', 405);
    }

    try {
        const { fileName, fileSize, fileType, totalChunks } = await request.json();

        if (!fileName || !fileSize || !totalChunks) {
            return createErrorResponse('缺少必要参数', 400);
        }

        const config = getValidatedConfig(env);

        // 保守策略：分片上传最大 1GB（Workers Free 环境下稳定运行）
        const MAX_MULTIPART_SIZE = 1 * 1024 * 1024 * 1024; // 1GB
        if (fileSize > MAX_MULTIPART_SIZE) {
            return createErrorResponse(
                `文件超过 1GB 限制（当前：${(fileSize / 1024 / 1024 / 1024).toFixed(2)}GB）`,
                400
            );
        }

        if (fileSize > config.maxFileSizeBytes) {
            return createErrorResponse(
                `文件超过配置限制（最大：${config.maxFileSizeMB}MB，当前：${(fileSize / 1024 / 1024).toFixed(2)}MB）`,
                400
            );
        }

        const fileId = generateFileId();

        const bucket = env.R2_BUCKET;
        const multipartUpload = await bucket.createMultipartUpload(fileId);
        const uploadId = multipartUpload.uploadId;

        console.log(`[分片上传] 初始化成功 - fileId: ${fileId}, uploadId: ${uploadId}, 文件名: ${fileName}, 大小: ${(fileSize / 1024 / 1024).toFixed(2)}MB, 分片数: ${totalChunks}`);

        await env.RATE_LIMIT_KV.put(
            `upload:${uploadId}`,
            JSON.stringify({
                fileId,
                fileName,
                fileSize,
                fileType,
                totalChunks,
                createdAt: Date.now()
            }),
            { expirationTtl: 86400 }
        );

        return new Response(JSON.stringify({
            success: true,
            uploadId,
            fileId,
            message: '分片上传初始化成功'
        }), {
            status: 200,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            }
        });

    } catch (error) {
        console.error('[分片上传] 初始化失败:', error);
        return createErrorResponse(`初始化失败: ${error.message}`, 500);
    }
}
