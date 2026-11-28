/**
 * 数据库适配器
 * 提供统一的接口，可以在KV和D1之间切换
 */

import { D1Database } from './d1Database.js';
import { getExpiresAt, buildExpiryMarkerKey } from './fileExpiryHelpers.js';

const kvBatchLeaders = new Set();

/**
 * 创建数据库适配器
 * @param {Object} env - 环境变量
 * @returns {Object} 数据库适配器实例
 */
export function createDatabaseAdapter(env) {
    // 检查是否配置了数据库
    if (env.img_url && typeof env.img_url.get === 'function') {
        // 使用KV存储
        return new KVAdapter(env.img_url);
    } else if (env.img_d1 && typeof env.img_d1.prepare === 'function') {
        // 使用D1数据库
        return new D1Database(env.img_d1);
    } else {
        console.error('No database configured. Please configure either KV (env.img_url) or D1 (env.img_d1).');
        return null;
    }
}

/**
 * KV适配器类
 * 保持与原有KV接口的兼容性
 */
class KVAdapter {
    constructor(kv) {
        this.kv = kv;
    }

    // 直接代理到KV的方法
    async put(key, value, options) {
        options = options || {};
        // 有效期文件记录先写到期标记再写记录：标记写入失败时记录不会写入，不会出现清理任务找不到的文件；
        // 记录写入失败留下的标记，清理时发现记录不存在会删除。所有写入记录的路径（上传、修改、移动、恢复）都经过这里
        const expiresAt = key.startsWith('manage@') ? null : getExpiresAt(options.metadata);
        if (expiresAt !== null) {
            await this.kv.put(buildExpiryMarkerKey(expiresAt, key), '');
        }
        return await this.kv.put(key, value, options);
    }

    async get(key, options) {
        options = options || {};
        return await this.kv.get(key, options);
    }

    async getWithMetadata(key, options) {
        options = options || {};
        return await this.kv.getWithMetadata(key, options);
    }

    async delete(key, options) {
        options = options || {};
        return await this.kv.delete(key, options);
    }

    async list(options) {
        options = options || {};
        return await this.kv.list(options);
    }

    // 通过 Telegram FileUniqueId 或 FileId 查找已有文件（去重用）
    async findByTgFile(fileUniqueId, fileId) {
        if (fileUniqueId) {
            const byUnique = await this.kv.get(`tg_dedup_u_${fileUniqueId}`);
            if (byUnique) return byUnique;
        }
        if (fileId) {
            const byId = await this.kv.get(`tg_dedup_${fileId}`);
            if (byId) return byId;
        }
        return null;
    }

    // 尝试占位去重索引（KV 无原生原子 INSERT OR IGNORE，采用查后写）
    async tryReserveTgDedup(fileUniqueId, fileId, fullId) {
        const existingId = await this.findByTgFile(fileUniqueId, fileId);
        if (existingId) {
            return { reserved: false, existingId };
        }
        await this.saveTgDedup(fileUniqueId, fileId, fullId);
        return { reserved: true, existingId: null };
    }

    // 保存 Telegram 去重反向索引（同时记录 UniqueId 与 FileId）
    async saveTgDedup(fileUniqueId, fileId, fullId) {
        const promises = [];
        if (fileUniqueId) {
            promises.push(this.kv.put(`tg_dedup_u_${fileUniqueId}`, fullId));
        }
        if (fileId) {
            promises.push(this.kv.put(`tg_dedup_${fileId}`, fullId));
        }
        await Promise.all(promises);
    }

    // 删除 Telegram 去重反向索引（用于写入失败回滚）
    async deleteTgDedup(fileUniqueId, fileId) {
        const promises = [];
        if (fileUniqueId) {
            promises.push(this.kv.delete(`tg_dedup_u_${fileUniqueId}`));
            promises.push(this.kv.delete(`tg_dedup_${fileUniqueId}`));
        }
        if (fileId) {
            promises.push(this.kv.delete(`tg_dedup_${fileId}`));
        }
        await Promise.all(promises);
    }

    // 抢占 Telegram 聊天窗口汇总锁（同一 isolate 内存互斥 + KV 过期检查 + ownerToken）
    async tryAcquireTgWindowLock(lockKey, ttlMs = 60000, ownerToken = '') {
        if (kvBatchLeaders.has(lockKey)) {
            return false;
        }
        kvBatchLeaders.add(lockKey);
        let acquired = false;
        try {
            const now = Date.now();
            const existingRaw = await this.kv.get(lockKey);
            if (existingRaw) {
                try {
                    const existing = JSON.parse(existingRaw);
                    if ((existing.expiresAt || 0) > now) {
                        return false;
                    }
                } catch (_) {
                    return false;
                }
            }
            const ttlSeconds = Math.max(60, Math.ceil(ttlMs / 1000));
            await this.kv.put(lockKey, JSON.stringify({
                expiresAt: now + ttlMs,
                ownerToken: ownerToken || ''
            }), { expirationTtl: ttlSeconds });
            acquired = true;
            return true;
        } finally {
            if (!acquired) {
                kvBatchLeaders.delete(lockKey);
            }
        }
    }

