/**
 * 生成分享令牌（6位Base62格式）
 * Base62: 0-9, a-z, A-Z（62个字符）
 * 6位可以表示 62^6 = 56,800,235,584 种组合
 */
export function generateShareToken(fileId) {
    const BASE62_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

    const array = new Uint8Array(6);
    crypto.getRandomValues(array);

    let token = '';
    for (let i = 0; i < 6; i++) {
        token += BASE62_CHARS[array[i] % 62];
    }

    return token;
}

/**
 * 使用 SHA-256 + 盐值哈希密码
 * 格式：salt:hash（salt 为 16 字节随机十六进制，hash 为 SHA-256(salt + password)）
 * 注意：生产环境建议迁移到 bcrypt/argon2；当前方案使用随机盐值提供基本防护
 * @param {string} password - 明文密码
 * @param {string} [existingSalt] - 已有盐值（验证时使用），留空则生成新盐值
 * @returns {Promise<string>} - "salt:hash" 格式的哈希字符串
 */
export async function hashPassword(password, existingSalt = null) {
    if (!password) return null;

    const encoder = new TextEncoder();
    const salt = existingSalt || Array.from(crypto.getRandomValues(new Uint8Array(16)))
        .map(b => b.toString(16).padStart(2, '0')).join('');
    const data = encoder.encode(salt + password);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    return `${salt}:${hash}`;
}

/**
 * 验证密码是否匹配
 * @param {string} password - 明文密码
 * @param {string} storedHash - 存储的哈希（格式：salt:hash 或旧版纯哈希）
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, storedHash) {
    if (!password || !storedHash) return false;
    // 兼容旧版无盐哈希（直接 SHA-256）
    if (!storedHash.includes(':')) {
        const hash = await hashPasswordWithoutSalt(password);
        return hash === storedHash;
    }
    const [salt] = storedHash.split(':');
    const newHash = await hashPassword(password, salt);
    return newHash === storedHash;
}

/**
 * 无盐 SHA-256（向后兼容旧数据）
 */
async function hashPasswordWithoutSalt(password) {
    const encoder = new TextEncoder();
    const data = encoder.encode(password);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
