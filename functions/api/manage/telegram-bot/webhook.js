import { getDatabase } from '../../../utils/databaseAdapter.js';
import { TelegramAPI } from '../../../utils/storage/telegramAPI.js';
import { invalidateWebhookConfigCache } from '../../../webhook/telegram.js';

const WEBHOOK_CONFIG_KEY = 'manage@sysConfig@telegram@webhook';
const SECRET_TOKEN_REGEX = /^[A-Za-z0-9_-]{1,256}$/;

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

function isValidSecretToken(token) {
    return typeof token === 'string' && SECRET_TOKEN_REGEX.test(token);
}

function isValidWebhookUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

function normalizeAllowedChatIds(raw) {
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
    return [...new Set(list.map(item => String(item).trim()).filter(Boolean))];
}

/**
 * 获取 Telegram 渠道配置
 */
async function getTelegramChannel(db, channelName) {
    const uploadConfigStr = await db.get('manage@sysConfig@upload');
    if (!uploadConfigStr) {
        return null;
    }

    const uploadConfig = JSON.parse(uploadConfigStr);
    const channels = uploadConfig.telegram?.channels || [];

    return channels.find(ch => ch.name === channelName) || null;
}

/**
 * 解析目标渠道并校验 botToken，返回 TelegramAPI 实例或错误 Response
 */
async function resolveChannelClient(db, targetChannel) {
    if (!targetChannel) {
        return { errorResponse: jsonResponse({ error: 'Target channel is required' }, 400) };
    }
    const channelConfig = await getTelegramChannel(db, targetChannel);
    if (!channelConfig) {
        return { errorResponse: jsonResponse({ error: `Channel not found: ${targetChannel}` }, 404) };
    }
    if (!channelConfig.botToken) {
        return { errorResponse: jsonResponse({ error: 'Bot token not found in channel config' }, 400) };
    }
    return {
        channelConfig,
        telegramAPI: new TelegramAPI(channelConfig.botToken, channelConfig.proxyUrl || '')
    };
}

/**
 * Telegram Bot Webhook 管理 API
 * 支持设置、删除、查询 Webhook
 */
export async function onRequest(context) {
    const { request, env } = context;
    const url = new URL(request.url);
    const db = getDatabase(env);

    // GET 方法：查询 Webhook 状态或配置
    if (request.method === 'GET') {
        const action = url.searchParams.get('action');

        if (action === 'getWebhookInfo') {
            return await getWebhookInfo(db);
        }
        return await getWebhookConfig(db);
    }

    // POST 方法：设置或删除 Webhook
    if (request.method === 'POST') {
        let body;
        try {
            body = await request.json();
        } catch (_) {
            return jsonResponse({ error: 'Invalid JSON body' }, 400);
        }

        if (!body || typeof body !== 'object') {
            return jsonResponse({ error: 'Request body must be a JSON object' }, 400);
        }

        const action = body.action;
        if (action === 'setWebhook') {
            return await setWebhook(db, body);
        } else if (action === 'deleteWebhook') {
            return await deleteWebhook(db);
        } else if (action === 'saveConfig') {
            return await saveWebhookConfig(db, body);
        }
        return jsonResponse({ error: 'Invalid action' }, 400);
    }

    return new Response('Method not allowed', { status: 405 });
}

/**
 * 获取本地 Webhook 配置
 */
