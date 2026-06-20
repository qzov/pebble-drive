/**
 * 速率限制服务 - 使用 Cloudflare KV
 *
 * 采用渐进式惩罚策略：
 * - 阶段 1（轻度）：3 次失败/5分钟 → 锁定 1 分钟
 * - 阶段 2（中度）：6 次失败/15分钟 → 锁定 5 分钟
 * - 阶段 3（重度）：10 次失败/1小时 → 锁定 30 分钟
 */

const RATE_LIMIT_CONFIG = {
    light: {
        maxAttempts: 3,
        windowSeconds: 300,
        penaltySeconds: 60,
        message: "密码错误 3 次，请 1 分钟后重试"
    },

    medium: {
        maxAttempts: 6,
        windowSeconds: 900,
        penaltySeconds: 300,
        message: "检测到异常行为，IP 已锁定 5 分钟"
    },

    heavy: {
        maxAttempts: 10,
        windowSeconds: 3600,
        penaltySeconds: 1800,
        message: "检测到暴力破解，IP 已锁定 30 分钟"
    }
};

/**
 * 检查 IP 速率限制（渐进式惩罚）
 * @param {Object} env - 环境变量
 * @param {string} ip - 客户端 IP
 * @returns {Promise<Object>} - { allowed: boolean, stage: string, message: string, remainingSeconds: number }
 */
export async function checkIPRateLimit(env, ip) {
    const key = `login_rate:${ip}`;
    const data = await env.RATE_LIMIT_KV.get(key, 'json');

    if (!data) {
        return { allowed: true, stage: null, attempts: 0 };
    }

    const now = Date.now();

    if (data.blockedUntil && now < data.blockedUntil) {
        const remainingSeconds = Math.ceil((data.blockedUntil - now) / 1000);
        return {
            allowed: false,
            stage: data.stage,
            message: data.message || '登录已被锁定',
            remainingSeconds,
            attempts: data.attempts || 0
        };
    }

    const attempts = (data.attempts || []).filter(timestamp => {
        return (now - timestamp) < RATE_LIMIT_CONFIG.heavy.windowSeconds * 1000;
    });

    const stage = determineStage(attempts, now);

    if (stage) {
        const config = RATE_LIMIT_CONFIG[stage];
        const blockedUntil = now + (config.penaltySeconds * 1000);

        await env.RATE_LIMIT_KV.put(key, JSON.stringify({
            attempts,
            blockedUntil,
            stage,
            message: config.message
        }), {
            expirationTtl: config.penaltySeconds + RATE_LIMIT_CONFIG.heavy.windowSeconds
        });

        return {
            allowed: false,
            stage,
            message: config.message,
            remainingSeconds: config.penaltySeconds,
            attempts: attempts.length
        };
    }

    return {
        allowed: true,
        stage: null,
        attempts: attempts.length
    };
}

/**
 * 判断应该触发哪个阶段的限制
 * @param {Array<number>} attempts - 尝试时间戳数组
 * @param {number} now - 当前时间戳
 * @returns {string|null} - 'heavy' | 'medium' | 'light' | null
 */
function determineStage(attempts, now) {
    const heavyWindow = now - (RATE_LIMIT_CONFIG.heavy.windowSeconds * 1000);
    const heavyAttempts = attempts.filter(t => t > heavyWindow);
    if (heavyAttempts.length >= RATE_LIMIT_CONFIG.heavy.maxAttempts) {
        return 'heavy';
    }

    const mediumWindow = now - (RATE_LIMIT_CONFIG.medium.windowSeconds * 1000);
    const mediumAttempts = attempts.filter(t => t > mediumWindow);
    if (mediumAttempts.length >= RATE_LIMIT_CONFIG.medium.maxAttempts) {
        return 'medium';
    }

    const lightWindow = now - (RATE_LIMIT_CONFIG.light.windowSeconds * 1000);
    const lightAttempts = attempts.filter(t => t > lightWindow);
    if (lightAttempts.length >= RATE_LIMIT_CONFIG.light.maxAttempts) {
        return 'light';
    }

    return null;
}

/**
 * 记录 IP 登录尝试
 * @param {Object} env - 环境变量
 * @param {string} ip - 客户端 IP
 * @param {boolean} success - 是否登录成功
 */
export async function recordIPAttempt(env, ip, success) {
    const key = `login_rate:${ip}`;

    if (success) {
        await env.RATE_LIMIT_KV.delete(key);
        return;
    }

    const data = await env.RATE_LIMIT_KV.get(key, 'json') || { attempts: [] };
    const now = Date.now();

    const attempts = (data.attempts || []).filter(timestamp => {
        return (now - timestamp) < RATE_LIMIT_CONFIG.heavy.windowSeconds * 1000;
    });

    attempts.push(now);

    await env.RATE_LIMIT_KV.put(key, JSON.stringify({
        attempts
    }), {
        expirationTtl: RATE_LIMIT_CONFIG.heavy.windowSeconds
    });
}

