/**
 * 应用版本信息
 */
const APP_VERSION = '1.4.0';
const GITHUB_REPO_URL = 'https://github.com/qzov/pebble-drive';

/**
 * Cloudflare Turnstile 配置
 * 启用 Turnstile 人机验证保护
 * 配置方法：见 README 安全配置章节
 *
 * 注意：Turnstile 验证为必需的安全组件
 */
window.TURNSTILE_SITE_KEY = window.VITE_TURNSTILE_SITE_KEY || '';

/**
 * 分片上传类（极简 KV 版本）
 * 支持大文件上传（最大 5GB），每个分片最大 50MB
 * KV 操作：仅 3 次（初始化 1 PUT + 完成 1 GET + 1 DELETE）
 */
class ChunkedUploader {
    constructor(file, apiEndpoint, token, i18n) {
        this.file = file;
        this.apiEndpoint = apiEndpoint;
        this.token = token;
        this.i18n = i18n;
        this.CHUNK_SIZE = 10 * 1024 * 1024; // 10MB 分片（保守策略，适配 Workers 128MB 内存）
        this.totalChunks = Math.ceil(file.size / this.CHUNK_SIZE);
        this.uploadedParts = [];
        this.onProgress = null;
        this.canceled = false;
        this.currentXhr = null;
        this.uploadId = null;
        this.fileId = null;
    }

    /**
     * 取消上传
     */
    async cancel() {
        this.canceled = true;

        if (this.currentXhr) {
            this.currentXhr.abort();
        }

        if (this.uploadId && this.fileId) {
            try {
                const response = await fetch(`${this.apiEndpoint}/upload/abort`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${this.token}`
                    },
                    body: JSON.stringify({
                        uploadId: this.uploadId,
                        fileId: this.fileId
                    })
                });

                if (response.ok) {
                    console.log(`[分片上传] R2 资源已清理 - uploadId: ${this.uploadId}`);
                } else {
                    console.warn(`[分片上传] 清理失败，但上传已取消 - uploadId: ${this.uploadId}`);
                }
            } catch (error) {
                console.warn(`[分片上传] 无法连接到服务器清理资源: ${error.message}`);
            }
        }
    }

    /**
     * 开始上传
     */
    async upload() {
        try {
            console.log(`[${this.i18n.t('chunkedUploadStart')}] ${this.file.name} - ${(this.file.size / 1024 / 1024).toFixed(2)}MB, ${this.totalChunks} chunks`);
            const { uploadId, fileId } = await this.initUpload();

            this.uploadId = uploadId;
            this.fileId = fileId;

            for (let i = 0; i < this.totalChunks; i++) {
                if (this.canceled) {
                    throw new Error(this.i18n.t('uploadCanceled') || '上传已取消');
                }

                const chunk = this.getChunk(i);
                const { etag, partNumber } = await this.uploadChunk(
                    chunk, uploadId, fileId, i + 1
                );

                this.uploadedParts.push({ partNumber, etag });

                this.saveProgress(uploadId, fileId);

                const progress = ((i + 1) / this.totalChunks * 100).toFixed(1);
                if (this.onProgress) {
                    this.onProgress({
                        uploaded: i + 1,
                        total: this.totalChunks,
                        percent: progress
                    });
                }

                console.log(`[${this.i18n.t('chunkedUploadProgress')}] ${i + 1}/${this.totalChunks} (${progress}%)`);
            }

            console.log(`[${this.i18n.t('chunkedUploadMerging')}]`);
            const result = await this.completeUpload(uploadId, fileId, this.uploadedParts);

            this.clearProgress(uploadId);

            console.log(`[${this.i18n.t('chunkedUploadSuccess')}] ${fileId}`);
            return result;

        } catch (error) {
            console.error(`[${this.i18n.t('chunkedUploadFailed')}]`, error);
            throw error;
        }
    }

    /**
     * 获取指定索引的分片
     */
    getChunk(index) {
        const start = index * this.CHUNK_SIZE;
        const end = Math.min(start + this.CHUNK_SIZE, this.file.size);
        return this.file.slice(start, end);
    }

    /**
     * 初始化分片上传
     */
    async initUpload() {
        const response = await fetch(`${this.apiEndpoint}/upload/init`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.token}`
            },
            body: JSON.stringify({
                fileName: this.file.name,
                fileSize: this.file.size,
                fileType: this.file.type,
                totalChunks: this.totalChunks
            })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || this.i18n.t('chunkedInitFailed'));
        }

        return response.json();
    }

    /**
     * 上传单个分片（使用 XMLHttpRequest 以支持取消）
     */
    async uploadChunk(chunk, uploadId, fileId, partNumber) {
        return new Promise((resolve, reject) => {
            const formData = new FormData();
            formData.append('chunk', chunk);
            formData.append('uploadId', uploadId);
            formData.append('fileId', fileId);
            formData.append('partNumber', partNumber);

            const xhr = new XMLHttpRequest();
            this.currentXhr = xhr;

            xhr.open('POST', `${this.apiEndpoint}/upload/chunk`);
            xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);

            xhr.onload = () => {
                this.currentXhr = null;
                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const result = JSON.parse(xhr.responseText);
                        resolve(result);
                    } catch (error) {
                        reject(new Error(this.i18n.t('chunkedPartFailed').replace('{partNumber}', partNumber)));
                    }
                } else {
                    reject(new Error(this.i18n.t('chunkedPartFailed').replace('{partNumber}', partNumber)));
                }
            };

            xhr.onerror = () => {
                this.currentXhr = null;
                reject(new Error(this.i18n.t('chunkedPartFailed').replace('{partNumber}', partNumber)));
            };

            xhr.onabort = () => {
                this.currentXhr = null;
                reject(new Error(this.i18n.t('uploadCanceled') || '上传已取消'));
            };