async function getWebhookConfig(db) {
    try {
        const configStr = await db.get(WEBHOOK_CONFIG_KEY);
        const config = configStr ? JSON.parse(configStr) : {
            enabled: false,
            secretToken: '',
            targetChannel: '',
            allowedChatIds: []
        };

        return jsonResponse(config);
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}

/**
 * 保存 Webhook 配置
 */
async function saveWebhookConfig(db, body) {
    try {
        const enabled = Boolean(body.enabled);
        const secretToken = typeof body.secretToken === 'string' ? body.secretToken.trim() : '';
        const targetChannel = typeof body.targetChannel === 'string' ? body.targetChannel.trim() : '';
        const allowedChatIds = normalizeAllowedChatIds(body.allowedChatIds);

        if (secretToken && !isValidSecretToken(secretToken)) {
            return jsonResponse({
                error: 'Invalid secretToken: only A-Z, a-z, 0-9, _ and - (1-256 chars) are allowed'
            }, 400);
        }

        if (enabled) {
            if (!secretToken || !targetChannel) {
                return jsonResponse({
                    error: 'secretToken and targetChannel are required when enabling webhook'
                }, 400);
            }
            const resolved = await resolveChannelClient(db, targetChannel);
            if (resolved.errorResponse) return resolved.errorResponse;
        }

        const config = {
            enabled,
            secretToken,
            targetChannel,
            allowedChatIds
        };

        await db.put(WEBHOOK_CONFIG_KEY, JSON.stringify(config));
        invalidateWebhookConfigCache();

        return jsonResponse({ success: true, config });
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}

/**
 * 设置 Telegram Webhook
 */
async function setWebhook(db, body) {
    try {
        const { webhookUrl, secretToken, targetChannel } = body;

        if (!webhookUrl || !secretToken || !targetChannel) {
            return jsonResponse({
                error: 'Missing required parameters: webhookUrl, secretToken, targetChannel'
            }, 400);
        }

        if (!isValidWebhookUrl(webhookUrl)) {
            return jsonResponse({
                error: 'Invalid webhookUrl: must be a valid HTTPS URL'
            }, 400);
        }

        if (!isValidSecretToken(secretToken)) {
            return jsonResponse({
                error: 'Invalid secretToken: only A-Z, a-z, 0-9, _ and - (1-256 chars) are allowed'
            }, 400);
        }

        const resolved = await resolveChannelClient(db, targetChannel);
        if (resolved.errorResponse) return resolved.errorResponse;

        const result = await resolved.telegramAPI.setWebhook(webhookUrl, secretToken);

        if (result.ok) {
            // 保留已配置的 allowedChatIds（若本次未传）
            let allowedChatIds;
            if (body.allowedChatIds !== undefined) {
                allowedChatIds = normalizeAllowedChatIds(body.allowedChatIds);
            } else {
                const prevRaw = await db.get(WEBHOOK_CONFIG_KEY);
                const prev = prevRaw ? JSON.parse(prevRaw) : {};
                allowedChatIds = normalizeAllowedChatIds(prev.allowedChatIds);
            }

            const config = {
                enabled: true,
                secretToken,
                targetChannel,
                allowedChatIds
            };
            await db.put(WEBHOOK_CONFIG_KEY, JSON.stringify(config));
            invalidateWebhookConfigCache();

            return jsonResponse({
                success: true,
                result,
                config
            });
        }

        return jsonResponse({
            success: false,
            error: result.description || 'Failed to set webhook'
        }, 400);
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}

/**
 * 删除 Telegram Webhook
 */
async function deleteWebhook(db) {
    try {
        const configStr = await db.get(WEBHOOK_CONFIG_KEY);
        if (!configStr) {
            return jsonResponse({ error: 'Webhook not configured' }, 404);
        }

        const config = JSON.parse(configStr);
        const resolved = await resolveChannelClient(db, config.targetChannel);
        if (resolved.errorResponse) return resolved.errorResponse;

        const result = await resolved.telegramAPI.deleteWebhook();

        if (result.ok) {
            config.enabled = false;
            await db.put(WEBHOOK_CONFIG_KEY, JSON.stringify(config));
            invalidateWebhookConfigCache();

            return jsonResponse({ success: true, result });
        }

        return jsonResponse({
            success: false,
            error: result.description || 'Failed to delete webhook'
        }, 400);
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}

/**
 * 查询 Telegram Webhook 状态
 */
async function getWebhookInfo(db) {
    try {
        const configStr = await db.get(WEBHOOK_CONFIG_KEY);
        if (!configStr) {
            return jsonResponse({ error: 'Webhook not configured' }, 404);
        }

        const config = JSON.parse(configStr);
        const resolved = await resolveChannelClient(db, config.targetChannel);
        if (resolved.errorResponse) return resolved.errorResponse;

        const result = await resolved.telegramAPI.getWebhookInfo();

        return jsonResponse({
            success: true,
            localConfig: config,
            telegramInfo: result
        });
    } catch (error) {
        return jsonResponse({ error: error.message }, 500);
    }
}
