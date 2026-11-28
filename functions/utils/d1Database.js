/**
 * D1 数据库操作工具类
 */

class D1Database {
    constructor(db) {
        this.db = db;
    }
}

// ==================== 文件操作 ====================

/**
 * 保存文件记录 (替代 KV.put)
 */
D1Database.prototype.putFile = function(fileId, value, options) {
    value = value || '';
    options = options || {};
    var metadata = options.metadata || {};
    
    // 从metadata中提取字段用于索引
    var extractedFields = this.extractMetadataFields(metadata);
    
    var stmt = this.db.prepare(
        'INSERT OR REPLACE INTO files (' +
        'id, value, metadata, file_name, file_type, file_size, ' +
        'upload_ip, upload_address, list_type, timestamp, ' +
        'label, directory, channel, channel_name, ' +
        'tg_file_id, tg_chat_id, tg_bot_token, is_chunked' +
        ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    
    return stmt.bind(
        fileId,
        value,
        JSON.stringify(metadata),
        extractedFields.fileName,
        extractedFields.fileType,
        extractedFields.fileSize,
        extractedFields.uploadIP,
        extractedFields.uploadAddress,
        extractedFields.listType,
        extractedFields.timestamp,
        extractedFields.label,
        extractedFields.directory,
        extractedFields.channel,
        extractedFields.channelName,
        extractedFields.tgFileId,
        extractedFields.tgChatId,
        extractedFields.tgBotToken,
        extractedFields.isChunked
    ).run();
};

/**
 * 获取文件记录 (替代 KV.get)
 */
D1Database.prototype.getFile = function(fileId) {
    var self = this;
    var stmt = this.db.prepare('SELECT * FROM files WHERE id = ?');
    return stmt.bind(fileId).first().then(function(result) {
        if (!result) return null;
        
        return {
            value: result.value,
            metadata: JSON.parse(result.metadata || '{}')
        };
    });
};

/**
 * 获取文件记录包含元数据 (替代 KV.getWithMetadata)
 */
D1Database.prototype.getFileWithMetadata = function(fileId) {
    return this.getFile(fileId);
};

/**
 * 删除文件记录 (替代 KV.delete)
 */
D1Database.prototype.deleteFile = function(fileId) {
    var stmt = this.db.prepare('DELETE FROM files WHERE id = ?');
    return stmt.bind(fileId).run();
};

/**
 * 列出文件 (替代 KV.list)
 */
D1Database.prototype.listFiles = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var limit = options.limit || 1000;
    var cursor = options.cursor || null;
    
    var query = 'SELECT id, metadata FROM files';
    var params = [];
    
    if (prefix) {
        query += ' WHERE id LIKE ?';
        params.push(prefix + '%');
    }
    
    if (cursor) {
        query += prefix ? ' AND' : ' WHERE';
        query += ' id > ?';
        params.push(cursor);
    }
    
    query += ' ORDER BY id LIMIT ?';
    params.push(limit + 1);
    
    var stmt = this.db.prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        var hasMore = results.length > limit;
        if (hasMore) {
            results.pop();
        }

        var keys = results.map(function(row) {
            return {
                name: row.id,
                metadata: JSON.parse(row.metadata || '{}')
            };
        });
        
        return {
            keys: keys,
            cursor: hasMore && keys.length > 0 ? keys[keys.length - 1].name : null,
            list_complete: !hasMore
        };
    });
};

/**
 * 列出已到期的文件，按到期时间升序；跳过删除失败后仍在等待重试的文件
 * 条件必须与 idx_files_expires 的表达式一致才能走索引，只读取已到期的行
 */
D1Database.prototype.listExpiredFiles = function(now, limit) {
    var stmt = this.db.prepare(
        "SELECT id, value, metadata FROM files WHERE json_extract(metadata, '$.ExpiresAt') <= ? " +
        "AND COALESCE(json_extract(metadata, '$.ExpiryCleanupRetryAt'), 0) <= ? " +
        "ORDER BY json_extract(metadata, '$.ExpiresAt') LIMIT ?"
    );
    return stmt.bind(now, now, limit).all().then(function(response) {
        return (response.results || []).map(function(row) {
            return {
                id: row.id,
                value: row.value,
                metadata: JSON.parse(row.metadata || '{}')
            };
        });
    });
};