            xhr.send(formData);
        });
    }

    /**
     * 完成分片上传
     */
    async completeUpload(uploadId, fileId, parts) {
        const response = await fetch(`${this.apiEndpoint}/upload/complete`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.token}`
            },
            body: JSON.stringify({ uploadId, fileId, parts })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || this.i18n.t('chunkedCompleteFailed'));
        }

        return response.json();
    }

    /**
     * 保存上传进度到 localStorage（断点续传）
     */
    saveProgress(uploadId, fileId) {
        try {
            localStorage.setItem(`upload:${uploadId}`, JSON.stringify({
                fileId,
                fileName: this.file.name,
                fileSize: this.file.size,
                uploadedParts: this.uploadedParts,
                lastUpdate: Date.now()
            }));
        } catch (e) {
            console.warn('无法保存上传进度:', e);
        }
    }

    /**
     * 清理上传进度
     */
    clearProgress(uploadId) {
        try {
            localStorage.removeItem(`upload:${uploadId}`);
        } catch (e) {
            console.warn('无法清理上传进度:', e);
        }
    }
}

/**
 * 主题管理类
 */
class ThemeManager {
    constructor() {
        this.theme = this.getTheme();
        this.applyTheme(this.theme);
        this.setupSystemThemeListener();
    }

    /**
     * 从 localStorage 获取主题，若未设置则自动检测系统主题
     */
    getTheme() {
        const savedTheme = localStorage.getItem('pebbledrive_theme');

        if (savedTheme) {
            return savedTheme;
        }

        if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
            return 'dark';
        }

        return 'light';
    }

    /**
     * 监听系统主题变化
     */
    setupSystemThemeListener() {
        if (!window.matchMedia) return;

        const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

        mediaQuery.addEventListener('change', (e) => {
            const savedTheme = localStorage.getItem('pebbledrive_theme');
            if (!savedTheme) {
                const newTheme = e.matches ? 'dark' : 'light';
                this.theme = newTheme;
                this.applyTheme(newTheme);
                console.log(`系统主题已切换为 ${newTheme} 模式`);
            }
        });
    }

    /**
     * 保存主题到 localStorage
     */
    setTheme(theme) {
        localStorage.setItem('pebbledrive_theme', theme);
        this.theme = theme;
    }

    /**
     * 应用主题
     */
    applyTheme(theme) {
        if (theme === 'dark') {
            document.documentElement.classList.add('dark');
            document.getElementById('hljs-light')?.setAttribute('disabled', 'disabled');
            document.getElementById('hljs-dark')?.removeAttribute('disabled');
            this.updateThemeColor('#111827'); // dark:bg-gray-900
        } else {
            document.documentElement.classList.remove('dark');
            document.getElementById('hljs-dark')?.setAttribute('disabled', 'disabled');
            document.getElementById('hljs-light')?.removeAttribute('disabled');
            this.updateThemeColor('#f9fafb'); // bg-gray-50
        }
        setTimeout(() => this.updateThemeIcon(theme), 0);
    }

    /**
     * 动态更新 theme-color（移动端浏览器主题色）
     */
    updateThemeColor(color) {
        const metaThemeColor = document.querySelector('meta[name="theme-color"]');
        if (metaThemeColor) {
            metaThemeColor.setAttribute('content', color);
        }
    }

    /**
     * 更新主题图标
     */
    updateThemeIcon(theme) {
        const darkIcon = document.querySelector('#themeToggle .dark-icon');
        const lightIcon = document.querySelector('#themeToggle .light-icon');

        if (darkIcon && lightIcon) {
            if (theme === 'dark') {
                darkIcon.classList.add('hidden');
                lightIcon.classList.remove('hidden');
            } else {
                darkIcon.classList.remove('hidden');
                lightIcon.classList.add('hidden');
            }
        }

        const drawerDarkIcon = document.querySelector('#drawerTheme .dark-icon');
        const drawerLightIcon = document.querySelector('#drawerTheme .light-icon');

        if (drawerDarkIcon && drawerLightIcon) {
            if (theme === 'dark') {
                drawerDarkIcon.classList.add('hidden');
                drawerLightIcon.classList.remove('hidden');
            } else {
                drawerDarkIcon.classList.remove('hidden');
                drawerLightIcon.classList.add('hidden');
            }
        }
    }

    /**
     * 切换主题
     */
    toggle() {
        const newTheme = this.theme === 'light' ? 'dark' : 'light';
        this.setTheme(newTheme);
        this.applyTheme(newTheme);
    }
}

/**
 * 国际化管理类
 */
class I18nManager {
    constructor() {
        this.lang = this.getLang();
        this.translations = {
            zh: {
                appTitle: 'PebbleDrive',
                appSubtitle: '轻量级云存储',
                accessPassword: '访问密码',
                passwordPlaceholder: '请输入访问密码',
                loginBtn: '登录',
                loginError: '密码错误',

                myFiles: '我的文件',
                upload: '上传文件',
                storageInfo: '存储详情',
                uploadArea: '点击或拖拽',
                uploadHint: '最大 100MB',
                searchPlaceholder: '搜索...',
                sortByName: '名称',
                sortBySize: '大小',
                sortByDate: '日期',

                fileName: '文件名',
                fileSize: '大小',
                uploadTime: '上传时间',
                actions: '操作',
                preview: '文件预览',
                download: '下载',
                share: '分享',
                delete: '删除',

                shareSettings: '分享设置',
                advancedShareSettings: '高级分享设置',
                enablePassword: '启用密码保护',
                sharePassword: '分享密码',
                passwordPlaceholderShare: '请输入6位数字密码',
                enableDownloadLimit: '启用下载次数限制',
                downloadLimit: '下载次数',
                enableExpiry: '启用有效期限制',
                expiryDays: '有效期（天）',
                createShareLink: '创建分享链接',
                generateShareLink: '生成分享链接',
                shareSuccess: '分享链接已创建',
                copyLink: '复制链接',
                cancel: '取消',
                close: '关闭',
                shareLink: '分享链接',
                copyLinkManually: '自动复制失败，请手动复制以下链接',
                shareLinkCopied: '分享链接已复制到剪贴板',
                linkCopied: '链接已复制',
                setExpiry: '设置过期时间',
                limitDownloads: '限制下载次数',
                setPassword: '设置访问密码',
                enterPassword: '输入访问密码',
                downloadLimitPlaceholder: '下载次数限制',
                oneHour: '1 小时',
                oneDay: '1 天',
                sevenDays: '7 天',
                thirtyDays: '30 天',
                permanent: '永久',
                noLimit: '不限',
                expiryTime: '有效期',
                downloadTimes: '下载次数',
                accessPassword: '访问密码（可选）',
                optional: '可选',
                times: '次',
                passwordMustBeAlphanumeric: '密码只能包含数字和字母',
                linkType: '链接类型',
                standardLink: '标准链接',
                shortLink: '短链接',
                shortLinkNotConfigured: '短链接未配置',

                totalUsed: '已使用',
                totalQuota: '总容量',
                usagePercentage: '使用率',
                fileCount: '文件数',
                unlimited: '无限制',

                uploadSuccess: '上传成功',
                uploadFailed: '上传失败',
                uploadCanceled: '上传已取消',
                cancelUpload: '取消上传',
                deleteConfirm: '确定要删除这个文件吗？',
                deleteSuccess: '删除成功',
                deleteFailed: '删除失败',
                copy: '复制',
                copySuccess: '已复制到剪贴板',
                copyFailed: '复制失败',
                refreshSuccess: '文件列表已刷新',

                fileTypeNotAllowed: '以下文件类型不允许上传：',
                fileSizeExceeded: '以下文件超过大小限制：',
                fileInfo: '（{size}，超过限制 {maxSize}）',
                noFilesSelected: '未选择任何文件',
                uploadConfigLoaded: '上传配置已加载',
                maxFileSize: '最大文件大小',
                blockedTypes: '禁止上传',
                rateLimit: '上传限制',
                perHour: '次/小时',

                closePreview: '关闭预览',
                svgRendered: 'SVG 渲染效果',
                svgSource: 'SVG 源代码',
                selectFileToPreview: '选择文件查看预览',
                supportedFormats: '支持图片、PDF、Markdown、代码等格式',
                fileType: '类型：',
                fileSize: '大小：',
                uploadDate: '上传时间：',
                svgVectorImage: 'SVG 矢量图',
                imageFile: '图片文件',
                pdfDocument: 'PDF 文档',
                markdownFile: 'Markdown 文件',
                codeFile: '代码文件',
                textFile: '文本文件',
                unknownFile: '未知文件',

                logout: '登出',
                refresh: '刷新文件列表',
                themeToggle: '切换主题',
                langToggle: '切换语言',
                downloadFile: '下载文件',
                shareFileBtn: '分享文件',
                noPreviewAvailable: '此文件类型不支持在线预览',
                loading: '加载中...',

                cannotLoadSvg: '无法加载 SVG 代码',
                cannotLoadMarkdown: '无法加载 Markdown 内容',
                cannotLoadCode: '无法加载代码内容',
                cannotLoadText: '无法加载文本内容',

                downloading: '正在下载',
                downloadSuccess: '下载成功',
                downloadFailed: '下载失败',
                deleteConfirm: '确定要删除这个文件吗？',
                deleted: '已删除',
                deleteFailed: '删除失败',
                uploadSuccess: '上传成功',
                uploadFailed: '上传失败',

                emptyState: '暂无文件，拖拽或选择文件开始上传',
                noSearchResults: '没有找到匹配的文件',

                showingFiles: '显示',
                totalFiles: '共',
                files: '个文件',
                previousPage: '上一页',
                nextPage: '下一页',

                loggingIn: '登录中...',
                loginBlocked: '登录已锁定，请 {seconds} 秒后重试',
                loginBlockedInitial: '密码错误次数过多，已锁定 {seconds} 秒',
                remainingAttempts: '剩余尝试次数',

                chunkedUploadStart: '开始上传',
                chunkedUploadProgress: '进度',
                chunkedUploadMerging: '所有分片上传完成，开始合并...',
                chunkedUploadSuccess: '上传成功',
                chunkedUploadFailed: '上传失败',
                chunkedUploadUsing: '文件大小：{size}MB，使用分片上传',
                chunkedInitFailed: '初始化失败',
                chunkedPartFailed: '分片 {partNumber} 上传失败',
                chunkedCompleteFailed: '完成上传失败',

                uploadProgressTitle: '上传进度'
            },
            en: {
                // Login screen
                appTitle: 'PebbleDrive',
                appSubtitle: 'Lightweight Cloud Storage',
                accessPassword: 'Access Password',
                passwordPlaceholder: 'Enter access password',
                loginBtn: 'Login',
                loginError: 'Incorrect password',

                // Main interface
                myFiles: 'My Files',
                upload: 'Upload File',
                storageInfo: 'Storage Info',
                uploadArea: 'Click or Drag',
                uploadHint: 'Max 100MB',
                searchPlaceholder: 'Search...',
                sortByName: 'Name',
                sortBySize: 'Size',
                sortByDate: 'Date',

                // File operations
                fileName: 'File Name',
                fileSize: 'Size',
                uploadTime: 'Upload Time',
                actions: 'Actions',
                preview: 'File Preview',
                download: 'Download',
                share: 'Share',
                delete: 'Delete',

                // Share settings
                shareSettings: 'Share Settings',
                advancedShareSettings: 'Advanced Share Settings',
                enablePassword: 'Enable Password Protection',
                sharePassword: 'Share Password',
                passwordPlaceholderShare: 'Enter 6-digit password',
                enableDownloadLimit: 'Enable Download Limit',
                downloadLimit: 'Download Limit',
                enableExpiry: 'Enable Expiry',
                expiryDays: 'Expiry (Days)',
                createShareLink: 'Create Share Link',
                generateShareLink: 'Generate Share Link',
                shareSuccess: 'Share link created',
                copyLink: 'Copy Link',
                cancel: 'Cancel',
                close: 'Close',
                shareLink: 'Share Link',
                copyLinkManually: 'Auto copy failed, please copy the link manually',
                shareLinkCopied: 'Share link copied to clipboard',
                linkCopied: 'Link copied',
                setExpiry: 'Set expiry time',
                limitDownloads: 'Limit downloads',
                setPassword: 'Set access password',
                enterPassword: 'Enter access password',
                downloadLimitPlaceholder: 'Download limit',
                oneHour: '1 Hour',
                oneDay: '1 Day',
                sevenDays: '7 Days',
                thirtyDays: '30 Days',
                permanent: 'Permanent',
                noLimit: 'No Limit',
                expiryTime: 'Expiry Time',
                downloadTimes: 'Download Times',
                accessPassword: 'Access Password (Optional)',
                optional: 'Optional',
                times: 'times',
                passwordMustBeAlphanumeric: 'Password must be alphanumeric',
                linkType: 'Link Type',
                standardLink: 'Standard Link',
                shortLink: 'Short Link',
                shortLinkNotConfigured: 'Short link not configured',

                // Storage info
                totalUsed: 'Used',
                totalQuota: 'Total',
                usagePercentage: 'Usage',
                fileCount: 'Files',
                unlimited: 'Unlimited',

                // Messages
                uploadSuccess: 'Upload successful',
                uploadFailed: 'Upload failed',
                uploadCanceled: 'Upload canceled',
                cancelUpload: 'Cancel upload',
                deleteConfirm: 'Are you sure you want to delete this file?',
                deleteSuccess: 'Deleted successfully',
                deleteFailed: 'Delete failed',
                copy: 'Copy',
                copySuccess: 'Copied to clipboard',
                copyFailed: 'Copy failed',
                refreshSuccess: 'File list refreshed',

                // Upload limits (new)
                fileTypeNotAllowed: 'The following file types are not allowed:',
                fileSizeExceeded: 'The following files exceed the size limit:',
                fileInfo: '({size}, exceeds limit {maxSize})',
                noFilesSelected: 'No files selected',
                uploadConfigLoaded: 'Upload configuration loaded',
                maxFileSize: 'Max file size',
                blockedTypes: 'Blocked types',
                rateLimit: 'Upload limit',
                perHour: 'times/hour',

                // File preview
                closePreview: 'Close Preview',
                svgRendered: 'SVG Rendered',
                svgSource: 'SVG Source Code',
                selectFileToPreview: 'Select a file to preview',
                supportedFormats: 'Supports images, PDF, Markdown, code and more',
                fileType: 'Type:',
                fileSize: 'Size:',
                uploadDate: 'Upload Time:',
                svgVectorImage: 'SVG Vector Image',
                imageFile: 'Image File',
                pdfDocument: 'PDF Document',
                markdownFile: 'Markdown File',
                codeFile: 'Code File',
                textFile: 'Text File',
                unknownFile: 'Unknown File',

                // Buttons
                logout: 'Logout',
                refresh: 'Refresh file list',
                themeToggle: 'Toggle theme',
                langToggle: 'Switch language',
                downloadFile: 'Download File',
                shareFileBtn: 'Share File',
                noPreviewAvailable: 'This file type does not support online preview',
                loading: 'Loading...',

                // Error messages
                cannotLoadSvg: 'Cannot load SVG code',
                cannotLoadMarkdown: 'Cannot load Markdown content',
                cannotLoadCode: 'Cannot load code content',
                cannotLoadText: 'Cannot load text content',

                // Operation messages
                downloading: 'Downloading',
                downloadSuccess: 'Download successful',
                downloadFailed: 'Download failed',
                deleteConfirm: 'Are you sure you want to delete this file?',
                deleted: 'Deleted',
                deleteFailed: 'Delete failed',
                uploadSuccess: 'Upload successful',
                uploadFailed: 'Upload failed',

                // Empty state
                emptyState: 'No files yet, drag or select files to upload',
                noSearchResults: 'No matching files found',

                // Pagination
                showingFiles: 'Showing',
                totalFiles: 'of',
                files: 'files',
                previousPage: 'Previous',
                nextPage: 'Next',

                // Login Security
                loggingIn: 'Logging in...',
                loginBlocked: 'Login locked, please try again in {seconds} seconds',
                loginBlockedInitial: 'Too many failed attempts, locked for {seconds} seconds',
                remainingAttempts: 'Remaining attempts',

                // Chunked Upload
                chunkedUploadStart: 'Upload started',
                chunkedUploadProgress: 'Progress',
                chunkedUploadMerging: 'All chunks uploaded, merging...',
                chunkedUploadSuccess: 'Upload successful',
                chunkedUploadFailed: 'Upload failed',
                chunkedUploadUsing: 'File size: {size}MB, using chunked upload',
                chunkedInitFailed: 'Initialization failed',
                chunkedPartFailed: 'Chunk {partNumber} upload failed',
                chunkedCompleteFailed: 'Failed to complete upload',

                uploadProgressTitle: 'Upload Progress'
            }
        };
        setTimeout(() => this.applyLanguage(this.lang), 0);
    }

    /**
     * 从 localStorage 获取语言
     */
    getLang() {
        return localStorage.getItem('pebbledrive_lang') || 'zh';
    }

    /**
     * 保存语言到 localStorage
     */
    setLang(lang) {
        localStorage.setItem('pebbledrive_lang', lang);
        this.lang = lang;
    }

    /**
     * 获取翻译文本
     */
    t(key) {
        return this.translations[this.lang][key] || key;
    }

    /**
     * 应用语言
     */
    applyLanguage(lang) {
        document.querySelectorAll('[data-i18n]').forEach(el => {
            const key = el.getAttribute('data-i18n');
            el.textContent = this.t(key);
        });

        document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
            const key = el.getAttribute('data-i18n-placeholder');
            el.placeholder = this.t(key);
        });

        document.querySelectorAll('[data-i18n-title]').forEach(el => {
            const key = el.getAttribute('data-i18n-title');
            el.title = this.t(key);
        });
    }

    /**
     * 切换语言
     */
    toggle() {
        const newLang = this.lang === 'zh' ? 'en' : 'zh';
        this.setLang(newLang);
        this.applyLanguage(newLang);
    }
}

/**
 * 认证管理类
 */
class AuthManager {
    constructor(apiEndpoint) {
        this.apiEndpoint = apiEndpoint;
        this.token = this.getToken();
    }

    /**
     * 从 localStorage 获取 token
     */
    getToken() {
        return localStorage.getItem('pebbledrive_token');
    }

    /**
     * 保存 token 到 localStorage
     */
    setToken(token) {
        localStorage.setItem('pebbledrive_token', token);
        this.token = token;
    }

    /**
     * 删除 token
     */
    removeToken() {
        localStorage.removeItem('pebbledrive_token');
        this.token = null;
    }

    /**
     * 检查是否已登录
     */
    isAuthenticated() {
        return !!this.token;
    }

    /**
     * 登录
     * 需要 Turnstile 验证
     */
    async login(password) {
        if (!window.TURNSTILE_SITE_KEY) {
            throw new Error('Turnstile验证未配置，请联系管理员');
        }

        const turnstileToken = this.getTurnstileToken();
        if (!turnstileToken) {
            throw new Error('请完成人机验证后重试');
        }

        const response = await fetch(`${this.apiEndpoint}/login`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ password, turnstileToken })
        });

        const text = await response.text();
        let data;

        try {
            data = text ? JSON.parse(text) : {};
        } catch (e) {
            throw new Error('服务器返回了无效的响应');
        }

        if (!response.ok) {
            throw new Error(data.message || '登录失败');
        }

        this.setToken(data.token);
        return data;
    }

    /**
     * 登出
     */
    logout() {
        this.removeToken();
    }

    /**
     * 获取认证 headers
     */
    getAuthHeaders() {
        if (!this.token) {
            return {};
        }
        return {
            'Authorization': `Bearer ${this.token}`
        };
    }
}

class PebbleDrive {
    constructor() {
        this.files = [];
        this.selectedFileId = null;
        this.activeUploads = new Map();

        this.uploadConfig = {
            maxFileSizeMB: 100,
            maxFileSizeBytes: 100 * 1024 * 1024,
            storageQuotaGB: 10,
            blockedExtensions: ['.exe', '.sh', '.bat', '.cmd'],
            uploadRateLimit: 50,
            uploadRateWindow: 3600,
            hints: {
                maxFileSize: '最大文件大小：100MB',
                blockedTypes: '禁止上传：.exe, .sh, .bat, .cmd',
                rateLimit: '上传限制：50 次/60 分钟'
            }
        };

        this.pagination = {
            currentPage: 1,
            pageSize: 10,
            total: 0,
            totalPages: 0
        };

        this.searchTerm = '';
        this.sortBy = 'uploadDate';
        this.sortOrder = 'desc';

        const storedShortLinkStatus = localStorage.getItem('pebbledrive_short_link_available');
        this.shortLinkAvailable = storedShortLinkStatus === null ? true : storedShortLinkStatus === 'true';

        // this.loginAttempts = 0;
        // this.loginBlockedUntil = 0;
        // this.maxLoginAttempts = 3;

        // Turnstile Widget ID
        this.turnstileWidgetId = null;

        // Use environment variable or fallback to relative path
        const apiBase = (typeof window !== 'undefined' && window.ENV_API_BASE_URL)
            ? window.ENV_API_BASE_URL
            : '';
        this.apiEndpoint = apiBase + '/api';

        this.theme = new ThemeManager();

        this.i18n = new I18nManager();

        this.auth = new AuthManager(this.apiEndpoint);

        this.init();
    }

    init() {
        this.setupVersionLinks();

        if (!this.auth.isAuthenticated()) {
            this.showLoginScreen();
        } else {
            this.showAppScreen();
        }
    }

    /**
     * 设置版本号链接
     */
    setupVersionLinks() {
        const loginVersionLink = document.getElementById('loginVersionLink');
        const appVersionLink = document.getElementById('appVersionLink');

        if (loginVersionLink) {
            loginVersionLink.href = GITHUB_REPO_URL;
            loginVersionLink.textContent = `v${APP_VERSION}`;
        }

        if (appVersionLink) {
            appVersionLink.href = GITHUB_REPO_URL;
            appVersionLink.textContent = `v${APP_VERSION}`;
        }
    }

    /**
     * 显示登录界面
     */
    showLoginScreen() {
        document.getElementById('loginScreen').style.display = 'flex';
        document.getElementById('appScreen').style.display = 'none';
        this.setupLoginEventListeners();
        this.initTurnstile();
    }

    /**
     * 初始化 Turnstile
     * 需要 Turnstile 配置和加载
     */
    initTurnstile() {
        if (!window.TURNSTILE_SITE_KEY) {
            console.error('Turnstile未配置，无法初始化验证组件');
            const loginError = document.getElementById('loginError');
            const loginErrorText = document.getElementById('loginErrorText');
            if (loginError && loginErrorText) {
                loginErrorText.textContent = 'Turnstile验证未配置，请联系管理员';
                loginError.classList.remove('hidden');
            }
            return;
        }

        if (this.turnstileWidgetId !== null && window.turnstile) {
            try {
                window.turnstile.reset(this.turnstileWidgetId);
                console.log('Turnstile组件已重置');
                return;
            } catch (error) {
                console.error('Turnstile重置失败，将重新创建:', error);
                this.turnstileWidgetId = null;
            }
        }

        const waitForTurnstile = () => {
            if (!window.turnstile) {
                console.log('等待 Turnstile 脚本加载...');
                setTimeout(waitForTurnstile, 100);
                return;
            }

            this.renderTurnstile();
        };

        waitForTurnstile();
    }

    /**
     * 渲染 Turnstile 组件
     */
    renderTurnstile() {
        const container = document.getElementById('turnstile-container');
        if (!container) {
            console.error('Turnstile容器未找到');
            return;
        }

        container.innerHTML = '';

        container.classList.remove('hidden');

        requestAnimationFrame(() => {
            setTimeout(() => {
                try {
                    const langMap = {
                        'zh': 'zh-CN',
                        'en': 'en',
                        'ja': 'ja'
                    };
                    const currentLang = this.i18n ? this.i18n.lang : 'zh';
                    const turnstileLang = langMap[currentLang] || 'auto';

                    const loginForm = document.getElementById('loginForm');
                    const formWidth = loginForm ? loginForm.offsetWidth : 0;
                    const containerWidth = container.offsetWidth;
                    const viewportWidth = window.innerWidth;

                    console.log(`视口宽度: ${viewportWidth}px, 表单宽度: ${formWidth}px, 容器宽度: ${containerWidth}px`);

                    let turnstileSize;
                    let needScale = false;

                    if (containerWidth >= 300) {
                        turnstileSize = 'flexible';
                        console.log(`容器宽度 ${containerWidth}px >= 300px，使用 flexible 模式`);
                    } else {
                        turnstileSize = 'normal';
                        needScale = true;
                        const scale = containerWidth / 300;
                        console.log(`容器宽度 ${containerWidth}px < 300px，使用 normal 模式 + 缩放 ${scale.toFixed(2)}`);
                        container.dataset.scale = scale.toFixed(3);
                    }

                    console.log(`选择 Turnstile 尺寸: ${turnstileSize}`);

                    container.style.display = 'block';

                    this.turnstileWidgetId = window.turnstile.render('#turnstile-container', {
                        sitekey: window.TURNSTILE_SITE_KEY,
                        theme: this.theme.theme === 'dark' ? 'dark' : 'light',
                        language: turnstileLang,
                        size: turnstileSize
                    });

                    console.log('Turnstile组件初始化成功, widgetId:', this.turnstileWidgetId);

                    if (needScale && container.dataset.scale) {
                        setTimeout(() => {
                            const turnstileWidget = container.querySelector('div');
                            if (turnstileWidget) {
                                const scale = parseFloat(container.dataset.scale);
                                turnstileWidget.style.transform = `scale(${scale})`;
                                turnstileWidget.style.transformOrigin = '0 0';
                                const originalHeight = 65;
                                container.style.height = `${originalHeight * scale}px`;
                                console.log(`已应用缩放 ${scale}，容器高度调整为 ${originalHeight * scale}px`);
                            }
                        }, 100);
                    }
                } catch (error) {
                    console.error('Turnstile组件初始化失败:', error);
                    const loginError = document.getElementById('loginError');
                    const loginErrorText = document.getElementById('loginErrorText');
                    if (loginError && loginErrorText) {
                        loginErrorText.textContent = 'Turnstile验证组件初始化失败，请刷新页面重试';
                        loginError.classList.remove('hidden');
                    }
                }
            }, 50);
        });
    }

    /**
     * 获取 Turnstile token
     * 需要 Turnstile 验证
     */
    getTurnstileToken() {
        if (!window.TURNSTILE_SITE_KEY) {
            throw new Error('Turnstile验证未配置，请联系管理员');
        }

        if (!window.turnstile) {
            throw new Error('Turnstile验证组件未加载，请刷新页面重试');
        }

        if (this.turnstileWidgetId === null) {
            throw new Error('Turnstile验证组件未初始化，请刷新页面重试');
        }

        const token = window.turnstile.getResponse(this.turnstileWidgetId);
        if (!token) {
            throw new Error('请完成人机验证后重试');
        }

        return token;
    }

    /**
     * 重置 Turnstile
     */
    resetTurnstile() {
        if (!window.turnstile || this.turnstileWidgetId === null) {
            return;
        }
        window.turnstile.reset(this.turnstileWidgetId);
    }

    /**
     * 显示主应用界面
     */
    async showAppScreen() {
        document.getElementById('loginScreen').style.display = 'none';
        document.getElementById('appScreen').style.display = 'flex';

        await this.loadUploadConfig();

        this.setupEventListeners();
        this.loadFiles();
        this.updateStorageInfo();
        this.setupMobilePreview();
        this.setupDrawerMenu();
    }

    /**
     * 设置登录界面事件监听器
     */
    setupLoginEventListeners() {
        const loginForm = document.getElementById('loginForm');
        const loginBtn = document.getElementById('loginBtn');
        const loginBtnText = document.getElementById('loginBtnText');
        const loginError = document.getElementById('loginError');
        const loginErrorText = document.getElementById('loginErrorText');

        loginForm.onsubmit = async (e) => {
            e.preventDefault();

            const passwordInput = document.getElementById('loginPassword');
            const password = passwordInput.value;

            loginBtn.disabled = true;
            loginBtnText.textContent = this.i18n.t('loggingIn');
            loginError.classList.add('hidden');

            try {
                const turnstileToken = this.getTurnstileToken();

                const response = await fetch(`${this.apiEndpoint}/login`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        password,
                        turnstileToken
                    })
                });

                const data = await response.json();

                if (!response.ok) {
                    if (response.status === 429 || response.status === 423) {
                        const seconds = data.remainingSeconds || 0;
                        loginErrorText.textContent = data.message || `请 ${seconds} 秒后重试`;
                    } else {
                        loginErrorText.textContent = data.message || '登录失败';
                    }
                    loginError.classList.remove('hidden');

                    this.resetTurnstile();

                    passwordInput.value = '';
                    passwordInput.focus();
                    return;
                }

                this.auth.setToken(data.token);
                this.showAppScreen();

            } catch (error) {
                console.error('Login error:', error);
                loginErrorText.textContent = '登录失败，请稍后重试';
                loginError.classList.remove('hidden');

                this.resetTurnstile();

                passwordInput.value = '';
                passwordInput.focus();
            } finally {
                loginBtn.disabled = false;
                loginBtnText.textContent = this.i18n.t('loginBtn');
            }
        };
    }

    setupEventListeners() {
        const dragArea = document.getElementById('dragArea');
        const fileInput = document.getElementById('fileInput');
        const refreshBtn = document.getElementById('refreshBtn');
        const logoutBtn = document.getElementById('logoutBtn');
        const searchInput = document.getElementById('searchInput');
        const sortBy = document.getElementById('sortBy');
        const fileModal = document.getElementById('fileModal');
        const closeModal = document.getElementById('closeModal');
        const themeToggle = document.getElementById('themeToggle');
        const langToggle = document.getElementById('langToggle');

        dragArea.addEventListener('dragover', this.handleDragOver.bind(this));
        dragArea.addEventListener('dragleave', this.handleDragLeave.bind(this));
        dragArea.addEventListener('drop', this.handleDrop.bind(this));

        dragArea.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', this.handleFileSelect.bind(this));

        refreshBtn.addEventListener('click', async () => {
            await this.loadUploadConfig();
            this.loadFiles();
            this.updateStorageInfo();
            this.showToast(this.i18n.t('refreshSuccess'), 'success');
        });

        logoutBtn.addEventListener('click', () => {
            this.auth.logout();
            const passwordInput = document.getElementById('loginPassword');
            if (passwordInput) {
                passwordInput.value = '';
            }
            this.showLoginScreen();

            if (window.TURNSTILE_SITE_KEY) {
                setTimeout(() => {
                    this.initTurnstile();
                }, 100);
            }
        });

        if (themeToggle) {
            themeToggle.addEventListener('click', () => {
                this.theme.toggle();
                if (!this.auth.isAuthenticated() && this.turnstileWidgetId !== null) {
                    this.initTurnstile();
                }
            });
        }

        if (langToggle) {
            langToggle.addEventListener('click', () => {
                this.i18n.toggle();
                this.filterFiles();
                this.updateUploadHints();
                this.updateUploadProgressTitles();
                if (this.selectedFileId) {
                    this.showFilePreview(this.selectedFileId);
                }
                if (!this.auth.isAuthenticated() && this.turnstileWidgetId !== null) {
                    this.initTurnstile();
                }
            });
        }

        searchInput.addEventListener('input', this.debounce(this.filterFiles.bind(this), 300));
        sortBy.addEventListener('change', this.sortFiles.bind(this));

        const fileList = document.getElementById('fileList');
        if (fileList) {
            fileList.addEventListener('click', (e) => {
                const fileItem = e.target.closest('.file-item');

                if (fileItem) {
                    const fileId = fileItem.getAttribute('data-file-id');
                    this.selectFile(fileId);
                } else {
                    if (this.selectedFileId) {
                        this.selectedFileId = null;
                        this.clearPreview();
                        this.updateFileHighlight();
                    }
                }
            });
        }

        closeModal.addEventListener('click', () => this.hideModal());
        fileModal.addEventListener('click', (e) => {
            if (e.target === fileModal) this.hideModal();
        });
    }

    /**
     * 获取带认证的文件 Blob URL
     * 用于 img、iframe 等无法设置 header 的标签
     */
    async getAuthenticatedBlobUrl(fileId) {
        try {
            const response = await fetch(`${this.apiEndpoint}/download?id=${fileId}`, {
                headers: {
                    ...this.auth.getAuthHeaders()
                }
            });

            if (!response.ok) {
                throw new Error('下载失败');
            }

            const blob = await response.blob();
            return URL.createObjectURL(blob);
        } catch (error) {
            console.error('Get blob URL error:', error);
            return null;
        }
    }

    /**
     * 加载上传限制配置（从后端获取）
     */
    async loadUploadConfig() {
        try {
            const response = await fetch(`${this.apiEndpoint}/config/limits`);

            if (response.ok) {
                const config = await response.json();
                this.uploadConfig = config;
                console.log('上传配置已加载：', config);

                this.updateUploadHints();
            } else {
                console.warn('加载配置失败，使用默认配置');
            }
        } catch (error) {
            console.error('加载配置错误：', error);
        }
    }

    /**
     * 更新上传区域的提示信息（支持多语言）
     */
    updateUploadHints() {
        const dragArea = document.getElementById('dragArea');
        if (!dragArea) return;

        const hint = dragArea.querySelector('[data-i18n="uploadHint"]');
        if (hint) {
            const maxSizeMB = this.uploadConfig.maxFileSizeMB;
            if (this.i18n.lang === 'zh') {
                hint.textContent = `最大 ${maxSizeMB}MB`;
            } else {
                hint.textContent = `Max ${maxSizeMB}MB`;
            }
        }
    }

    /**
     * 更新上传进度条按钮的多语言文本
     */
    updateUploadProgressTitles() {
        const cancelButtons = document.querySelectorAll('.cancel-upload-btn');
        cancelButtons.forEach(btn => {
            btn.title = this.i18n.t('cancelUpload') || '取消上传';
        });

        const closeButtons = document.querySelectorAll('.close-failed-btn');
        closeButtons.forEach(btn => {
            btn.title = this.i18n.t('close') || '关闭';
        });
    }

    setupMobilePreview() {
        const closeMobilePreview = document.getElementById('closeMobilePreview');
        if (closeMobilePreview) {
            closeMobilePreview.addEventListener('click', () => {
                document.getElementById('mobilePreviewModal').classList.add('hidden');
                this.selectedFileId = null;
                this.updateFileHighlight();
            });
        }
    }

    /**
     * 设置抽屉式菜单（手机横屏时使用）
     */
    setupDrawerMenu() {
        const fabDrawer = document.getElementById('fabDrawer');
        const drawerToggle = document.getElementById('drawerToggle');
        const drawerLang = document.getElementById('drawerLang');
        const drawerTheme = document.getElementById('drawerTheme');
        const drawerLogout = document.getElementById('drawerLogout');

        if (!fabDrawer || !drawerToggle) return;

        let isOpen = false;

        const toggleDrawer = () => {
            isOpen = !isOpen;
            if (isOpen) {
                fabDrawer.classList.remove('translate-x-full');
                fabDrawer.classList.add('drawer-open');
            } else {
                fabDrawer.classList.add('translate-x-full');
                fabDrawer.classList.remove('drawer-open');
            }
        };

        drawerToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleDrawer();
        });

        document.addEventListener('click', (e) => {
            if (fabDrawer && !fabDrawer.contains(e.target) && isOpen) {
                toggleDrawer();
            }
        });

        if (drawerLang) {
            drawerLang.addEventListener('click', () => {
                this.i18n.toggle();
                this.filterFiles();
                this.updateUploadHints();
                this.updateUploadProgressTitles();
                if (this.selectedFileId) {
                    this.showFilePreview(this.selectedFileId);
                }
                if (!this.auth.isAuthenticated() && this.turnstileWidgetId !== null) {
                    this.initTurnstile();
                }
                toggleDrawer();
            });
        }

        if (drawerTheme) {
            drawerTheme.addEventListener('click', () => {
                this.theme.toggle();
                this.updateDrawerThemeIcon();
                if (!this.auth.isAuthenticated() && this.turnstileWidgetId !== null) {
                    this.initTurnstile();
                }
                toggleDrawer();
            });
        }

        if (drawerLogout) {
            drawerLogout.addEventListener('click', () => {
                this.auth.logout();
                const passwordInput = document.getElementById('loginPassword');
                if (passwordInput) {
                    passwordInput.value = '';
                }
                this.showLoginScreen();
                if (window.TURNSTILE_SITE_KEY) {
                    setTimeout(() => {
                        this.initTurnstile();
                    }, 100);
                }
                toggleDrawer();
            });
        }
    }

    /**
     * 更新抽屉按钮中的主题图标
     */
    updateDrawerThemeIcon() {
        const darkIcon = document.querySelector('#drawerTheme .dark-icon');
        const lightIcon = document.querySelector('#drawerTheme .light-icon');

        if (darkIcon && lightIcon) {
            if (this.theme.theme === 'dark') {
                darkIcon.classList.add('hidden');
                lightIcon.classList.remove('hidden');
            } else {
                darkIcon.classList.remove('hidden');
                lightIcon.classList.add('hidden');
            }
        }
    }

    handleDragOver(e) {
        e.preventDefault();
        e.stopPropagation();
        document.getElementById('dragArea').classList.add('dragover');
    }

    handleDragLeave(e) {
        e.preventDefault();
        e.stopPropagation();
        document.getElementById('dragArea').classList.remove('dragover');
    }

    handleDrop(e) {
        e.preventDefault();
        e.stopPropagation();
        document.getElementById('dragArea').classList.remove('dragover');

        const files = Array.from(e.dataTransfer.files);
        this.uploadFiles(files);
    }

    handleFileSelect(e) {
        const files = Array.from(e.target.files);
        this.uploadFiles(files);
        e.target.value = '';
    }

    async uploadFiles(files) {
        const maxSize = this.uploadConfig.maxFileSizeBytes;
        const blockedExtensions = this.uploadConfig.blockedExtensions;

        const validFiles = [];
        const oversizedFiles = [];
        const blockedFiles = [];

        files.forEach(file => {
            const fileName = file.name.toLowerCase();
            const extension = fileName.substring(fileName.lastIndexOf('.')).toLowerCase();

            if (blockedExtensions.includes(extension)) {
                blockedFiles.push({ name: file.name, reason: `${this.i18n.t('blockedTypes')}（${extension}）` });
                return;
            }

            if (file.size > maxSize) {
                oversizedFiles.push({
                    name: file.name,
                    size: this.formatFileSize(file.size),
                    maxSize: this.formatFileSize(maxSize)
                });
                return;
            }

            validFiles.push(file);
        });

        if (blockedFiles.length > 0) {
            const names = blockedFiles.map(f => f.name).join(', ');
            this.showToast(
                `${this.i18n.t('fileTypeNotAllowed')}${names}`,
                'error'
            );
        }

        if (oversizedFiles.length > 0) {
            const details = oversizedFiles.map(f =>
                `${f.name}${this.i18n.t('fileInfo').replace('{size}', f.size).replace('{maxSize}', f.maxSize)}`
            ).join(', ');
            this.showToast(
                `${this.i18n.t('fileSizeExceeded')}${details}`,
                'warning'
            );
        }

        if (validFiles.length === 0) {
            if (blockedFiles.length === 0 && oversizedFiles.length === 0) {
                this.showToast(this.i18n.t('noFilesSelected'), 'info');
            }
            return;
        }

        this.showUploadProgress(validFiles);

        const CONCURRENT_UPLOADS = 3;
        for (let i = 0; i < validFiles.length; i += CONCURRENT_UPLOADS) {
            const batch = validFiles.slice(i, i + CONCURRENT_UPLOADS);
            await Promise.all(batch.map(file => this.uploadFile(file)));
        }

        setTimeout(() => {
            document.getElementById('uploadProgress').classList.add('hidden');
            this.loadFiles();
        }, 1000);
    }

    showUploadProgress(files) {
        const progressContainer = document.getElementById('uploadProgress');
        const progressList = document.getElementById('progressList');

        progressContainer.classList.remove('hidden');
        progressList.innerHTML = '';

        files.forEach(file => {
            const progressItem = document.createElement('div');
            progressItem.className = 'bg-blue-50 dark:bg-gray-700 rounded p-1.5 mb-1';
            progressItem.setAttribute('data-file-upload', file.name);
            progressItem.innerHTML = `
                <div class="flex items-center justify-between mb-0.5">
                    <span class="text-[10px] font-medium text-gray-700 dark:text-gray-200 truncate flex-1">${file.name}</span>
                    <div class="flex items-center gap-1 ml-1">
                        <span class="text-[9px] text-gray-500 dark:text-gray-400">${this.formatFileSize(file.size)}</span>
                        <button class="cancel-upload-btn text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 text-xs"
                                data-file-name="${file.name}"
                                title="${this.i18n.t('cancelUpload') || '取消上传'}"
                                style="display: inline-flex; padding: 2px; min-width: 16px;">
                            
                        </button>
                    </div>
                </div>
                <div class="w-full bg-gray-200 dark:bg-gray-600 rounded-full h-1">
                    <div class="progress-bar bg-blue-600 dark:bg-blue-500 h-1 rounded-full transition-all duration-300" style="width: 0%"></div>
                </div>
            `;
            progressList.appendChild(progressItem);

            const cancelBtn = progressItem.querySelector('.cancel-upload-btn');
            cancelBtn.addEventListener('click', () => {
                this.cancelUpload(file.name);
            });
        });
    }

    /**
     * 取消上传
     */
    cancelUpload(fileName) {
        const uploadInfo = this.activeUploads.get(fileName);
        if (!uploadInfo) {
            return;
        }

        if (uploadInfo.type === 'xhr') {
            uploadInfo.xhr.abort();
        } else if (uploadInfo.type === 'chunked') {
            uploadInfo.uploader.cancel();
        }

        this.activeUploads.delete(fileName);

        const progressItem = document.querySelector(`[data-file-upload="${fileName}"]`);
        if (progressItem) {
            progressItem.remove();
        }

        this.showToast(`${fileName} ${this.i18n.t('uploadCanceled') || '上传已取消'}`, 'warning');

        if (this.activeUploads.size === 0) {
            const progressContainer = document.getElementById('uploadProgress');
            progressContainer.classList.add('hidden');
        }
    }

    /**
     * 标记上传为失败状态
     * @param {string} fileName - 文件名
     */
    markUploadAsFailed(fileName) {
        const progressItem = document.querySelector(`[data-file-upload="${fileName}"]`);
        if (!progressItem) {
            return;
        }

        progressItem.className = 'bg-red-50 dark:bg-red-900/20 rounded p-1.5 mb-1 border border-red-200 dark:border-red-800';

        const progressBar = progressItem.querySelector('.progress-bar');
        if (progressBar) {
            progressBar.className = 'progress-bar bg-red-500 dark:bg-red-600 h-1 rounded-full';
        }

        const cancelBtn = progressItem.querySelector('.cancel-upload-btn');
        if (cancelBtn) {
            cancelBtn.title = this.i18n.t('close') || '关闭';
            cancelBtn.className = 'close-failed-btn text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 text-xs';

            const newBtn = cancelBtn.cloneNode(true);
            cancelBtn.parentNode.replaceChild(newBtn, cancelBtn);

            newBtn.addEventListener('click', () => {
                progressItem.remove();

                const progressList = document.getElementById('progressList');
                if (progressList && progressList.children.length === 0) {
                    const progressContainer = document.getElementById('uploadProgress');
                    progressContainer.classList.add('hidden');
                }
            });
        }

        const sizeSpan = progressItem.querySelector('.text-\\[9px\\]');
        if (sizeSpan) {
            sizeSpan.insertAdjacentHTML('afterend',
                '<span class="text-[9px] text-red-600 dark:text-red-400 ml-1"> ' + this.i18n.t('uploadFailed') + '</span>'
            );
        }
    }

    async uploadFile(file) {
        const CHUNKED_UPLOAD_THRESHOLD = 100 * 1024 * 1024; // 100MB

        if (file.size >= CHUNKED_UPLOAD_THRESHOLD) {
            return this.uploadFileChunked(file);
        }

        const formData = new FormData();
        formData.append('file', file);

        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();

            this.activeUploads.set(file.name, { xhr, type: 'xhr' });

            xhr.upload.addEventListener('progress', (e) => {
                if (e.lengthComputable) {
                    const percent = Math.round((e.loaded / e.total) * 100);
                    const progressItem = document.querySelector(`[data-file-upload="${file.name}"]`);
                    if (progressItem) {
                        const progressBar = progressItem.querySelector('.progress-bar');
                        if (progressBar) {
                            progressBar.style.width = percent + '%';
                        }
                    }
                }
            });

            xhr.addEventListener('load', () => {
                this.activeUploads.delete(file.name);

                if (xhr.status >= 200 && xhr.status < 300) {
                    try {
                        const fileInfo = JSON.parse(xhr.responseText);
                        this.files.push(fileInfo);
                        this.showToast(`${file.name} ${this.i18n.t('uploadSuccess')}`, 'success');
                        this.renderFileList();
                        this.updateStorageInfo();
                        resolve(fileInfo);
                    } catch (error) {
                        console.error('Parse response error:', error);
                        this.showToast(`${this.i18n.t('uploadFailed')}: ${error.message}`, 'error');
                        this.markUploadAsFailed(file.name);
                        reject(error);
                    }
                } else {
                    const errorMsg = this.i18n.t('uploadFailed');
                    this.showToast(`${file.name} ${errorMsg}`, 'error');
                    this.markUploadAsFailed(file.name);
                    reject(new Error(errorMsg));
                }
            });

            xhr.addEventListener('error', () => {
                this.activeUploads.delete(file.name);

                const errorMsg = this.i18n.t('uploadFailed');
                console.error('Upload error:', file.name);
                this.showToast(`${file.name} ${errorMsg}`, 'error');
                this.markUploadAsFailed(file.name);
                reject(new Error(errorMsg));
            });

            xhr.addEventListener('abort', () => {
                this.activeUploads.delete(file.name);

                const errorMsg = this.i18n.t('uploadCanceled') || '上传已取消';
                reject(new Error(errorMsg));
            });

            xhr.open('POST', `${this.apiEndpoint}/upload`);

            const authHeaders = this.auth.getAuthHeaders();
            if (authHeaders.Authorization) {
                xhr.setRequestHeader('Authorization', authHeaders.Authorization);
            }

            xhr.send(formData);
        });
    }

    /**
     * 分片上传大文件（>= 100MB）
     */
    async uploadFileChunked(file) {
        try {
            const uploader = new ChunkedUploader(
                file,
                this.apiEndpoint,
                this.auth.getToken(),
                this.i18n
            );

            this.activeUploads.set(file.name, { uploader, type: 'chunked' });

            uploader.onProgress = ({ uploaded, total, percent }) => {
                const progressItem = document.querySelector(`[data-file-upload="${file.name}"]`);
                if (progressItem) {
                    const progressBar = progressItem.querySelector('.progress-bar');
                    if (progressBar) {
                        progressBar.style.width = percent + '%';
                    }
                }

                console.log(`[${this.i18n.t('chunkedUploadProgress')}] ${file.name}: ${uploaded}/${total} (${percent}%)`);
            };

            const sizeMB = (file.size / 1024 / 1024).toFixed(2);
            console.log(this.i18n.t('chunkedUploadUsing').replace('{size}', sizeMB));
            const result = await uploader.upload();

            this.activeUploads.delete(file.name);

            this.files.push(result);
            this.showToast(`${file.name} ${this.i18n.t('uploadSuccess')}`, 'success');
            this.renderFileList();
            this.updateStorageInfo();

            return result;

        } catch (error) {
            this.activeUploads.delete(file.name);

            if (!error.message.includes('取消') && !error.message.includes('canceled')) {
                console.error(`[${this.i18n.t('chunkedUploadFailed')}]`, error);
                this.showToast(`${file.name} ${this.i18n.t('uploadFailed')}: ${error.message}`, 'error');
                this.markUploadAsFailed(file.name);
            }
            throw error;
        }
    }

    async loadFiles() {
        try {
            const params = new URLSearchParams({
                page: this.pagination.currentPage,
                pageSize: this.pagination.pageSize,
                search: this.searchTerm,
                sortBy: this.sortBy,
                sortOrder: this.sortOrder
            });

            const response = await fetch(`${this.apiEndpoint}/files?${params}`, {
                headers: {
                    ...this.auth.getAuthHeaders()
                }
            });

            const data = await response.json();

            this.files = data.files || [];
            this.pagination = {
                currentPage: data.page,
                pageSize: data.pageSize,
                total: data.total,
                totalPages: data.totalPages
            };

            this.renderFileList();
            this.renderPagination();
            this.updateStorageInfo();
        } catch (error) {
            console.error('Load files error:', error);
            this.showToast('加载文件列表失败', 'error');
        }
    }

    renderFileList() {
        const fileList = document.getElementById('fileList');

        if (this.files.length === 0) {
            fileList.innerHTML = `
                <div id="emptyState" class="h-full flex flex-col items-center justify-center text-gray-400 dark:text-gray-500">
                    <i class="fas fa-folder-open text-3xl mb-2"></i>
                    <p class="text-xs">${this.i18n.t('emptyState')}</p>
                </div>
            `;
            this.clearPreview();
            return;
        }

        fileList.innerHTML = this.files.map(file => `
            <div class="file-item px-4 py-3 hover:bg-blue-50 dark:hover:bg-gray-700 cursor-pointer border-b border-gray-100 dark:border-gray-700 transition-colors"
                 data-file-id="${file.id}">
                <div class="flex items-center justify-between">
                    <div class="flex items-center space-x-3 flex-1 min-w-0">
                        <i class="fas ${this.getFileIcon(file.type)} text-xl ${this.getFileIconColor(file.type)} flex-shrink-0"></i>
                        <div class="flex-1 min-w-0">
                            <h3 class="font-medium text-gray-900 dark:text-gray-100 text-sm truncate">${this.escapeHtml(file.name)}</h3>
                            <p class="text-xs text-gray-500 dark:text-gray-400">
                                ${this.formatFileSize(file.size)}
                            </p>
                        </div>
                    </div>
                    <div class="flex items-center space-x-1 flex-shrink-0" onclick="event.stopPropagation()">
                        <button onclick="app.downloadFile('${file.id}')" class="p-1.5 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/30 rounded" title="${this.i18n.t('download')}">
                            <i class="fas fa-download text-sm"></i>
                        </button>
                        <button onclick="app.shareFile('${file.id}')" class="p-1.5 text-green-600 dark:text-green-400 hover:bg-green-100 dark:hover:bg-green-900/30 rounded" title="${this.i18n.t('share')}">
                            <i class="fas fa-share text-sm"></i>
                        </button>
                        <button onclick="app.deleteFile('${file.id}')" class="p-1.5 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/30 rounded" title="${this.i18n.t('delete')}">
                            <i class="fas fa-trash text-sm"></i>
                        </button>
                    </div>
                </div>
            </div>
        `).join('');

        this.updateFileHighlight();
    }

    selectFile(fileId) {
        if (this.selectedFileId === fileId) {
            this.selectedFileId = null;
            this.clearPreview();
            this.updateFileHighlight();
        } else {
            this.selectedFileId = fileId;
            this.showFilePreview(fileId);
            this.updateFileHighlight();
        }
    }

    updateFileHighlight() {
        const fileList = document.getElementById('fileList');
        if (!fileList) return;

        const allItems = fileList.querySelectorAll('.file-item');
        allItems.forEach(item => {
            item.classList.remove('bg-blue-100', 'dark:bg-gray-700', 'selected');
        });

        if (this.selectedFileId) {
            const selectedItem = fileList.querySelector(`[data-file-id="${this.selectedFileId}"]`);
            if (selectedItem) {
                selectedItem.classList.add('bg-blue-100', 'dark:bg-gray-700', 'selected');
            }
        }
    }

    clearPreview() {
        const previewArea = document.getElementById('previewArea');
        if (previewArea) {
            previewArea.innerHTML = `
                <div class="h-full flex flex-col items-center justify-center text-gray-400 dark:text-gray-500">
                    <i class="fas fa-file-alt text-4xl mb-3"></i>
                    <p class="text-sm">${this.i18n.t('selectFileToPreview')}</p>
                    <p class="text-xs mt-1">${this.i18n.t('supportedFormats')}</p>
                </div>
            `;
        }

        const mobilePreviewModal = document.getElementById('mobilePreviewModal');
        if (mobilePreviewModal) {
            mobilePreviewModal.classList.add('hidden');
        }

        const fileList = document.getElementById('fileList');
        if (fileList) {
            const allItems = fileList.querySelectorAll('.file-item');
            allItems.forEach(item => {
                item.classList.remove('bg-blue-100', 'dark:bg-gray-700', 'selected');
            });
        }
    }

    showFilePreview(fileId) {
        const file = this.files.find(f => f.id === fileId);
        if (!file) return;

        const previewArea = document.getElementById('previewArea');
        const mobilePreviewArea = document.getElementById('mobilePreviewArea');
        const mobilePreviewModal = document.getElementById('mobilePreviewModal');

        const isImage = file.type.startsWith('image/') && !file.name.endsWith('.svg');
        const isSVG = file.name.endsWith('.svg') || file.type === 'image/svg+xml';
        const isPDF = file.type.includes('pdf');
        const isMarkdown = file.name.endsWith('.md') || file.name.endsWith('.markdown');
        const isCode = this.isCodeFile(file.name) && !isSVG;
        const isText = file.type.startsWith('text/') || file.name.endsWith('.txt');

        let previewHTML = '';

        if (isSVG) {
            previewHTML = `
                <div class="flex-1 flex flex-col min-h-0 relative">
                    <!-- 可滚动的预览内容区域 -->
                    <div class="flex-1 overflow-y-auto overflow-x-hidden min-h-0 flex flex-col gap-3">
                        <!-- SVG 渲染预览 -->
                        <div class="bg-gray-100 dark:bg-gray-700 rounded-lg p-4 flex items-center justify-center" style="min-height: 200px;">
                            <img class="svgImage-${file.id} max-w-full max-h-64 object-contain"
                                 alt="${file.name}">
                        </div>
                        <!-- SVG 代码预览（带复制按钮） -->
                        <div class="bg-gray-50 dark:bg-gray-700 rounded-lg p-3 relative">
                            <div class="flex items-center justify-between mb-2">
                                <span class="text-xs font-semibold text-gray-700 dark:text-gray-300">${this.i18n.t('svgSource')}</span>
                            </div>
                            <!-- 复制按钮：初始隐藏，内容加载完成后显示 -->
                            <button onclick="app.copyTextToClipboard('.svgPreview-${file.id}')"
                                    class="copy-btn-${file.id} absolute top-11 right-5 w-8 h-8 flex items-center justify-center bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm text-gray-700 dark:text-gray-200 hover:bg-white dark:hover:bg-gray-700 rounded-lg shadow-lg transition-all z-20 border border-gray-200 dark:border-gray-600 opacity-0 pointer-events-none"
                                    title="${this.i18n.t('copy')}">
                                <i class="fas fa-copy text-sm"></i>
                            </button>
                            <pre class="whitespace-pre-wrap break-words"><code class="svgPreview-${file.id} language-xml text-xs">${this.i18n.t('loading')}</code></pre>
                        </div>
                    </div>
                    <!-- 固定的信息和按钮区域 -->
                    <div class="flex-shrink-0 mt-3 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">
                        <h3 class="preview-name text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2 truncate">${file.name}</h3>
                        <div class="preview-info grid grid-cols-2 gap-2 text-xs">
                            <div class="preview-type">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileType')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.i18n.t('svgVectorImage')}</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div class="col-span-2">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                        <div class="flex gap-2 mt-3">
                            <button onclick="app.downloadFile('${file.id}')"
                                    class="flex-1 bg-blue-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-blue-700 transition">
                                <i class="fas fa-download mr-1"></i>${this.i18n.t('download')}
                            </button>
                            <button onclick="app.shareFile('${file.id}')"
                                    class="flex-1 bg-green-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-green-700 transition">
                                <i class="fas fa-share mr-1"></i>${this.i18n.t('share')}
                            </button>
                        </div>
                    </div>
                </div>
            `;

            setTimeout(async () => {
                try {
                    const blobUrl = await this.getAuthenticatedBlobUrl(file.id);
                    if (blobUrl) {
                        const imgElements = document.querySelectorAll(`.svgImage-${file.id}`);
                        imgElements.forEach(img => {
                            img.src = blobUrl;
                        });
                    }

                    const response = await fetch(`${this.apiEndpoint}/download?id=${file.id}`, {
                        headers: {
                            ...this.auth.getAuthHeaders()
                        }
                    });
                    const text = await response.text();
                    const previewElements = document.querySelectorAll(`.svgPreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = text;
                        hljs.highlightElement(el);
                    });

                    const copyBtns = document.querySelectorAll(`.copy-btn-${file.id}`);
                    copyBtns.forEach(btn => {
                        btn.classList.remove('opacity-0', 'pointer-events-none');
                        btn.classList.add('opacity-100');
                    });
                } catch (error) {
                    const previewElements = document.querySelectorAll(`.svgPreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = this.i18n.t('cannotLoadSvg');
                    });
                }
            }, 0);
        } else if (isImage) {
            previewHTML = `
                <div class="flex-1 flex flex-col min-h-0">
                    <!-- 可滚动的预览内容区域 -->
                    <div class="flex-1 overflow-y-auto min-h-0 flex items-center justify-center bg-gray-100 dark:bg-gray-700 rounded-lg p-2">
                        <img class="imagePreview-${file.id} max-w-full max-h-full object-contain rounded-lg shadow-lg"
                             alt="${file.name}">
                    </div>
                    <!-- 固定的信息和按钮区域 -->
                    <div class="flex-shrink-0 mt-3 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">
                        <h3 class="preview-name text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2 truncate">${file.name}</h3>
                        <div class="preview-info grid grid-cols-2 gap-2 text-xs">
                            <div class="preview-type">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileType')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.i18n.t('imageFile')}</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div class="col-span-2">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                        <div class="flex gap-2 mt-3">
                            <button onclick="app.downloadFile('${file.id}')"
                                    class="flex-1 bg-blue-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-blue-700 transition">
                                <i class="fas fa-download mr-1"></i>${this.i18n.t('download')}
                            </button>
                            <button onclick="app.shareFile('${file.id}')"
                                    class="flex-1 bg-green-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-green-700 transition">
                                <i class="fas fa-share mr-1"></i>${this.i18n.t('share')}
                            </button>
                        </div>
                    </div>
                </div>
            `;

            setTimeout(async () => {
                const blobUrl = await this.getAuthenticatedBlobUrl(file.id);
                if (blobUrl) {
                    const imgElements = document.querySelectorAll(`.imagePreview-${file.id}`);
                    imgElements.forEach(img => {
                        img.src = blobUrl;
                    });
                }
            }, 0);
        } else if (isPDF) {
            previewHTML = `
                <div class="flex-1 flex flex-col min-h-0">
                    <!-- 可滚动的预览内容区域 -->
                    <div class="flex-1 overflow-y-auto min-h-0 bg-gray-100 dark:bg-gray-700 rounded-lg overflow-hidden">
                        <iframe class="pdfPreview-${file.id} w-full h-full"
                                frameborder="0"></iframe>
                    </div>
                    <!-- 固定的信息和按钮区域 -->
                    <div class="flex-shrink-0 mt-3 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">
                        <h3 class="preview-name text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2 truncate">${file.name}</h3>
                        <div class="preview-info grid grid-cols-2 gap-2 text-xs">
                            <div class="preview-type">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileType')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.i18n.t('pdfDocument')}</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div class="col-span-2">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                        <div class="flex gap-2 mt-3">
                            <button onclick="app.downloadFile('${file.id}')"
                                    class="flex-1 bg-blue-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-blue-700 transition">
                                <i class="fas fa-download mr-1"></i>${this.i18n.t('download')}
                            </button>
                            <button onclick="app.shareFile('${file.id}')"
                                    class="flex-1 bg-green-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-green-700 transition">
                                <i class="fas fa-share mr-1"></i>${this.i18n.t('share')}
                            </button>
                        </div>
                    </div>
                </div>
            `;

            setTimeout(async () => {
                const blobUrl = await this.getAuthenticatedBlobUrl(file.id);
                if (blobUrl) {
                    const iframeElements = document.querySelectorAll(`.pdfPreview-${file.id}`);
                    iframeElements.forEach(iframe => {
                        iframe.src = blobUrl;
                    });
                }
            }, 0);
        } else if (isMarkdown) {
            previewHTML = `
                <div class="flex-1 flex flex-col min-h-0 relative">
                    <!-- 复制按钮：固定在外层容器右上角，不随滚动移动 -->
                    <button onclick="app.copyTextToClipboard('.markdownRaw-${file.id}')"
                            class="copy-btn-${file.id} absolute top-6 right-6 w-8 h-8 flex items-center justify-center bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm text-gray-700 dark:text-gray-200 hover:bg-white dark:hover:bg-gray-700 rounded-lg shadow-lg transition-all z-20 border border-gray-200 dark:border-gray-600 opacity-0 pointer-events-none"
                            title="${this.i18n.t('copy')}">
                        <i class="fas fa-copy text-sm"></i>
                    </button>
                    <!-- 可滚动的预览内容区域 -->
                    <div class="flex-1 overflow-y-auto overflow-x-hidden min-h-0 bg-white dark:bg-gray-800 rounded-lg p-4">
                        <!-- 隐藏的原始文本存储 -->
                        <div class="markdownRaw-${file.id}" style="display: none;"></div>
                        <div class="markdown-preview markdownPreview-${file.id} text-sm text-gray-800 dark:text-gray-100">${this.i18n.t('loading')}</div>
                    </div>
                    <!-- 固定的信息和按钮区域 -->
                    <div class="flex-shrink-0 mt-3 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">
                        <h3 class="preview-name text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2 truncate">${file.name}</h3>
                        <div class="preview-info grid grid-cols-2 gap-2 text-xs">
                            <div class="preview-type">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileType')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.i18n.t('markdownFile')}</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div class="col-span-2">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                        <div class="flex gap-2 mt-3">
                            <button onclick="app.downloadFile('${file.id}')"
                                    class="flex-1 bg-blue-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-blue-700 transition">
                                <i class="fas fa-download mr-1"></i>${this.i18n.t('download')}
                            </button>
                            <button onclick="app.shareFile('${file.id}')"
                                    class="flex-1 bg-green-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-green-700 transition">
                                <i class="fas fa-share mr-1"></i>${this.i18n.t('share')}
                            </button>
                        </div>
                    </div>
                </div>
            `;

            setTimeout(async () => {
                try {
                    const response = await fetch(`${this.apiEndpoint}/download?id=${file.id}`, {
                        headers: {
                            ...this.auth.getAuthHeaders()
                        }
                    });
                    const text = await response.text();

                    const rawElements = document.querySelectorAll(`.markdownRaw-${file.id}`);
                    rawElements.forEach(el => {
                        el.textContent = text;
                    });

                    const html = marked.parse(text);
                    const previewElements = document.querySelectorAll(`.markdownPreview-${file.id}`);
                    previewElements.forEach(el => {
                        // 移除危险标签和属性（XSS 防护）
                        const sanitized = html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
                            .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
                            .replace(/<object\b[^<]*(?:(?!<\/object>)<[^<]*)*<\/object>/gi, '')
                            .replace(/<embed\b[^>]*>/gi, '')
                            .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
                            .replace(/\son\w+\s*=\s*'[^']*'/gi, '')
                            .replace(/javascript\s*:/gi, 'blocked:');
                        el.innerHTML = sanitized;
                        el.querySelectorAll('pre code').forEach((block) => {
                            hljs.highlightElement(block);
                        });
                    });

                    const copyBtns = document.querySelectorAll(`.copy-btn-${file.id}`);
                    copyBtns.forEach(btn => {
                        btn.classList.remove('opacity-0', 'pointer-events-none');
                        btn.classList.add('opacity-100');
                    });
                } catch (error) {
                    const previewElements = document.querySelectorAll(`.markdownPreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = this.i18n.t('cannotLoadMarkdown');
                    });
                }
            }, 0);
        } else if (isCode) {
            const language = this.getCodeLanguage(file.name);
            previewHTML = `
                <div class="flex-1 flex flex-col min-h-0 relative">
                    <!-- 复制按钮：固定在外层容器右上角，不随滚动移动 -->
                    <button onclick="app.copyTextToClipboard('.codePreview-${file.id}')"
                            class="copy-btn-${file.id} absolute top-5 right-5 w-8 h-8 flex items-center justify-center bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm text-gray-700 dark:text-gray-200 hover:bg-white dark:hover:bg-gray-700 rounded-lg shadow-lg transition-all z-20 border border-gray-200 dark:border-gray-600 opacity-0 pointer-events-none"
                            title="${this.i18n.t('copy')}">
                        <i class="fas fa-copy text-sm"></i>
                    </button>
                    <!-- 可滚动的预览内容区域 -->
                    <div class="flex-1 overflow-y-auto overflow-x-hidden min-h-0 bg-gray-50 dark:bg-gray-700 rounded-lg p-3">
                        <pre class="m-0 whitespace-pre-wrap break-words"><code class="codePreview-${file.id} ${language} text-xs">${this.i18n.t('loading')}</code></pre>
                    </div>
                    <!-- 固定的信息和按钮区域 -->
                    <div class="flex-shrink-0 mt-3 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">
                        <h3 class="preview-name text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2 truncate">${file.name}</h3>
                        <div class="preview-info grid grid-cols-2 gap-2 text-xs">
                            <div class="preview-type">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileType')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.i18n.t('codeFile')} (${language.toUpperCase()})</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div class="col-span-2">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                        <div class="flex gap-2 mt-3">
                            <button onclick="app.downloadFile('${file.id}')"
                                    class="flex-1 bg-blue-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-blue-700 transition">
                                <i class="fas fa-download mr-1"></i>${this.i18n.t('download')}
                            </button>
                            <button onclick="app.shareFile('${file.id}')"
                                    class="flex-1 bg-green-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-green-700 transition">
                                <i class="fas fa-share mr-1"></i>${this.i18n.t('share')}
                            </button>
                        </div>
                    </div>
                </div>
            `;

            setTimeout(async () => {
                try {
                    const response = await fetch(`${this.apiEndpoint}/download?id=${file.id}`, {
                        headers: {
                            ...this.auth.getAuthHeaders()
                        }
                    });
                    const text = await response.text();
                    const previewElements = document.querySelectorAll(`.codePreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = text;
                        hljs.highlightElement(el);
                    });

                    const copyBtns = document.querySelectorAll(`.copy-btn-${file.id}`);
                    copyBtns.forEach(btn => {
                        btn.classList.remove('opacity-0', 'pointer-events-none');
                        btn.classList.add('opacity-100');
                    });
                } catch (error) {
                    const previewElements = document.querySelectorAll(`.codePreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = this.i18n.t('cannotLoadCode');
                    });
                }
            }, 0);
        } else if (isText) {
            previewHTML = `
                <div class="flex-1 flex flex-col min-h-0 relative">
                    <!-- 复制按钮：固定在外层容器右上角，不随滚动移动 -->
                    <button onclick="app.copyTextToClipboard('.textPreview-${file.id}')"
                            class="copy-btn-${file.id} absolute top-5 right-5 w-8 h-8 flex items-center justify-center bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm text-gray-700 dark:text-gray-200 hover:bg-white dark:hover:bg-gray-700 rounded-lg shadow-lg transition-all z-20 border border-gray-200 dark:border-gray-600 opacity-0 pointer-events-none"
                            title="${this.i18n.t('copy')}">
                        <i class="fas fa-copy text-sm"></i>
                    </button>
                    <!-- 可滚动的预览内容区域 -->
                    <div class="flex-1 overflow-y-auto overflow-x-hidden min-h-0 bg-gray-100 dark:bg-gray-700 rounded-lg p-3">
                        <pre class="textPreview-${file.id} text-xs text-gray-800 dark:text-gray-100 whitespace-pre-wrap break-words font-mono">${this.i18n.t('loading')}</pre>
                    </div>
                    <!-- 固定的信息和按钮区域 -->
                    <div class="flex-shrink-0 mt-3 bg-gray-50 dark:bg-gray-700 p-3 rounded-lg">
                        <h3 class="preview-name text-sm font-semibold text-gray-900 dark:text-gray-100 mb-2 truncate">${file.name}</h3>
                        <div class="preview-info grid grid-cols-2 gap-2 text-xs">
                            <div class="preview-type">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileType')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.i18n.t('textFile')}</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div class="col-span-2">
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                        <div class="flex gap-2 mt-3">
                            <button onclick="app.downloadFile('${file.id}')"
                                    class="flex-1 bg-blue-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-blue-700 transition">
                                <i class="fas fa-download mr-1"></i>${this.i18n.t('download')}
                            </button>
                            <button onclick="app.shareFile('${file.id}')"
                                    class="flex-1 bg-green-600 text-white px-3 py-1.5 text-xs rounded-lg hover:bg-green-700 transition">
                                <i class="fas fa-share mr-1"></i>${this.i18n.t('share')}
                            </button>
                        </div>
                    </div>
                </div>
            `;

            setTimeout(async () => {
                try {
                    const response = await fetch(`${this.apiEndpoint}/download?id=${file.id}`, {
                        headers: {
                            ...this.auth.getAuthHeaders()
                        }
                    });
                    const text = await response.text();
                    const previewElements = document.querySelectorAll(`.textPreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = text;
                    });

                    const copyBtns = document.querySelectorAll(`.copy-btn-${file.id}`);
                    copyBtns.forEach(btn => {
                        btn.classList.remove('opacity-0', 'pointer-events-none');
                        btn.classList.add('opacity-100');
                    });
                } catch (error) {
                    const previewElements = document.querySelectorAll(`.textPreview-${file.id}`);
                    previewElements.forEach(el => {
                        el.textContent = this.i18n.t('cannotLoadText');
                    });
                }
            }, 0);
        } else {
            previewHTML = `
                <div class="flex-1 flex flex-col items-center justify-center text-center px-4">
                    <div class="inline-flex items-center justify-center w-16 h-16 bg-gray-100 dark:bg-gray-700 rounded-full mb-3">
                        <i class="fas ${this.getFileIcon(file.type)} text-2xl ${this.getFileIconColor(file.type)}"></i>
                    </div>
                    <h3 class="text-base font-semibold text-gray-900 dark:text-gray-100 mb-1 truncate max-w-full">${file.name}</h3>
                    <p class="text-gray-600 dark:text-gray-400 text-xs mb-4">${this.i18n.t('unknownFile')}</p>
                    <div class="bg-gray-50 dark:bg-gray-700 p-4 rounded-lg mb-4 max-w-md w-full">
                        <div class="grid grid-cols-2 gap-3 text-xs">
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('fileSize')}</span>
                                <span class="text-gray-900 dark:text-gray-100 font-medium">${this.formatFileSize(file.size)}</span>
                            </div>
                            <div>
                                <span class="text-gray-600 dark:text-gray-400">${this.i18n.t('uploadDate')}</span>
                                <span class="text-gray-900 dark:text-gray-100 font-medium">${this.formatDate(file.uploadDate)}</span>
                            </div>
                        </div>
                    </div>
                    <div class="flex gap-2 justify-center">
                        <button onclick="app.downloadFile('${file.id}')"
                                class="bg-blue-600 text-white px-4 py-2 text-xs rounded-lg hover:bg-blue-700 transition">
                            <i class="fas fa-download mr-1"></i>${this.i18n.t('downloadFile')}
                        </button>
                        <button onclick="app.shareFile('${file.id}')"
                                class="bg-green-600 text-white px-4 py-2 text-xs rounded-lg hover:bg-green-700 transition">
                            <i class="fas fa-share mr-1"></i>${this.i18n.t('shareFileBtn')}
                        </button>
                    </div>
                    <p class="text-xs text-gray-500 dark:text-gray-400 mt-4">${this.i18n.t('noPreviewAvailable')}</p>
                </div>
            `;
        }

        if (previewArea) {
            previewArea.innerHTML = previewHTML;
        }

        if (mobilePreviewArea && mobilePreviewModal) {
            mobilePreviewArea.innerHTML = previewHTML;
            if (window.innerWidth < 768) {
                mobilePreviewModal.classList.remove('hidden');
            }
        }
    }

    async downloadFile(fileId) {
        const file = this.files.find(f => f.id === fileId);
        if (!file) return;

        try {
            this.showToast(`${this.i18n.t('downloading')} ${file.name}...`, 'info');

            const response = await fetch(`${this.apiEndpoint}/download?id=${fileId}`, {
                headers: {
                    ...this.auth.getAuthHeaders()
                }
            });

            if (!response.ok) {
                throw new Error(this.i18n.t('downloadFailed'));
            }

            const blob = await response.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = file.name;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);

            this.showToast(`${file.name} ${this.i18n.t('downloadSuccess')}`, 'success');
        } catch (error) {
            this.showToast(`${this.i18n.t('downloadFailed')}: ${error.message}`, 'error');
        }
    }

    async shareFile(fileId) {
        this.showAdvancedShareModal(fileId);
    }

    showAdvancedShareModal(fileId) {
        const file = this.files.find(f => f.id === fileId);
        if (!file) return;

        const modal = document.getElementById('fileModal');
        const modalTitle = document.getElementById('modalTitle');
        const modalContent = document.getElementById('modalContent');

        modalTitle.textContent = this.i18n.t('share');
        modalContent.innerHTML = `
            <div class="space-y-1.5">
                <!-- 文件名 -->
                <div class="bg-gray-50 dark:bg-gray-700 px-1.5 py-0.5 rounded flex items-center space-x-1">
                    <i class="fas ${this.getFileIcon(file.type)} ${this.getFileIconColor(file.type)} text-xs"></i>
                    <span class="text-gray-900 dark:text-gray-100 text-xs truncate">${file.name}</span>
                </div>

                <!-- 有效期 和 下载次数（同一行） -->
                <div class="grid grid-cols-2 gap-1.5">
                    <div>
                        <label class="block text-xs text-gray-600 dark:text-gray-400 mb-0.5">${this.i18n.t('expiryTime')}</label>
                        <select id="shareExpirySelect" class="w-full px-1.5 py-0.5 border border-gray-300 dark:border-gray-600 rounded text-xs dark:bg-gray-700 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-blue-500">
                            <option value="3600">${this.i18n.t('oneHour')}</option>
                            <option value="86400" selected>${this.i18n.t('oneDay')}</option>
                            <option value="604800">${this.i18n.t('sevenDays')}</option>
                        </select>
                    </div>
                    <div>
                        <label class="block text-xs text-gray-600 dark:text-gray-400 mb-0.5">${this.i18n.t('downloadTimes')}</label>
                        <select id="shareLimitSelect" class="w-full px-1.5 py-0.5 border border-gray-300 dark:border-gray-600 rounded text-xs dark:bg-gray-700 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-blue-500">
                            <option value="1">1${this.i18n.t('times')}</option>
                            <option value="10" selected>10${this.i18n.t('times')}</option>
                            <option value="50">50${this.i18n.t('times')}</option>
                        </select>
                    </div>
                </div>

                <!-- 链接类型 和 访问密码（同一行） -->
                <div class="grid grid-cols-2 gap-1.5">
                    <div>
                        <label class="block text-xs text-gray-600 dark:text-gray-400 mb-0.5">${this.i18n.t('linkType')}</label>
                        <select id="shareLinkTypeSelect" class="w-full px-1.5 py-0.5 border border-gray-300 dark:border-gray-600 rounded text-xs dark:bg-gray-700 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-blue-500">
                            <option value="standard" selected>${this.i18n.t('standardLink')}</option>
                            <option value="short" ${this.shortLinkAvailable === false ? 'disabled' : ''}>${this.i18n.t('shortLink')}${this.shortLinkAvailable === false ? ' (' + this.i18n.t('shortLinkNotConfigured') + ')' : ''}</option>
                        </select>
                    </div>
                    <div>
                        <label class="block text-xs text-gray-600 dark:text-gray-400 mb-0.5">${this.i18n.t('accessPassword')}</label>
                        <input type="text"
                               id="sharePasswordInput"
                               maxlength="16"
                               class="w-full px-1.5 py-0.5 border border-gray-300 dark:border-gray-600 rounded text-xs dark:bg-gray-700 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-blue-500"
                               placeholder="${this.i18n.t('optional')}">
                    </div>
                </div>

                <!-- 按钮 -->
                <div class="grid grid-cols-2 gap-1 pt-0.5">
                    <button onclick="app.createAdvancedShare('${file.id}')"
                            class="bg-green-600 text-white px-1.5 py-0.5 rounded text-xs hover:bg-green-700">
                        <i class="fas fa-share"></i> ${this.i18n.t('share')}
                    </button>
                    <button onclick="app.hideModal()"
                            class="border border-gray-300 dark:border-gray-600 rounded text-xs hover:bg-gray-50 dark:hover:bg-gray-600 dark:bg-gray-700 dark:text-gray-100">
                        ${this.i18n.t('cancel')}
                    </button>
                </div>
            </div>
        `;

        modal.classList.remove('hidden');
    }

    async createAdvancedShare(fileId) {
        try {
            const options = { fileId };

            const expiry = parseInt(document.getElementById('shareExpirySelect').value);
            if (expiry > 0) {
                options.expiry = expiry;
            }

            const limit = parseInt(document.getElementById('shareLimitSelect').value);
            if (limit > 0) {
                options.downloadLimit = limit;
            }

            const password = document.getElementById('sharePasswordInput').value.trim();
            if (password) {
                if (!/^[a-zA-Z0-9]+$/.test(password)) {
                    this.showToast(this.i18n.t('passwordMustBeAlphanumeric') || '密码只能包含数字和字母', 'error');
                    return;
                }
                options.password = password;
            }

            const linkType = document.getElementById('shareLinkTypeSelect').value;

            const response = await fetch(`${this.apiEndpoint}/share`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...this.auth.getAuthHeaders()
                },
                body: JSON.stringify(options)
            });

            if (!response.ok) {
                throw new Error('创建分享链接失败');
            }

            const data = await response.json();

            let linkToCopy;
            if (linkType === 'short') {
                if (data.shortUrl) {
                    linkToCopy = data.shortUrl;
                } else {
                    linkToCopy = data.shareUrl;
                    this.shortLinkAvailable = false;
                    localStorage.setItem('pebbledrive_short_link_available', 'false');
                    console.warn('Short link not configured on backend, falling back to standard link');
                }
            } else {
                linkToCopy = data.shareUrl;
            }

            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(linkToCopy);
                } else {
                    const textArea = document.createElement('textarea');
                    textArea.value = linkToCopy;
                    textArea.style.position = 'fixed';
                    textArea.style.left = '-999999px';
                    textArea.style.top = '-999999px';
                    document.body.appendChild(textArea);
                    textArea.focus();
                    textArea.select();
                    document.execCommand('copy');
                    document.body.removeChild(textArea);
                }
            } catch (clipboardError) {
                console.warn('Clipboard failed:', clipboardError);
                this.showShareLinkModal(linkToCopy);
                return;
            }

            let message = this.i18n.t('shareLinkCopied') || '分享链接已复制到剪贴板';
            if (options.expiry) {
                const hours = options.expiry / 3600;
                const days = hours / 24;
                if (days >= 1) {
                    message += ` (${days}天后过期)`;
                } else {
                    message += ` (${hours}小时后过期)`;
                }
            }
            if (options.downloadLimit) {
                message += ` (限${options.downloadLimit}次下载)`;
            }
            if (options.password) {
                message += ' (需要密码)';
            }

            this.showToast(message, 'success');
            this.hideModal();

        } catch (error) {
            console.error('Share error:', error);
            this.showToast('分享失败: ' + error.message, 'error');
        }
    }

    showShareLinkModal(shareUrl) {
        const modal = document.getElementById('fileModal');
        const modalTitle = document.getElementById('modalTitle');
        const modalContent = document.getElementById('modalContent');

        modalTitle.textContent = this.i18n.t('shareLink') || '分享链接';
        modalContent.innerHTML = `
            <p class="text-sm text-gray-600 dark:text-gray-400 mb-4">
                ${this.i18n.t('copyLinkManually') || '自动复制失败，请手动复制以下链接'}
            </p>
            <div class="bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg p-4 mb-4">
                <input type="text"
                       id="shareLinkInput"
                       value="${shareUrl}"
                       readonly
                       class="w-full bg-transparent text-sm text-gray-800 dark:text-gray-200 outline-none select-all"
                       onclick="this.select()">
            </div>
            <div class="flex space-x-3">
                <button onclick="app.copyShareLinkManually()"
                        class="flex-1 bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700">
                    <i class="fas fa-copy mr-2"></i>${this.i18n.t('copyLink') || '复制链接'}
                </button>
                <button onclick="app.hideModal()"
                        class="px-4 py-2 border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-600 dark:bg-gray-700 dark:text-gray-100">
                    ${this.i18n.t('close') || '关闭'}
                </button>
            </div>
        `;

        modal.classList.remove('hidden');

        setTimeout(() => {
            document.getElementById('shareLinkInput')?.select();
        }, 100);
    }

    copyShareLinkManually() {
        const input = document.getElementById('shareLinkInput');
        input.select();
        try {
            document.execCommand('copy');
            this.showToast(this.i18n.t('linkCopied') || '链接已复制', 'success');
            this.hideModal();
        } catch (err) {
            this.showToast(this.i18n.t('copyFailed') || '复制失败，请手动选择复制', 'error');
        }
    }

    /**
     * 复制文本到剪贴板（用于预览区域）
     */
    async copyTextToClipboard(elementSelector) {
        try {
            const element = document.querySelector(elementSelector);
            if (!element) {
                throw new Error('Element not found');
            }

            const text = element.textContent || element.innerText;

            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
            } else {
                const textArea = document.createElement('textarea');
                textArea.value = text;
                textArea.style.position = 'fixed';
                textArea.style.left = '-999999px';
                textArea.style.top = '-999999px';
                document.body.appendChild(textArea);
                textArea.focus();
                textArea.select();
                document.execCommand('copy');
                document.body.removeChild(textArea);
            }

            this.showToast(this.i18n.t('copySuccess') || '已复制到剪贴板', 'success');
        } catch (error) {
            console.error('Copy failed:', error);
            this.showToast(this.i18n.t('copyFailed') || '复制失败', 'error');
        }
    }

    async deleteFile(fileId) {
        if (!confirm(this.i18n.t('deleteConfirm'))) return;

        const file = this.files.find(f => f.id === fileId);
        if (file) {
            try {
                const response = await fetch(`${this.apiEndpoint}/delete?id=${fileId}`, {
                    method: 'DELETE',
                    headers: {
                        ...this.auth.getAuthHeaders()
                    }
                });

                if (!response.ok) {
                    throw new Error(this.i18n.t('deleteFailed'));
                }

                this.files = this.files.filter(f => f.id !== fileId);
                this.renderFileList();
                this.updateStorageInfo();
                this.showToast(`${file.name} ${this.i18n.t('deleted')}`, 'success');
            } catch (error) {
                console.error('Delete error:', error);
                this.showToast(`${this.i18n.t('deleteFailed')}: ${error.message}`, 'error');
            }
        }
    }

    hideModal() {
        document.getElementById('fileModal').classList.add('hidden');
    }

    filterFiles() {
        const searchTerm = document.getElementById('searchInput').value.toLowerCase();
        this.searchTerm = searchTerm;
        this.pagination.currentPage = 1;
        this.loadFiles();
    }

    sortFiles() {
        const sortBy = document.getElementById('sortBy').value;
        this.sortBy = sortBy;
        this.pagination.currentPage = 1;
        this.loadFiles();
    }

    renderPagination() {
        const paginationContainer = document.getElementById('paginationContainer');
        if (!paginationContainer) return;

        const { currentPage, totalPages, total } = this.pagination;

        if (total === 0 || totalPages === 0) {
            paginationContainer.innerHTML = '';
            return;
        }

        let paginationHTML = '<div class="flex items-center justify-center text-sm text-gray-600 dark:text-gray-400">';

        const startItem = (currentPage - 1) * this.pagination.pageSize + 1;
        const endItem = Math.min(currentPage * this.pagination.pageSize, total);

        paginationHTML += '<div class="flex items-center space-x-1">';

        paginationHTML += `<span class="text-[10px] font-medium text-gray-500 dark:text-gray-500">${startItem}-${endItem}/${total}</span>`;

        if (currentPage > 2) {
            paginationHTML += `
                <button
                    onclick="app.goToPage(1)"
                    class="px-1 py-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition"
                    title="${this.i18n.t('firstPage') || '第一页'}"
                >
                    <i class="fas fa-fast-backward text-[10px]"></i>
                </button>
            `;
        }

        paginationHTML += `
            <button
                onclick="app.goToPage(${currentPage - 1})"
                class="px-1 py-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-30 disabled:cursor-not-allowed transition"
                ${currentPage === 1 ? 'disabled' : ''}
                title="${this.i18n.t('previousPage') || '上一页'}"
            >
                <i class="fas fa-chevron-left text-[10px]"></i>
            </button>
        `;

        paginationHTML += `
            <span class="px-2 py-0.5 rounded bg-blue-500 text-white text-[10px] font-semibold min-w-[24px] text-center">
                ${currentPage}
            </span>
        `;

        paginationHTML += `
            <button
                onclick="app.goToPage(${currentPage + 1})"
                class="px-1 py-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-30 disabled:cursor-not-allowed transition"
                ${currentPage === totalPages ? 'disabled' : ''}
                title="${this.i18n.t('nextPage') || '下一页'}"
            >
                <i class="fas fa-chevron-right text-[10px]"></i>
            </button>
        `;

        if (currentPage < totalPages - 1) {
            paginationHTML += `
                <button
                    onclick="app.goToPage(${totalPages})"
                    class="px-1 py-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition"
                    title="${this.i18n.t('lastPage') || '最后一页'}"
                >
                    <i class="fas fa-fast-forward text-[10px]"></i>
                </button>
            `;
        }

        paginationHTML += '</div></div>';
        paginationContainer.innerHTML = paginationHTML;
    }

    goToPage(page) {
        if (page < 1 || page > this.pagination.totalPages) return;
        this.pagination.currentPage = page;
        this.loadFiles();
    }

    renderFilteredFiles(files) {
        const fileList = document.getElementById('fileList');

        if (files.length === 0) {
            fileList.innerHTML = `
                <div class="h-full flex flex-col items-center justify-center text-gray-400 dark:text-gray-500">
                    <i class="fas fa-search text-3xl mb-2"></i>
                    <p class="text-xs">${this.i18n.t('noSearchResults')}</p>
                </div>
            `;
            return;
        }

        const tempFiles = this.files;
        this.files = files;
        this.renderFileList();
        this.files = tempFiles;
    }

    async updateStorageInfo() {
        try {
            const response = await fetch(`${this.apiEndpoint}/storage/quota`, {
                headers: {
                    ...this.auth.getAuthHeaders()
                }
            });
            const data = await response.json();

            const usedText = this.formatFileSize(data.totalUsed);
            document.getElementById('storageUsed').textContent = usedText;

            if (data.unlimited || !data.totalQuota) {
                document.getElementById('storageTotal').textContent = '∞';
            } else {
                const totalText = this.formatFileSize(data.totalQuota);
                document.getElementById('storageTotal').textContent = totalText;
            }
        } catch (error) {
            console.error('Failed to update storage info:', error);
            const totalSize = this.files.reduce((sum, file) => sum + file.size, 0);
            document.getElementById('storageUsed').textContent = this.formatFileSize(totalSize);
            document.getElementById('storageTotal').textContent = '10 GB';
        }
    }

    getFileIcon(type) {
        if (type.startsWith('image/')) return 'fa-file-image';
        if (type.startsWith('video/')) return 'fa-file-video';
        if (type.startsWith('audio/')) return 'fa-file-audio';
        if (type.includes('pdf')) return 'fa-file-pdf';
        if (type.includes('word')) return 'fa-file-word';
        if (type.includes('excel') || type.includes('spreadsheet')) return 'fa-file-excel';
        if (type.includes('powerpoint') || type.includes('presentation')) return 'fa-file-powerpoint';
        if (type.includes('zip') || type.includes('rar') || type.includes('7z')) return 'fa-file-archive';
        if (type.includes('text')) return 'fa-file-alt';
        return 'fa-file';
    }

    getFileIconColor(type) {
        if (type.startsWith('image/')) return 'text-green-600';
        if (type.startsWith('video/')) return 'text-purple-600';
        if (type.startsWith('audio/')) return 'text-pink-600';
        if (type.includes('pdf')) return 'text-red-600';
        if (type.includes('word')) return 'text-blue-600';
        if (type.includes('excel') || type.includes('spreadsheet')) return 'text-green-600';
        if (type.includes('powerpoint') || type.includes('presentation')) return 'text-orange-600';
        if (type.includes('zip') || type.includes('rar') || type.includes('7z')) return 'text-yellow-600';
        if (type.includes('text')) return 'text-gray-600';
        return 'text-gray-500';
    }

    escapeHtml(text) {
        if (!text) return '';
        const map = {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#039;'
        };
        return String(text).replace(/[&<>"']/g, m => map[m]);
    }

    formatFileSize(bytes) {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    formatDate(dateString) {
        const date = new Date(dateString);

        if (this.i18n.lang === 'zh') {
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            const hours = String(date.getHours()).padStart(2, '0');
            const minutes = String(date.getMinutes()).padStart(2, '0');
            return `${year}-${month}-${day} ${hours}:${minutes}`;
        } else {
            return date.toLocaleString('en-US', {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
        }
    }

    showToast(message, type = 'success') {
        const toast = document.getElementById('toast');
        const toastIcon = document.getElementById('toastIcon');
        const toastMessage = document.getElementById('toastMessage');

        const iconClasses = {
            success: 'fa-check-circle text-green-500',
            error: 'fa-times-circle text-red-500',
            warning: 'fa-exclamation-circle text-yellow-500',
            info: 'fa-info-circle text-blue-500'
        };

        toastIcon.className = `fas ${iconClasses[type]}`;
        toastMessage.textContent = message;

        toast.classList.remove('hidden');

        setTimeout(() => {
            toast.classList.add('hidden');
        }, 3000);
    }

    debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    isCodeFile(filename) {
        const codeExtensions = [
            'js', 'jsx', 'ts', 'tsx', 'py', 'java', 'cpp', 'c', 'h', 'hpp',
            'cs', 'php', 'rb', 'go', 'rs', 'swift', 'kt', 'scala',
            'html', 'css', 'scss', 'sass', 'less', 'xml', 'json', 'yaml', 'yml',
            'sh', 'bash', 'sql', 'r', 'lua', 'perl', 'dart', 'vue',
            'svelte', 'astro', 'prisma', 'graphql', 'proto'
        ];
        const ext = filename.split('.').pop().toLowerCase();
        return codeExtensions.includes(ext);
    }

    getCodeLanguage(filename) {
        const ext = filename.split('.').pop().toLowerCase();
        const languageMap = {
            'js': 'javascript',
            'jsx': 'javascript',
            'ts': 'typescript',
            'tsx': 'typescript',
            'py': 'python',
            'java': 'java',
            'cpp': 'cpp',
            'c': 'c',
            'h': 'c',
            'hpp': 'cpp',
            'cs': 'csharp',
            'php': 'php',
            'rb': 'ruby',
            'go': 'go',
            'rs': 'rust',
            'swift': 'swift',
            'kt': 'kotlin',
            'scala': 'scala',
            'html': 'html',
            'css': 'css',
            'scss': 'scss',
            'sass': 'sass',
            'less': 'less',
            'xml': 'xml',
            'json': 'json',
            'yaml': 'yaml',
            'yml': 'yaml',
            'sh': 'bash',
            'bash': 'bash',
            'sql': 'sql',
            'r': 'r',
            'lua': 'lua',
            'perl': 'perl',
            'dart': 'dart',
            'vue': 'vue',
            'svelte': 'svelte',
            'astro': 'astro',
            'prisma': 'prisma',
            'graphql': 'graphql',
            'proto': 'protobuf'
        };
        return languageMap[ext] || 'plaintext';
    }

    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

const app = new PebbleDrive();