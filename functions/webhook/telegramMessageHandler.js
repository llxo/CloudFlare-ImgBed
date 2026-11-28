import { getDatabase } from '../utils/databaseAdapter.js';
import { TelegramAPI } from '../utils/storage/telegramAPI.js';
import { addFileToIndex } from '../utils/indexManager.js';
import { parseImageDimensions } from './imageDimensions.js';
import { escapeHtml, sendTelegramHtml } from './telegramNotifier.js';
import {
    trackBatchArrival,
    releaseBatchArrival,
    tryAcquireWindowLeaderTask
} from './chatWindowDebouncer.js';

// ==================== 1. 内存级缓存（带 TTL 与容量上限） ====================
let cachedChannel = null;
let cachedChannelTime = 0;
const CHANNEL_CACHE_TTL_MS = 5 * 60 * 1000;

const chatDirCache = new Map(); // chatId -> { dir: string, ts: number }
const CHAT_DIR_CACHE_TTL_MS = 60 * 1000;
const CHAT_DIR_CACHE_MAX_SIZE = 500;

const RESERVED_KEY_PREFIXES = ['manage@', 'tg_', 'telegram_'];

function setChatDirCache(chatId, dir) {
    if (chatDirCache.has(chatId)) {
        chatDirCache.delete(chatId);
    } else if (chatDirCache.size >= CHAT_DIR_CACHE_MAX_SIZE) {
        const oldestKey = chatDirCache.keys().next().value;
        chatDirCache.delete(oldestKey);
    }
    chatDirCache.set(chatId, { dir, ts: Date.now() });
}

/**
 * 校验并规范化用户输入的上传目录，防止路径遍历与 D1 系统表前缀污染
 * @returns {{ ok: boolean, dir?: string, error?: string }}
 */
function sanitizeUploadDir(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || trimmed === '/' || trimmed.toLowerCase() === 'root') {
        return { ok: true, dir: '' };
    }

    const stripped = trimmed.replace(/^\/+|\/+$/g, '');
    if (!stripped) {
        return { ok: true, dir: '' };
    }
    if (stripped.length > 128) {
        return { ok: false, error: '目录路径长度不能超过 128 个字符' };
    }
    if (stripped.includes('\\') || /[\x00-\x1f\x7f<>:"|?*]/.test(stripped)) {
        return { ok: false, error: '目录名包含非法字符' };
    }

    const segments = stripped.split('/').filter(Boolean);
    if (segments.length > 5) {
        return { ok: false, error: '目录层级不能超过 5 层' };
    }
    for (const seg of segments) {
        if (seg === '.' || seg === '..' || seg.includes('..')) {
            return { ok: false, error: '目录名不能包含相对路径段 (..)' };
        }
    }

    const normalized = segments.join('/');
    const lower = normalized.toLowerCase();
    if (RESERVED_KEY_PREFIXES.some(prefix => lower.startsWith(prefix))) {
        return { ok: false, error: '目录名不能使用系统保留前缀 (manage@ / tg_ / telegram_)' };
    }

    return { ok: true, dir: normalized };
}

/**
 * 校验当前会话是否被允许：
 * - 若配置了非空 allowedChatIds，则严格按白名单校验（chat.id 或 from.id）
 * - 默认未配置 allowedChatIds 时，仅放行目标渠道自身的 channel.chatId（严格限制在渠道对应群/会话内）
 */
export function isAuthorizedChat(message, config, channel) {
    const chatId = message.chat?.id != null ? String(message.chat.id) : '';
    const fromId = message.from?.id != null ? String(message.from.id) : '';
    const allowed = config?.allowedChatIds;

    if (Array.isArray(allowed) && allowed.length > 0) {
        return (chatId !== '' && allowed.includes(chatId)) || (fromId !== '' && allowed.includes(fromId));
    }

    const channelChatId = channel?.chatId != null ? String(channel.chatId).trim() : '';
    if (!channelChatId) {
        return false;
    }
    if (channelChatId.startsWith('@')) {
        const chatUsername = message.chat?.username ? String(message.chat.username).toLowerCase() : '';
        return chatUsername !== '' && chatUsername === channelChatId.slice(1).toLowerCase();
    }
    return chatId !== '' && chatId === channelChatId;
}