/**
 * 仅当记录仍是确认时的版本（到期时间和上传时间都相同）才删除（有效期清理用），返回是否已删除
 * 记录在清理期间被续期、改为永久或被同名上传替换时保留
 */
D1Database.prototype.deleteExpiredFileIfUnchanged = function(fileId, expiresAt, timeStamp) {
    var stmt = this.db.prepare(
        "DELETE FROM files WHERE id = ? AND json_extract(metadata, '$.ExpiresAt') = ? " +
        "AND json_extract(metadata, '$.TimeStamp') IS ?"
    );
    return stmt.bind(fileId, expiresAt, timeStamp === undefined ? null : timeStamp).run().then(function(result) {
        return Boolean(result && result.meta && result.meta.changes > 0);
    });
};

/**
 * 删除失败的到期文件推迟到 retryAt 再处理，避免持续失败的文件一直占据每次清理的批次
 * 只在记录仍是确认时的版本（到期时间和上传时间相同）时写入
 */
D1Database.prototype.deferExpiredFileCleanup = function(fileId, expiresAt, timeStamp, retryAt) {
    var stmt = this.db.prepare(
        "UPDATE files SET metadata = json_set(metadata, '$.ExpiryCleanupRetryAt', ?) " +
        "WHERE id = ? AND json_extract(metadata, '$.ExpiresAt') = ? AND json_extract(metadata, '$.TimeStamp') IS ?"
    );
    return stmt.bind(retryAt, fileId, expiresAt, timeStamp === undefined ? null : timeStamp).run();
};

/**
 * 统计当前可以清理的文件数：已到期，且不在删除失败后的重试等待中（条件与 listExpiredFiles 一致）
 */
D1Database.prototype.countExpiredFiles = function(now) {
    var stmt = this.db.prepare(
        "SELECT COUNT(*) AS count FROM files WHERE json_extract(metadata, '$.ExpiresAt') <= ? " +
        "AND COALESCE(json_extract(metadata, '$.ExpiryCleanupRetryAt'), 0) <= ?"
    );
    return stmt.bind(now, now).first().then(function(result) {
        return result ? Number(result.count) : 0;
    });
};

// ==================== 设置操作 ====================

/**
 * 保存设置 (替代 KV.put)
 */
D1Database.prototype.putSetting = function(key, value, category) {
    if (!category && key.startsWith('manage@sysConfig@')) {
        category = key.split('@')[2];
    }
    
    var stmt = this.db.prepare(
        'INSERT OR REPLACE INTO settings (key, value, category) VALUES (?, ?, ?)'
    );
    
    return stmt.bind(key, value, category).run();
};

/**
 * 获取设置 (替代 KV.get)
 */
D1Database.prototype.getSetting = function(key) {
    var stmt = this.db.prepare('SELECT value FROM settings WHERE key = ?');
    return stmt.bind(key).first().then(function(result) {
        return result ? result.value : null;
    });
};

/**
 * 删除设置 (替代 KV.delete)
 */
D1Database.prototype.deleteSetting = function(key) {
    var stmt = this.db.prepare('DELETE FROM settings WHERE key = ?');
    return stmt.bind(key).run();
};

/**
 * 列出设置 (替代 KV.list)
 */
D1Database.prototype.listSettings = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var limit = options.limit || 1000;
    var cursor = options.cursor || null;

    var query = 'SELECT key, value FROM settings';
    var params = [];

    if (prefix) {
        query += ' WHERE key LIKE ?';
        params.push(prefix + '%');
    }

    // 与 listFiles 一致返回 cursor，否则超过 limit 的键（如大量会话）会让后面的设置永远读不到
    if (cursor) {
        query += prefix ? ' AND' : ' WHERE';
        query += ' key > ?';
        params.push(cursor);
    }

    query += ' ORDER BY key LIMIT ?';
    params.push(limit + 1);

    var stmt = this.db.prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        var hasMore = results.length > limit;
        if (hasMore) {
            results.pop();
        }

        var keys = results.map(function(row) {
            return {
                name: row.key,
                value: row.value
            };
        });

        return {
            keys: keys,
            cursor: hasMore && keys.length > 0 ? keys[keys.length - 1].name : null,
            list_complete: !hasMore
        };
    });
};

// ==================== 索引操作 ====================

/**
 * 保存索引操作记录
 */
