/**
 * R2 存储服务 - R2 操作封装
 *
 * 存储用量策略（保守）：使用 D1 元数据表聚合统计，避免全量列出 R2 对象
 * R2 list() 是 O(n) 操作，随着文件数增长会导致严重性能瓶颈
 */

/**
 * 从数据库聚合获取存储使用情况（O(1) 查询，替代全量 R2 列出）
 */
export async function getStorageUsage(env) {
    try {
        const { total, count } = await env.DB.prepare(
            'SELECT COALESCE(SUM(size), 0) as total, COUNT(*) as count FROM files'
        ).first();
        return {
            totalSize: total || 0,
            objectCount: count || 0
        };
    } catch (error) {
        console.error('Failed to get storage usage from DB:', error);
        return {
            totalSize: 0,
            objectCount: 0
        };
    }
}

/**
 * 上传文件到 R2
 */
export async function uploadToR2(env, fileId, file, contentType) {
    const r2Response = await env.R2_BUCKET.put(fileId, file, {
        httpMetadata: {
            contentType: contentType
        }
    });

    if (!r2Response) {
        throw new Error('Failed to upload file to R2');
    }

    return r2Response;
}

/**
 * 从 R2 获取文件
 */
export async function getFromR2(env, fileId) {
    const file = await env.R2_BUCKET.get(fileId);

    if (!file) {
        throw new Error('File not found in R2');
    }

    return file;
}

/**
 * 从 R2 删除文件
 */
export async function deleteFromR2(env, fileId) {
    await env.R2_BUCKET.delete(fileId);
}