/**
 * 极速获取 Telegram 渠道配置（绝大多数请求 0ms 直接命中内存）
 */
async function getFastTelegramChannel(db, channelName) {
    const now = Date.now();
    if (cachedChannel && cachedChannel.name === channelName && (now - cachedChannelTime < CHANNEL_CACHE_TTL_MS)) {
        return cachedChannel;
    }

    const uploadConfigStr = await db.get('manage@sysConfig@upload');
    if (!uploadConfigStr) return null;

    try {
        const uploadConfig = JSON.parse(uploadConfigStr);
        const channels = uploadConfig.telegram?.channels || [];
        const channel = channels.find(ch => ch.name === channelName) || channels[0];
        if (channel) {
            cachedChannel = channel;
            cachedChannelTime = now;
        }
        return channel;
    } catch (_) {
        return null;
    }
}

/**
 * 获取会话上传目录（带 TTL 的内存缓存）
 */
async function getFastChatDir(db, chatId) {
    const cached = chatDirCache.get(chatId);
    if (cached && (Date.now() - cached.ts < CHAT_DIR_CACHE_TTL_MS)) {
        return cached.dir;
    }

    const raw = await db.get(`telegram_upload_dir_${chatId}`);
    const checked = sanitizeUploadDir(raw);
    const normalized = checked.ok ? checked.dir : '';
    setChatDirCache(chatId, normalized);
    return normalized;
}

/**
 * 根据 MIME 或文件名快速推导扩展名（0ms 纯计算）
 */
function getQuickExtension(fileName, fileType) {
    if (fileName && fileName.includes('.')) {
        const ext = fileName.split('.').pop().toLowerCase();
        if (ext && /^[a-z0-9]{1,5}$/.test(ext)) return ext;
    }
    const mimeMap = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/svg+xml': 'svg',
        'image/bmp': 'bmp'
    };
    return mimeMap[fileType] || 'jpg';
}

/**
 * 处理文本指令 (/dir, /help, /start)
 */
async function handleCommand(db, telegramAPI, chatId, text) {
    const parts = text.trim().split(/\s+/);
    const command = parts[0].split('@')[0].toLowerCase();

    if (command === '/dir') {
        if (parts.length < 2) {
            const currentDir = await getFastChatDir(db, chatId);
            const dirDisplay = currentDir ? `/${currentDir}/` : '/';
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `📁 <b>当前上传目录</b>: <code>${escapeHtml(dirDisplay)}</code>\n\n` +
                `修改目录: <code>/dir 目录名</code>\n` +
                `重置根目录: <code>/dir /</code>`
            );
            return true;
        }

        const checked = sanitizeUploadDir(parts.slice(1).join(' '));
        if (!checked.ok) {
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `❌ <b>目录设置失败</b>: ${escapeHtml(checked.error)}`
            );
            return true;
        }

        const dirName = checked.dir;
        setChatDirCache(chatId, dirName);
        if (dirName) {
            await db.put(`telegram_upload_dir_${chatId}`, dirName);
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `✅ 上传目录已设置为: <code>/${escapeHtml(dirName)}/</code>`
            );
        } else {
            await db.delete(`telegram_upload_dir_${chatId}`);
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `✅ 上传目录已重置为根目录 <code>/</code>`
            );
        }
        return true;
    }

    if (command === '/help' || command === '/start') {
        const currentDir = await getFastChatDir(db, chatId);
        const dirDisplay = currentDir ? `/${currentDir}/` : '/';
        await sendTelegramHtml(
            telegramAPI,
            chatId,
            `🤖 <b>Cloudflare-ImgBed 图床机器人已就绪</b>\n\n` +
            `📌 <b>使用说明</b>：\n` +
            `• 直接发送图片或原图文档，将自动秒级保存。\n` +
            `• 相同图片基于永久全局唯一指纹自动去重。\n\n` +
            `📁 <b>当前存储目录</b>: <code>${escapeHtml(dirDisplay)}</code>\n` +
            `• 切换目录: <code>/dir 目录名</code>\n` +
            `• 重置目录: <code>/dir /</code>`
        );
        return true;
    }

    return false;
}

/**
 * 提取消息中的图片媒体信息（Photo / Document）
 */