D1Database.prototype.putIndexOperation = function(operationId, operation) {
    var stmt = this.db.prepare(
        'INSERT OR REPLACE INTO index_operations (id, type, timestamp, data) VALUES (?, ?, ?, ?)'
    );
    
    return stmt.bind(
        operationId,
        operation.type,
        operation.timestamp,
        JSON.stringify(operation.data)
    ).run();
};

/**
 * 获取索引操作记录
 */
D1Database.prototype.getIndexOperation = function(operationId) {
    var stmt = this.db.prepare('SELECT * FROM index_operations WHERE id = ?');
    return stmt.bind(operationId).first().then(function(result) {
        if (!result) return null;
        
        return {
            type: result.type,
            timestamp: result.timestamp,
            data: JSON.parse(result.data)
        };
    });
};

/**
 * 删除索引操作记录
 */
D1Database.prototype.deleteIndexOperation = function(operationId) {
    var stmt = this.db.prepare('DELETE FROM index_operations WHERE id = ?');
    return stmt.bind(operationId).run();
};

/**
 * 列出索引操作记录
 */
D1Database.prototype.listIndexOperations = function(options) {
    options = options || {};
    var limit = options.limit || 1000;
    var processed = options.processed;
    
    var query = 'SELECT * FROM index_operations';
    var params = [];
    
    if (processed !== null && processed !== undefined) {
        query += ' WHERE processed = ?';
        params.push(processed);
    }
    
    query += ' ORDER BY timestamp LIMIT ?';
    params.push(limit);
    
    var stmt = this.db.prepare(query);
    if (params.length > 0) {
        stmt = stmt.bind.apply(stmt, params);
    }
    return stmt.all().then(function(response) {
        var results = response.results || [];
        return results.map(function(row) {
            return {
                id: row.id,
                type: row.type,
                timestamp: row.timestamp,
                data: JSON.parse(row.data),
                processed: row.processed
            };
        });
    });
};

// ==================== 工具方法 ====================

/**
 * 从metadata中提取字段用于索引
 */
D1Database.prototype.extractMetadataFields = function(metadata) {
    return {
        fileName: metadata.FileName || null,
        fileType: metadata.FileType || null,
        fileSize: metadata.FileSize || null,
        uploadIP: metadata.UploadIP || null,
        uploadAddress: metadata.UploadAddress || null,
        listType: metadata.ListType || null,
        timestamp: metadata.TimeStamp || null,
        label: metadata.Label || null,
        directory: metadata.Directory || null,
        channel: metadata.Channel || null,
        channelName: metadata.ChannelName || null,
        tgFileId: metadata.TgFileId || null,
        tgChatId: metadata.TgChatId || null,
        tgBotToken: metadata.TgBotToken || null,
        isChunked: metadata.IsChunked || false
    };
};

// ==================== 通用方法 ====================

/**
 * 操作 other_data 表（用于存放 Telegram 临时状态、用户上传目录配置、防抖批次等，避免污染 files 表）
 */
D1Database.prototype.putOtherData = function(key, value, type) {
    var query = 'INSERT OR REPLACE INTO other_data (key, value, type, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)';
    var stmt = this.db.prepare(query);
    return stmt.bind(key, typeof value === 'object' ? JSON.stringify(value) : String(value), type || 'telegram').run();
};

D1Database.prototype.getOtherData = function(key) {
    var query = 'SELECT value FROM other_data WHERE key = ?';
    var stmt = this.db.prepare(query);
    return stmt.bind(key).first().then(function(result) {
        return result ? result.value : null;
    });
};

D1Database.prototype.deleteOtherData = function(key) {
    var query = 'DELETE FROM other_data WHERE key = ?';
    var stmt = this.db.prepare(query);
    return stmt.bind(key).run();
};

/**
 * 通过 Telegram FileUniqueId 或 FileId 查找已有文件（去重用）
 * 彻底废弃对 files 表的未索引字段查询，100% 走 other_data 主键点查（PRIMARY KEY），绝对不发生全表扫描
 */
D1Database.prototype.findByTgFile = function(fileUniqueId, fileId) {
    var self = this;
    var lookupKeys = [];
    if (fileUniqueId) {
        lookupKeys.push('tg_dedup_u_' + fileUniqueId);
        // 兼容历史版本未加 u_ 前缀写入的记录
        lookupKeys.push('tg_dedup_' + fileUniqueId);
    }
    if (fileId) {
        lookupKeys.push('tg_dedup_' + fileId);
    }
    if (lookupKeys.length === 0) {
        return Promise.resolve(null);
    }

    var idx = 0;
    function next() {
        if (idx >= lookupKeys.length) return Promise.resolve(null);
        var key = lookupKeys[idx++];
        return self.getOtherData(key).then(function(res) {
            return res || next();
        });
    }
    return next();
};