    async releaseTgWindowLock(lockKey, ownerToken = '') {
        kvBatchLeaders.delete(lockKey);
        if (ownerToken) {
            const existingRaw = await this.kv.get(lockKey);
            if (!existingRaw) return;
            try {
                const existing = JSON.parse(existingRaw);
                if (existing.ownerToken && existing.ownerToken !== ownerToken) {
                    return;
                }
            } catch (_) {
                return;
            }
        }
        await this.kv.delete(lockKey);
    }

    // 写入单张待汇总条目（KV 按独立键存储，_scope 供 D1 适配器接口对齐）
    async addTgPendingItem(itemKey, _scope, itemData) {
        await this.kv.put(itemKey, JSON.stringify(itemData), { expirationTtl: 3600 });
    }

    // 列出当前会话待汇总条目（KV 按前缀扫描，_scope 供 D1 适配器接口对齐）
    async listTgPendingItems(itemPrefix, _scope) {
        const keys = [];
        let cursor = undefined;
        do {
            const res = await this.kv.list({ prefix: itemPrefix, cursor });
            if (res?.keys?.length) {
                keys.push(...res.keys.map(k => k.name));
            }
            cursor = res?.list_complete ? undefined : res?.cursor;
        } while (cursor);

        keys.sort();
        const values = await Promise.all(keys.map(k => this.kv.get(k)));
        const items = [];
        for (let i = 0; i < keys.length; i++) {
            const raw = values[i];
            if (!raw) continue;
            try {
                items.push({ key: keys[i], data: JSON.parse(raw) });
            } catch (_) {}
        }
        return items;
    }

    // 移除已汇总条目并返回数据
    async claimTgPendingItems(items) {
        if (!items || items.length === 0) return [];
        await Promise.all(items.map(item => this.kv.delete(item.key)));
        return items.map(item => item.data);
    }

    // 为了兼容性，添加一些别名方法
    async putFile(fileId, value, options) {
        return await this.put(fileId, value, options);
    }

    async getFile(fileId, options) {
        const result = await this.getWithMetadata(fileId, options);
        return result;
    }

    async getFileWithMetadata(fileId, options) {
        return await this.getWithMetadata(fileId, options);
    }

    async deleteFile(fileId, options) {
        return await this.delete(fileId, options);
    }

    async listFiles(options) {
        return await this.list(options);
    }

    async putSetting(key, value, options) {
        return await this.put(key, value, options);
    }

    async getSetting(key, options) {
        return await this.get(key, options);
    }

    async deleteSetting(key, options) {
        return await this.delete(key, options);
    }

    async listSettings(options) {
        return await this.list(options);
    }

    async putIndexOperation(operationId, operation, options) {
        const key = 'manage@index@operation_' + operationId;
        return await this.put(key, JSON.stringify(operation), options);
    }

    async getIndexOperation(operationId, options) {
        const key = 'manage@index@operation_' + operationId;
        const result = await this.get(key, options);
        return result ? JSON.parse(result) : null;
    }

    async deleteIndexOperation(operationId, options) {
        const key = 'manage@index@operation_' + operationId;
        return await this.delete(key, options);
    }

    async listIndexOperations(options) {
        const listOptions = Object.assign({}, options, {
            prefix: 'manage@index@operation_'
        });
        const result = await this.list(listOptions);
        
        // 转换格式以匹配D1Database的返回格式
        const operations = [];
        for (const item of result.keys) {
            const operationData = await this.get(item.name);
            if (operationData) {
                const operation = JSON.parse(operationData);
                operations.push({
                    id: item.name.replace('manage@index@operation_', ''),
                    type: operation.type,
                    timestamp: operation.timestamp,
                    data: operation.data,
                    processed: false // KV中没有这个字段，默认为false
                });
            }
        }
        
        return operations;
    }
}

/**
 * 获取数据库实例的便捷函数
 * 这个函数可以在整个应用中使用，确保一致的数据库访问
 * @param {Object} env - 环境变量
 * @returns {Object} 数据库实例
 */
export function getDatabase(env) {
    var adapter = createDatabaseAdapter(env);
    if (!adapter) {
        throw new Error('Database not configured. Please configure D1 database (env.img_d1) or KV storage (env.img_url).');
    }
    return adapter;
}

/**
 * 检查数据库配置
 * @param {Object} env - 环境变量
 * @returns {Object} 配置信息
 */
export function checkDatabaseConfig(env) {
    var hasD1 = env.img_d1 && typeof env.img_d1.prepare === 'function';
    var hasKV = env.img_url && typeof env.img_url.get === 'function';

    return {
        hasD1: hasD1,
        hasKV: hasKV,
        usingD1: hasD1,
        usingKV: !hasD1 && hasKV,
        configured: hasD1 || hasKV
    };
}