function extractImageMedia(message) {
    if (message.photo && Array.isArray(message.photo) && message.photo.length > 0) {
        const largestPhoto = message.photo[message.photo.length - 1];
        return {
            isDocument: false,
            fileId: largestPhoto.file_id,
            fileUniqueId: largestPhoto.file_unique_id,
            fileSize: largestPhoto.file_size || 0,
            fileType: 'image/jpeg',
            fileName: `photo_${Date.now()}.${getQuickExtension(null, 'image/jpeg')}`,
            width: (largestPhoto.width && largestPhoto.height) ? largestPhoto.width : null,
            height: (largestPhoto.width && largestPhoto.height) ? largestPhoto.height : null
        };
    }

    if (message.document && message.document.mime_type?.startsWith('image/')) {
        const doc = message.document;
        return {
            isDocument: true,
            fileId: doc.file_id,
            fileUniqueId: doc.file_unique_id,
            fileSize: doc.file_size || 0,
            fileType: doc.mime_type,
            fileName: doc.file_name || `document_${Date.now()}.${getQuickExtension(null, doc.mime_type)}`,
            width: (doc.thumbnail?.width && doc.thumbnail?.height) ? doc.thumbnail.width : null,
            height: (doc.thumbnail?.width && doc.thumbnail?.height) ? doc.thumbnail.height : null
        };
    }

    return null;
}

/**
 * 极致轻量化的 Telegram Webhook 消息处理器
 */