/**
 * 原子占位 Telegram 去重索引（利用 PRIMARY KEY + INSERT OR IGNORE 消除并发 TOCTOU 竞态）
 * @returns {Promise<{reserved: boolean, existingId: string|null}>}
 */
D1Database.prototype.tryReserveTgDedup = function(fileUniqueId, fileId, fullId) {
    var self = this;
    var primaryKey = fileUniqueId ? ('tg_dedup_u_' + fileUniqueId) : (fileId ? ('tg_dedup_' + fileId) : null);
    if (!primaryKey) {
        return Promise.resolve({ reserved: true, existingId: null });
    }

    var insertStmt = this.db.prepare(
        'INSERT OR IGNORE INTO other_data (key, value, type, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)'
    );
    return insertStmt.bind(primaryKey, String(fullId), 'dedup').run().then(function(result) {
        if (result && result.meta && result.meta.changes > 0) {
            if (fileUniqueId && fileId) {
                return self.putOtherData('tg_dedup_' + fileId, fullId, 'dedup').then(function() {
                    return { reserved: true, existingId: null };
                });
            }
            return { reserved: true, existingId: null };
        }
        return self.findByTgFile(fileUniqueId, fileId).then(function(existingId) {
            return { reserved: false, existingId: existingId || null };
        });
    });
};

/**
 * 保存 Telegram 去重索引
 * 在 other_data 写入主键映射，实现 O(1) 绝对主键点查
 */
D1Database.prototype.saveTgDedup = function(fileUniqueId, fileId, fullId) {
    var promises = [];
    if (fileUniqueId) {
        promises.push(this.putOtherData('tg_dedup_u_' + fileUniqueId, fullId, 'dedup'));
    }
    if (fileId) {
        promises.push(this.putOtherData('tg_dedup_' + fileId, fullId, 'dedup'));
    }
    return Promise.all(promises);
};

/**
 * 删除 Telegram 去重索引（用于写入失败回滚）
 */
D1Database.prototype.deleteTgDedup = function(fileUniqueId, fileId) {
    var promises = [];
    if (fileUniqueId) {
        promises.push(this.deleteOtherData('tg_dedup_u_' + fileUniqueId));
        promises.push(this.deleteOtherData('tg_dedup_' + fileUniqueId));
    }
    if (fileId) {
        promises.push(this.deleteOtherData('tg_dedup_' + fileId));
    }
    return Promise.all(promises);
};

/**
 * 原子抢占 Telegram 聊天窗口汇总锁（支持过期锁 CAS 接管与 ownerToken 校验）
 */
D1Database.prototype.tryAcquireTgWindowLock = function(lockKey, ttlMs, ownerToken) {
    var self = this;
    var now = Date.now();
    var payload = JSON.stringify({
        expiresAt: now + (ttlMs || 60000),
        ownerToken: ownerToken || ''
    });
    var insertStmt = this.db.prepare(
        'INSERT OR IGNORE INTO other_data (key, value, type, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)'
    );
    return insertStmt.bind(lockKey, payload, 'telegram').run().then(function(result) {
        if (result && result.meta && result.meta.changes > 0) {
            return true;
        }
        var takeoverStmt = self.db.prepare(
            "UPDATE other_data SET value = ?, updated_at = CURRENT_TIMESTAMP " +
            "WHERE key = ? AND CAST(COALESCE(json_extract(value, '$.expiresAt'), 0) AS INTEGER) <= ?"
        );
        return takeoverStmt.bind(payload, lockKey, now).run().then(function(updateRes) {
            return Boolean(updateRes && updateRes.meta && updateRes.meta.changes > 0);
        });
    });
};

D1Database.prototype.releaseTgWindowLock = function(lockKey, ownerToken) {
    if (ownerToken) {
        var stmt = this.db.prepare(
            "DELETE FROM other_data WHERE key = ? AND json_extract(value, '$.ownerToken') = ?"
        );
        return stmt.bind(lockKey, ownerToken).run();
    }
    return this.deleteOtherData(lockKey);
};