/**
 * 获取客户端 IP
 */
export function getClientIP(request) {
    return request.headers.get('CF-Connecting-IP') ||
           request.headers.get('X-Real-IP') ||
           request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
           '0.0.0.0';
}

/**
 * ===============================================
 * 上传速率限制功能（新增）
 * ===============================================
 */

/**
 * 检查上传速率限制
 * @param {Object} env - Cloudflare Workers 环境变量
 * @param {string} clientIP - 客户端 IP 地址
 * @param {Object} config - 配置对象
 * @returns {Promise<Object>} { allowed: boolean, currentCount: number, retryAfter: number }
 */
export async function checkUploadRateLimit(env, clientIP, config) {
    const key = `upload:rate:${clientIP}`;
    const now = Math.floor(Date.now() / 1000);

    try {
        const data = await env.RATE_LIMIT_KV.get(key, { type: 'json' });

        if (!data) {
            return {
                allowed: true,
                currentCount: 0,
                retryAfter: 0
            };
        }

        const { count, windowStart } = data;
        const windowEnd = windowStart + config.uploadRateWindow;

        if (now >= windowEnd) {
            return {
                allowed: true,
                currentCount: 0,
                retryAfter: 0
            };
        }

        if (count >= config.uploadRateLimit) {
            const retryAfter = windowEnd - now;
            return {
                allowed: false,
                currentCount: count,
                retryAfter: retryAfter
            };
        }

        return {
            allowed: true,
            currentCount: count,
            retryAfter: 0
        };

    } catch (error) {
        // 保守策略：KV 故障时拒绝上传（fail-closed），优于静默放行
        console.error('速率限制检查失败（KV 不可用，拒绝上传）：', error);
        return {
            allowed: false,
            currentCount: 0,
            retryAfter: 60
        };
    }
}

/**
 * 增加上传计数
 * @param {Object} env - Cloudflare Workers 环境变量
 * @param {string} clientIP - 客户端 IP 地址
 * @param {Object} config - 配置对象
 */
export async function incrementUploadCount(env, clientIP, config) {
    const key = `upload:rate:${clientIP}`;
    const now = Math.floor(Date.now() / 1000);

    try {
        const data = await env.RATE_LIMIT_KV.get(key, { type: 'json' });

        let newData;
        if (!data) {
            newData = {
                count: 1,
                windowStart: now
            };
        } else {
            const { count, windowStart } = data;
            const windowEnd = windowStart + config.uploadRateWindow;

            if (now >= windowEnd) {
                newData = {
                    count: 1,
                    windowStart: now
                };
            } else {
                newData = {
                    count: count + 1,
                    windowStart: windowStart
                };
            }
        }

        const ttl = config.uploadRateWindow + 60;
        await env.RATE_LIMIT_KV.put(key, JSON.stringify(newData), {
            expirationTtl: ttl
        });

    } catch (error) {
        console.error('速率限制计数失败：', error);
    }
}

/**
 * 重置指定 IP 的上传计数（管理功能）
 * @param {Object} env - Cloudflare Workers 环境变量
 * @param {string} clientIP - 客户端 IP 地址
 */
export async function resetUploadCount(env, clientIP) {
    const key = `upload:rate:${clientIP}`;
    try {
        await env.RATE_LIMIT_KV.delete(key);
        return { success: true };
    } catch (error) {
        console.error('重置速率限制失败：', error);
        return { success: false, error: error.message };
    }
}

/**
 * 获取指定 IP 的上传统计信息（管理功能）
 * @param {Object} env - Cloudflare Workers 环境变量
 * @param {string} clientIP - 客户端 IP 地址
 * @param {Object} config - 配置对象
 * @returns {Promise<Object>} 统计信息
 */
export async function getUploadStats(env, clientIP, config) {
    const key = `upload:rate:${clientIP}`;
    try {
        const data = await env.RATE_LIMIT_KV.get(key, { type: 'json' });
        if (!data) {
            return {
                count: 0,
                windowStart: null,
                windowEnd: null,
                remaining: config.uploadRateLimit
            };
        }

        const { count, windowStart } = data;
        const windowEnd = windowStart + config.uploadRateWindow;

        return {
            count,
            windowStart,
            windowEnd,
            remaining: Math.max(0, windowEnd - Math.floor(Date.now() / 1000)),
            limit: config.uploadRateLimit
        };
    } catch (error) {
        console.error('获取上传统计失败：', error);
        return null;
    }
}
