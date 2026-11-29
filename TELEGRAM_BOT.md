# Telegram Bot Webhook 说明（`tgbot` 分支）

## 一、简介

本分支为 `CloudFlare-ImgBed` 增加了 **Telegram Bot Webhook 同步**功能：往已配置的 Telegram 群组或私聊发送图片（或图片文件）时，图床**不下载也不转存文件本身，只把 Telegram 推送的 `file_id` 等元数据写入数据库和索引**；连续发送多张图片时，会在短暂停顿后合并回复一条结果通知。

- 无额外前端配置页，不修改现有数据库表结构（兼容 D1 / KV）。
- 默认仅响应目标渠道配置的 `Chat ID`，未授权的私聊或其它群组消息会直接忽略。

---

## 二、使用说明

### 1. 前置条件
后台需先配置好一个可用的 Telegram 上传渠道，记下渠道名称（如 `tg`）。建议使用群组，方便使用 `/dir` 切换目录、`/help` 查看说明以及接收保存结果通知。

### 2. 设置 Webhook（执行一次即可）
登录图床管理后台后，按 `F12` 打开浏览器控制台（Console），将 `targetChannel` 改为你的 Telegram 渠道名称（如 `tg`）后运行：

```js
(async () => {
  const targetChannel = 'tg'; // 替换为后台配置的 Telegram 上传渠道名称
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const secretToken = 'tgwh_' + btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const res = await fetch('/api/manage/telegram-bot/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'setWebhook',
      webhookUrl: `${location.origin}/webhook/telegram`,
      secretToken,
      targetChannel
    })
  });

  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text }; }

  if (res.ok && data.success) {
    console.log('✅ Webhook 设置成功', {
      webhookUrl: `${location.origin}/webhook/telegram`,
      targetChannel,
      telegramResult: data.result
    });
  } else {
    console.error(`❌ Webhook 设置失败 (HTTP ${res.status}):`, data.error || data);
  }
})();
```

**验证方法**：
1. 控制台打印 `✅ Webhook 设置成功` 且 `telegramResult.ok === true`。
2. 在绑定的 Telegram 群内发送 `/help` 或测试图片，Bot 正常回复即表示配置生效。
3. 常见失败原因：`HTTP 401`（未登录管理后台）、`Channel not found`（`targetChannel` 名称与后台不一致）、`Telegram` 报错（`Bot Token` 无效或服务端无法直连 Telegram API，需在渠道里配置代理 URL）。

### 3. 常用运维脚本（同在已登录的管理后台 Console 运行）
- **查看状态与排查**：
  ```js
  (async () => {
    const res = await fetch('/api/manage/telegram-bot/webhook?action=getWebhookInfo');
    const data = await res.json();
    if (!res.ok || !data.success) return console.error('❌ 查询失败:', data);
    const info = data.telegramInfo?.result || {};
    console.log('✅ 当前状态:', {
      enabled: data.localConfig?.enabled,
      targetChannel: data.localConfig?.targetChannel,
      allowedChatIds: data.localConfig?.allowedChatIds || [],
      boundUrl: info.url,
      pendingUpdates: info.pending_update_count,
      lastError: info.last_error_message || '无'
    });
  })();
  ```
  > 正常状态应满足：`enabled: true`、`boundUrl` 为 `https://你的域名/webhook/telegram`、`pendingUpdates: 0`、`lastError: "无"`。

- **自定义白名单（可选，自动保留原密钥）**：未设置时默认仅允许渠道自身 `Chat ID`；一旦设置非空列表，将仅按白名单放行（清空传 `[]` 恢复默认）：
  ```js
  (async () => {
    const cur = await fetch('/api/manage/telegram-bot/webhook').then(r => r.json());
    const res = await fetch('/api/manage/telegram-bot/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...cur,
        action: 'saveConfig',
        allowedChatIds: ['-1001234567890', '987654321']
      })
    });
    const data = await res.json();
    console.log(res.ok && data.success ? '✅ 白名单已保存:' : '❌ 保存失败:', data);
  })();
  ```

- **停用并删除 Webhook**：
  ```js
  (async () => {
    const res = await fetch('/api/manage/telegram-bot/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'deleteWebhook' })
    });
    const data = await res.json();
    console.log(res.ok && data.success ? '✅ Webhook 已停用并删除:' : '❌ 操作失败:', data);
  })();
  ```

### 4. Bot 指令与操作
- **直接发图 / 图片文件**：自动保存到当前目录，连续发图会合并为 1 条汇总通知（失败项会单独回复原消息提示）。
- `/dir`：查看当前上传目录；`/dir 目录名`：切换目录（最多 5 层）；`/dir /` 或 `/dir root`：重置为根目录。
- `/help` / `/start`：查看使用说明与当前目录。

---

## 三、实现说明

1. **只存元数据，不下载文件**
   Webhook 收到推送后不拉取完整文件体，直接将 `TgFileId`、`TgFileUniqueId`、`FileName`、`FileSize` 等元数据写入数据库与前端索引；仅在发送原图文件（Document）时，通过 HTTP `Range` 读取前 64KB 头部字节解析真实宽高（PNG / JPEG / GIF / WebP / BMP）。

2. **后台处理与批量合并通知**
   校验请求签名后立即返回 `200 OK`，实际入库通过 `context.waitUntil` 在后台完成；连续收图时通过互斥锁（带 `ownerToken` 防误删）与 1.5s 静默窗口合并通知，不轮询数据库。

3. **去重与路径校验**
   去重索引（`tg_dedup_u_<fileUniqueId>` / `tg_dedup_<fileId>`）、目录配置与窗口锁存放在 `other_data`（或 KV）中，不扫描 `files` 表；D1 下通过 `INSERT OR IGNORE` 避免并发重复写入，`/dir` 会过滤非法路径与系统保留前缀。
