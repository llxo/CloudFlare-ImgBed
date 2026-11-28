# Telegram Bot Webhook 同步说明（`tgbot` 分支）

## 一、简单介绍

本分支为 `CloudFlare-ImgBed` 增加了 **Telegram Bot Webhook 被动同步** 能力：往已配置的 Telegram 群组发送图片（或原图文件）时，图床**不需要下载或二次上传文件本身，只需将 Telegram 推送的 `file_id` 等元数据直接写入数据库和索引**，因此速度极快；同时在静默时间窗结束后自动回复一条保存汇总卡片。

- 无需额外前端配置页面，无需数据库表结构迁移（兼容 D1 / KV）。
- 默认仅对目标渠道自身的 `Chat ID` 生效，陌生人私聊或其它群组会被静默拦截。

---

## 二、使用说明

### 1. 前置条件
无须额外准备，仅需要一个可以正常使用的 Telegram 上传渠道，记下渠道名称（如 `tg`）即可（**建议使用群组**，Bot 在群内可完整使用 `/dir` 切换目录、`/help` 与汇总通知等交互能力）。

### 2. 初始化 Webhook（仅需执行一次）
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
    console.log('✅ Webhook 初始化成功！', {
      webhookUrl: `${location.origin}/webhook/telegram`,
      targetChannel,
      telegramResult: data.result
    });
  } else {
    console.error(`❌ Webhook 初始化失败 (HTTP ${res.status}):`, data.error || data);
  }
})();
```

**怎么确认真的成功了？**
1. 控制台打印 `✅ Webhook 初始化成功！` 且 `telegramResult.ok === true`。
2. 到绑定的 Telegram 群内发送 `/help`（或发一张测试图片），Bot 回复说明卡片即表示整条链路畅通。
3. 常见失败原因：`HTTP 401`（未登录管理后台）、`Channel not found`（`targetChannel` 名称与后台不一致）、`Telegram` 报错（`Bot Token` 无效或网络无法访问 Telegram API，需在渠道里配置代理 URL）。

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
- **直接发图 / 原图文件**：自动同步入库，连发多张会合并为 1 条汇总通知（失败项单独引用原消息提示）。
- `/dir`：查看当前上传目录；`/dir 目录名`：切换目录（最多 5 层）；`/dir /` 或 `/dir root`：重置为根目录。
- `/help` / `/start`：查看机器人说明。

---

## 三、原理解析

1. **零文件传输，纯元数据极速入库**
   图片在发送时已由 Telegram 托管，Webhook 收到推送后不拉取完整文件体，直接将 `TgFileId`、`TgFileUniqueId`、`FileName`、`FileSize` 等元数据写入数据库与前端索引；仅当发送未压缩的原图文档时，通过 HTTP `Range` 读取前 64KB 头部字节解析真实宽高（PNG / JPEG / GIF / WebP / BMP）。

2. **异步秒回 + 事件驱动防抖（无轮询）**
   入口校验签名后立即通过 `context.waitUntil` 转入后台并秒回 `200 OK`，解除 Telegram 推送队列阻塞；后台通过分布式互斥锁（带 `ownerToken` 防误删）与 1.5s 静默窗口聚合连续到达的多张图片，发完一次汇总，不轮询数据库。

3. **主键点查去重与安全隔离**
   去重索引（`tg_dedup_u_<fileUniqueId>` / `tg_dedup_<fileId>`）、目录配置与窗口锁均独立存放在 `other_data`（或 KV），全流程主键点查或索引查询，不污染也不扫描 `files` 表；D1 下通过 `INSERT OR IGNORE` 原子占位防并发重复入库，`/dir` 校验路径与保留前缀防止越权写入。
