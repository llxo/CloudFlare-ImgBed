export function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function sortWindowItems(items) {
    return [...(items || [])].sort((a, b) =>
        ((a.ts || 0) - (b.ts || 0)) ||
        ((a.messageId || 0) - (b.messageId || 0)) ||
        String(a.id || '').localeCompare(String(b.id || ''))
    );
}

export async function sendTelegramHtml(telegramAPI, chatId, text, extraOptions = {}) {
    try {
        const res = await telegramAPI.sendMessage(chatId, text, {
            parse_mode: 'HTML',
            ...extraOptions
        });
        if (!res?.ok) {
            console.error('[TelegramBot] sendMessage rejected:', JSON.stringify(res));
        }
        return res;
    } catch (err) {
        console.error('[TelegramBot] sendMessage error:', err);
        return null;
    }
}

export async function sendWindowNotifications(telegramAPI, chatId, claimedItems) {
    const sorted = sortWindowItems(claimedItems);
    if (sorted.length === 0) return;

    const savedItems = sorted.filter(item => item.status === 'ok');
    const dedupItems = sorted.filter(item => item.status === 'dedup');
    const failedItems = sorted.filter(item => item.status === 'error');

    // 单图且仅 1 条记录：保留单图详情/去重/失败提示
    if (sorted.length === 1) {
        const single = sorted[0];
        if (single.status === 'ok') {
            const dirDisplay = single.uploadDir ? `/${single.uploadDir}/` : '/';
            const dimensionInfo = (single.width && single.height)
                ? `📐 <b>尺寸</b>: ${single.width} × ${single.height}\n`
                : '';
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `✅ <b>保存成功</b>\n\n` +
                `📁 <b>目录</b>: <code>${escapeHtml(dirDisplay)}</code>\n` +
                `📊 <b>大小</b>: ${single.sizeMB} MB\n` +
                dimensionInfo +
                `🔗 <b>文件ID</b>: <code>${escapeHtml(single.id)}</code>`
            );
        } else if (single.status === 'dedup') {
            const opts = single.messageId
                ? { reply_to_message_id: single.messageId, allow_sending_without_reply: true }
                : {};
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `⚠️ <b>图片已存在，已跳过</b>\n\n` +
                `🔗 <b>文件ID</b>: <code>${escapeHtml(single.id)}</code>`,
                opts
            );
        } else {
            const opts = single.messageId
                ? { reply_to_message_id: single.messageId, allow_sending_without_reply: true }
                : {};
            await sendTelegramHtml(
                telegramAPI,
                chatId,
                `❌ <b>保存失败</b>\n\n` +
                `📄 <b>文件</b>: <code>${escapeHtml(single.fileName || 'image')}</code>\n` +
                `⚠️ <b>原因</b>: ${escapeHtml(single.error || '未知错误')}`,
                opts
            );
        }
        return;
    }

    // 多图窗口：发 1 条汇总消息，再对每张失败图片逐条引用回复原消息
    const totalBytes = savedItems.reduce((acc, item) => {
        if (typeof item.sizeBytes === 'number' && item.sizeBytes > 0) {
            return acc + item.sizeBytes;
        }
        return acc + ((parseFloat(item.sizeMB) || 0) * 1024 * 1024);
    }, 0);
    const totalSize = (totalBytes / 1024 / 1024).toFixed(2);
    const firstSaved = savedItems[0];
    const dirDisplay = firstSaved?.uploadDir ? `/${firstSaved.uploadDir}/` : '/';

    const title = failedItems.length > 0
        ? '⚠️ <b>处理完成（部分失败）</b>'
        : '✅ <b>处理完成</b>';

    const lines = [title, ''];
    if (savedItems.length > 0 || (dedupItems.length === 0 && failedItems.length === 0)) {
        lines.push(`✅ <b>已保存</b>: ${savedItems.length} 张`);
    }
    if (savedItems.length > 0) {
        lines.push(`📊 <b>总大小</b>: ${totalSize} MB`);
        lines.push(`📁 <b>目录</b>: <code>${escapeHtml(dirDisplay)}</code>`);
        lines.push(`🔗 <b>首个文件</b>: <code>${escapeHtml(firstSaved.id)}</code>`);
    }
    if (dedupItems.length > 0) {
        lines.push(`♻️ <b>重复跳过</b>: ${dedupItems.length} 张`);
    }
    if (failedItems.length > 0) {
        lines.push(`❌ <b>保存失败</b>: ${failedItems.length} 张`);
    }

    await sendTelegramHtml(telegramAPI, chatId, lines.join('\n'));

    for (const failed of failedItems) {
        const opts = failed.messageId
            ? { reply_to_message_id: failed.messageId, allow_sending_without_reply: true }
            : {};
        await sendTelegramHtml(
            telegramAPI,
            chatId,
            `❌ <b>保存失败</b>\n` +
            `📄 <b>文件</b>: <code>${escapeHtml(failed.fileName || 'image')}</code>\n` +
            `⚠️ <b>原因</b>: ${escapeHtml(failed.error || '未知错误')}`,
            opts
        );
    }
}