export async function handleTelegramMessage(context, update, config) {
    const { env } = context;
    const message = update?.message;
    if (!message || !message.chat) {
        return { success: false, reason: 'no_message' };
    }

    const isCommand = Boolean(message.text && message.text.startsWith('/'));
    const media = isCommand ? null : extractImageMedia(message);
    if (!isCommand && !media) {
        return { success: false, reason: 'not_image' };
    }

    const chatId = message.chat.id.toString();
    const db = getDatabase(env);
    const channel = await getFastTelegramChannel(db, config.targetChannel);
    if (!channel) {
        return { success: false, reason: 'channel_not_found' };
    }

    if (!isAuthorizedChat(message, config, channel)) {
        return { success: false, reason: 'unauthorized_chat' };
    }

    // ==================== 2. 指令交互 (/dir, /help, /start) ====================
    if (isCommand) {
        const telegramAPI = new TelegramAPI(channel.botToken, channel.proxyUrl || '');
        const handled = await handleCommand(db, telegramAPI, chatId, message.text);
        if (handled) {
            return { success: true, reason: 'command_handled' };
        }
        return { success: false, reason: 'not_image' };
    }

    // ==================== 3. 媒体解析 (Photo / Document) ====================
    const { isDocument, fileId, fileUniqueId, fileSize, fileName, fileType } = media;
    let { width, height } = media;

    const mediaGroupId = message.media_group_id || null;
    const windowKey = `tg_win_${chatId}`;
    const lockKey = `tg_win_lock_${chatId}`;
    const scope = `tg_pending:${chatId}`;
    const itemPrefix = `tg_pending_${chatId}_`;
    const arrivalTs = Date.now();
    trackBatchArrival(windowKey);

    let leaderTask = null;
    try {
        // ==================== 4. 并行加速：去重检查 + 目录读取 ====================
        const [existingFileId, uploadDir] = await Promise.all([
            db.findByTgFile(fileUniqueId, fileId),
            getFastChatDir(db, chatId)
        ]);

        const telegramAPI = new TelegramAPI(channel.botToken, channel.proxyUrl || '');
        const uniqueIndex = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const tsPart = String(arrivalTs).padStart(14, '0');
        const msgIdPart = String(message.message_id || 0).padStart(12, '0');
        const pendingItemKey = `${itemPrefix}${tsPart}_${msgIdPart}_${uniqueIndex}`;

        // 命中秒级去重：静默记入当前聊天窗口队列，汇总时一并反馈
        if (existingFileId) {
            await db.addTgPendingItem(pendingItemKey, scope, {
                status: 'dedup',
                id: existingFileId,
                fileName,
                uploadDir,
                messageId: message.message_id || 0,
                ts: arrivalTs
            });
            leaderTask = await tryAcquireWindowLeaderTask({ db, telegramAPI, chatId, windowKey, lockKey, itemPrefix, scope });
            return { success: false, reason: 'already_saved', existingFileId };
        }

        // ==================== 5. 极速生成 ID 并原子占位去重索引（防并发 TOCTOU） ====================
        const ext = getQuickExtension(fileName, fileType);
        const fullId = uploadDir ? `${uploadDir}/${uniqueIndex}.${ext}` : `${uniqueIndex}.${ext}`;
        const directory = uploadDir ? `${uploadDir}/` : '';

        const reservation = await db.tryReserveTgDedup(fileUniqueId, fileId, fullId);
        if (!reservation.reserved) {
            await db.addTgPendingItem(pendingItemKey, scope, {
                status: 'dedup',
                id: reservation.existingId || fullId,
                fileName,
                uploadDir,
                messageId: message.message_id || 0,
                ts: arrivalTs
            });
            leaderTask = await tryAcquireWindowLeaderTask({ db, telegramAPI, chatId, windowKey, lockKey, itemPrefix, scope });
            return { success: false, reason: 'already_saved', existingFileId: reservation.existingId };
        }

        // 若为原图文档，流式读取前 64KB 二进制解析真实原始宽高
        if (isDocument && fileType.startsWith('image/')) {
            try {
                const headerBuffer = await telegramAPI.getFileHeader(fileId, 65536);
                if (headerBuffer) {
                    const dimensions = parseImageDimensions(headerBuffer);
                    if (dimensions && dimensions.width && dimensions.height) {
                        width = dimensions.width;
                        height = dimensions.height;
                    }
                }
            } catch (err) {
                console.error('[TelegramBot] Failed to parse document image dimensions:', err);
            }
        }

        const metadata = {
            Channel: 'TelegramNew',
            ChannelName: channel.name || config.targetChannel,
            TgFileId: fileId,
            TgFileUniqueId: fileUniqueId || null,
            TgChatId: chatId,
            TgBotToken: channel.botToken,
            FileName: fileName,
            FileType: fileType,
            FileSize: (fileSize / 1024 / 1024).toFixed(2),
            FileSizeBytes: fileSize,
            UploadIP: 'Bot',
            TimeStamp: Date.now(),
            Label: 'None',
            Directory: directory,
            Tags: [],
            MediaGroupId: mediaGroupId
        };
        if (width && height) {
            metadata.Width = width;
            metadata.Height = height;
        }
        if (channel.proxyUrl) {
            metadata.TgProxyUrl = channel.proxyUrl;
        }

        // ==================== 6. 主记录落盘（失败则回滚去重占位），随后更新前端索引 ====================
        try {
            await db.put(fullId, '', { metadata });
        } catch (error) {
            console.error('[TelegramBot] Failed to persist file:', error);
            await db.deleteTgDedup(fileUniqueId, fileId).catch(() => {});
            await db.addTgPendingItem(pendingItemKey, scope, {
                status: 'error',
                id: null,
                fileName,
                uploadDir,
                error: error.message || 'database_error',
                messageId: message.message_id || 0,
                ts: arrivalTs
            }).catch(() => {});
            leaderTask = await tryAcquireWindowLeaderTask({ db, telegramAPI, chatId, windowKey, lockKey, itemPrefix, scope }).catch(() => null);
            return { success: false, reason: 'database_error', error: error.message };
        }

        // 前端索引更新失败不回滚主记录，记录告警避免误报“保存失败”
        await addFileToIndex(context, fullId, metadata).catch(err => {
            console.error('[TelegramBot] addFileToIndex failed after persist:', err);
        });

        // ==================== 7. 静默入队并触发时间窗汇总（零轮询，无占位提示） ====================
        await db.addTgPendingItem(pendingItemKey, scope, {
            status: 'ok',
            id: fullId,
            sizeBytes: fileSize,
            sizeMB: metadata.FileSize,
            width,
            height,
            uploadDir,
            fileName,
            messageId: message.message_id || 0,
            ts: arrivalTs
        });
        leaderTask = await tryAcquireWindowLeaderTask({ db, telegramAPI, chatId, windowKey, lockKey, itemPrefix, scope });

        return {
            success: true,
            fileId: fullId,
            metadata,
            mediaGroupId
        };
    } finally {
        // 先释放本地在途计数，再仅在 Leader 自己的顶层 waitUntil(task) 内执行休眠与汇总
        releaseBatchArrival(windowKey);
        if (leaderTask) {
            await leaderTask();
        }
    }
}
