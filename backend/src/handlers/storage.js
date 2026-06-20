/**
 * 存储配额处理器
 */
import { getStorageUsage } from '../services/r2.js';

export async function handleStorageQuota(request, env) {
    try {
        // 从数据库聚合统计（O(1)，替代全量列出 R2 对象）
        const usage = await getStorageUsage(env);
        const totalUsed = usage.totalSize;

        let quotaGB = null;
        let totalQuota = null;
        let usagePercentage = '0.00';
        let remainingSpace = null;

        if (env.STORAGE_QUOTA_GB) {
            quotaGB = parseInt(env.STORAGE_QUOTA_GB);
            totalQuota = quotaGB * 1024 * 1024 * 1024;
            usagePercentage = totalQuota > 0 ? ((totalUsed / totalQuota) * 100).toFixed(2) : '0.00';
            remainingSpace = totalQuota - totalUsed;
        }

        return new Response(JSON.stringify({
            totalQuota,
            totalUsed,
            quotaGB,
            usagePercentage,
            remainingSpace,
            fileCount: usage.objectCount,
            r2ObjectCount: usage.objectCount,
            unlimited: quotaGB === null
        }), {
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            }
        });
    } catch (error) {
        console.error('Failed to get storage quota:', error);
        return new Response(JSON.stringify({
            error: '获取存储配额失败，请稍后重试'
        }), {
            status: 500,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            }
        });
    }
}
