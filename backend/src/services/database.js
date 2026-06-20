/**
 * 数据库服务 - D1 操作封装
 */

/**
 * 初始化数据库表
 */
export async function initDatabase(env) {
    // 启用外键约束（D1/SQLite 默认关闭）
    await env.DB.prepare('PRAGMA foreign_keys = ON').run();

    try {
        await env.DB.prepare('SELECT COUNT(*) FROM files').first();
    } catch (tableError) {
        console.log('Database table not found, creating schema...');

        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS files (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                size INTEGER NOT NULL,
                type TEXT NOT NULL,
                uploadDate TEXT NOT NULL,
                downloadUrl TEXT NOT NULL
            )
        `).run();

        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS shares (
                token TEXT PRIMARY KEY,
                fileId TEXT NOT NULL,
                password TEXT,
                downloadLimit INTEGER,
                downloadCount INTEGER DEFAULT 0,
                createdAt TEXT NOT NULL,
                expiresAt TEXT,
                FOREIGN KEY (fileId) REFERENCES files(id) ON DELETE CASCADE
            )
        `).run();

        // 创建索引（优化排序和搜索性能）
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_files_name ON files(name)').run();
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_files_size ON files(size)').run();
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_files_uploadDate ON files(uploadDate)').run();
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_shares_fileId ON shares(fileId)').run();
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_shares_expiresAt ON shares(expiresAt)').run();

        console.log('Database tables and indexes created successfully');
    }
}

/**
 * 保存文件元数据
 */
export async function saveFileMetadata(env, metadata) {
    await env.DB.prepare(`
        INSERT INTO files (id, name, size, type, uploadDate, downloadUrl)
        VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
        metadata.id,
        metadata.name,
        metadata.size,
        metadata.type,
        metadata.uploadDate,
        metadata.downloadUrl
    ).run();
}

/**
 * 获取所有文件（仅用于管理功能，谨慎使用大数据量场景）
 * @deprecated 使用 getFilesPaginated 替代以控制内存占用
 */
export async function getAllFiles(env) {
    const { results } = await env.DB.prepare(`
        SELECT id, name, size, type, uploadDate, downloadUrl
        FROM files
        ORDER BY uploadDate DESC
    `).all();

    return results || [];
}

/**
 * 获取文件总数和总大小（聚合查询，O(1)）
 */
export async function getFilesStats(env) {
    const stats = await env.DB.prepare(
        'SELECT COALESCE(SUM(size), 0) as totalSize, COUNT(*) as fileCount FROM files'
    ).first();
    return {
        totalSize: stats.totalSize || 0,
        fileCount: stats.fileCount || 0
    };
}

/**
 * 获取文件（分页、搜索、排序）
 */
export async function getFilesPaginated(env, options = {}) {
    const {
        page = 1,
        pageSize = 10,
        search = '',
        sortBy = 'uploadDate',
        sortOrder = 'desc'
    } = options;

    const allowedSortFields = ['name', 'size', 'uploadDate'];
    const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'uploadDate';
    const order = sortOrder.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const searchCondition = search ? `WHERE name LIKE ?` : '';
    const searchParam = search ? `%${search}%` : null;

    let countQuery = `SELECT COUNT(*) as total FROM files ${searchCondition}`;
    const countStmt = env.DB.prepare(countQuery);
    const { total } = searchParam
        ? await countStmt.bind(searchParam).first()
        : await countStmt.first();

    const offset = (page - 1) * pageSize;
    let filesQuery = `
        SELECT id, name, size, type, uploadDate, downloadUrl
        FROM files
        ${searchCondition}
        ORDER BY ${sortField} ${order}
        LIMIT ? OFFSET ?
    `;

    const filesStmt = env.DB.prepare(filesQuery);
    const params = searchParam
        ? [searchParam, pageSize, offset]
        : [pageSize, offset];

    const { results } = await filesStmt.bind(...params).all();

    return {
        files: results || [],
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize)
    };
}

/**
 * 根据ID获取文件
 */
export async function getFileById(env, fileId) {
    return await env.DB.prepare(`
        SELECT * FROM files WHERE id = ?
    `).bind(fileId).first();
}

/**
 * 删除文件元数据
 */
export async function deleteFileMetadata(env, fileId) {
    await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(fileId).run();
}

/**
 * 创建分享记录
 */
export async function createShareRecord(env, shareData) {
    await env.DB.prepare(`
        INSERT INTO shares (token, fileId, password, downloadLimit, downloadCount, createdAt, expiresAt)
        VALUES (?, ?, ?, ?, 0, ?, ?)
    `).bind(
        shareData.token,
        shareData.fileId,
        shareData.password || null,
        shareData.downloadLimit || null,
        shareData.createdAt,
        shareData.expiresAt
    ).run();
}

/**
 * 获取分享记录
 */
export async function getShareRecord(env, token) {
    return await env.DB.prepare(`
        SELECT * FROM shares WHERE token = ?
    `).bind(token).first();
}

/**
 * 更新下载计数
 */
export async function incrementDownloadCount(env, token) {
    await env.DB.prepare(`
        UPDATE shares SET downloadCount = downloadCount + 1 WHERE token = ?
    `).bind(token).run();
}