/**
 * 写入单张待汇总条目（每图独立主键，避免并发读-改-写丢更新）
 */
D1Database.prototype.addTgPendingItem = function(itemKey, scope, itemData) {
    return this.putOtherData(itemKey, itemData, scope);
};

/**
 * 按会话作用域查询待汇总条目（走 idx_other_data_type 索引）
 */
D1Database.prototype.listTgPendingItems = function(itemPrefix, scope) {
    var query = 'SELECT key, value FROM other_data WHERE type = ? ORDER BY key ASC';
    var stmt = this.db.prepare(query);
    return stmt.bind(scope).all().then(function(response) {
        var items = [];
        var results = (response && response.results) || [];
        for (var i = 0; i < results.length; i++) {
            try {
                items.push({
                    key: results[i].key,
                    data: JSON.parse(results[i].value)
                });
            } catch (_) {}
        }
        return items;
    });
};

/**
 * 原子认领并移除待汇总条目（仅返回本次实际删除成功的条目，杜绝多实例重复播报）
 */
D1Database.prototype.claimTgPendingItems = function(items) {
    var self = this;
    if (!items || items.length === 0) return Promise.resolve([]);
    return Promise.all(items.map(function(item) {
        return self.db.prepare('DELETE FROM other_data WHERE key = ?').bind(item.key).run().then(function(res) {
            return (res && res.meta && res.meta.changes > 0) ? item.data : null;
        });
    })).then(function(claimed) {
        return claimed.filter(Boolean);
    });
};

/**
 * 通用的put方法，根据key类型自动选择存储位置
 */
D1Database.prototype.put = function(key, value, options) {
    options = options || {};

    if (key.startsWith('tg_') || key.startsWith('telegram_')) {
        // Telegram 临时状态、批次聚合与目录配置，安全存入 other_data 表，绝对不污染 files 表
        return this.putOtherData(key, value, 'telegram');
    } else if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        var operation = JSON.parse(value);
        return this.putIndexOperation(operationId, operation);
    } else if (key.startsWith('manage@')) {
        // 所有 manage@ 前缀的键统一存入 settings 表
        var category = key.split('@')[1] || '';
        return this.putSetting(key, value, category);
    } else {
        return this.putFile(key, value, options);
    }
};

/**
 * 通用的get方法，根据key类型自动选择获取位置
 */
D1Database.prototype.get = function(key) {
    var self = this;

    if (key.startsWith('tg_') || key.startsWith('telegram_')) {
        return this.getOtherData(key);
    } else if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        return this.getIndexOperation(operationId).then(function(operation) {
            return operation ? JSON.stringify(operation) : null;
        });
    } else if (key.startsWith('manage@')) {
        return this.getSetting(key);
    } else {
        return this.getFile(key).then(function(file) {
            return file ? file.value : null;
        });
    }
};

/**
 * 通用的getWithMetadata方法
 */
D1Database.prototype.getWithMetadata = function(key) {
    var self = this;

    if (key.startsWith('manage@')) {
        return this.getSetting(key).then(function(value) {
            return value ? { value: value, metadata: {} } : null;
        });
    } else {
        return this.getFileWithMetadata(key);
    }
};

/**
 * 通用的delete方法
 */
D1Database.prototype.delete = function(key) {
    if (key.startsWith('tg_') || key.startsWith('telegram_')) {
        return this.deleteOtherData(key);
    } else if (key.startsWith('manage@index@operation_')) {
        var operationId = key.replace('manage@index@operation_', '');
        return this.deleteIndexOperation(operationId);
    } else if (key.startsWith('manage@')) {
        return this.deleteSetting(key);
    } else {
        return this.deleteFile(key);
    }
};

/**
 * 通用的list方法
 */
D1Database.prototype.list = function(options) {
    options = options || {};
    var prefix = options.prefix || '';
    var self = this;

    if (prefix.startsWith('manage@index@operation_')) {
        return this.listIndexOperations(options).then(function(operations) {
            var keys = operations.map(function(op) {
                return {
                    name: 'manage@index@operation_' + op.id
                };
            });
            return { keys: keys };
        });
    } else if (prefix.startsWith('manage@')) {
        return this.listSettings(options);
    } else {
        return this.listFiles(options);
    }
};

// 导出构造函数
export { D1Database };
