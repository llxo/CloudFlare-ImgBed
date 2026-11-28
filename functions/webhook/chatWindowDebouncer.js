import { sendWindowNotifications } from './telegramNotifier.js';

const BATCH_IDLE_MS = 1500;
const BATCH_MIN_SETTLE_MS = 400;
const BATCH_INFLIGHT_STEP_MS = 250;
const BATCH_MAX_WAIT_MS = 20000;
const MAX_LEADER_ROUNDS = 3;

const localBatchCounters = new Map();

function getOrCreateBatchCounter(windowKey) {
    let counter = localBatchCounters.get(windowKey);
    if (!counter) {
        counter = {
            inFlight: 0,
            arrivalSeq: 0,
            seq: 0,
            hasLeader: false,
        };
        localBatchCounters.set(windowKey, counter);
    }
    return counter;
}

export function trackBatchArrival(windowKey) {
    const counter = getOrCreateBatchCounter(windowKey);
    counter.inFlight += 1;
    counter.arrivalSeq += 1;
    counter.seq += 1;
}

export function releaseBatchArrival(windowKey) {
    const counter = localBatchCounters.get(windowKey);
    if (!counter) return;

    counter.inFlight = Math.max(0, counter.inFlight - 1);
    counter.seq += 1;
    if (!counter.hasLeader && counter.inFlight === 0) {
        localBatchCounters.delete(windowKey);
    }
}

function waitDelay(ms) {
    if (typeof globalThis.scheduler?.wait === 'function') {
        return globalThis.scheduler.wait(ms);
    }
    return new Promise(resolve => setTimeout(resolve, ms));
}

function generateOwnerToken() {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function runChatWindowLeader({
    db,
    telegramAPI,
    chatId,
    windowKey,
    lockKey,
    ownerToken,
    itemPrefix,
    scope,
    round = 1
}) {
    const counter = getOrCreateBatchCounter(windowKey);
    let sleptMs = 0;
    let idleSinceLastArrivalMs = 0;
    let lastObservedArrivalSeq = counter.arrivalSeq;

    // 全程只在 Leader 自己的 IoContext 内调用 waitDelay，避免 Follower 请求结束销毁跨请求定时器
    try {
        while (sleptMs < BATCH_MAX_WAIT_MS) {
            if (counter.inFlight > 0) {
                const step = Math.min(BATCH_INFLIGHT_STEP_MS, BATCH_MAX_WAIT_MS - sleptMs);
                if (step <= 0) break;
                await waitDelay(step);
                sleptMs += step;
                if (counter.arrivalSeq !== lastObservedArrivalSeq) {
                    lastObservedArrivalSeq = counter.arrivalSeq;
                    idleSinceLastArrivalMs = 0;
                } else {
                    idleSinceLastArrivalMs += step;
                }
                continue;
            }

            const waitDuration = idleSinceLastArrivalMs >= BATCH_IDLE_MS
                ? BATCH_MIN_SETTLE_MS
                : (BATCH_IDLE_MS - idleSinceLastArrivalMs);
            const boundedWait = Math.min(waitDuration, BATCH_MAX_WAIT_MS - sleptMs);
            if (boundedWait <= 0) break;

            const snapshotSeq = counter.seq;
            await waitDelay(boundedWait);
            sleptMs += boundedWait;

            if (counter.arrivalSeq !== lastObservedArrivalSeq) {
                lastObservedArrivalSeq = counter.arrivalSeq;
                idleSinceLastArrivalMs = 0;
                continue;
            }
            if (counter.inFlight > 0 || counter.seq !== snapshotSeq) {
                idleSinceLastArrivalMs += boundedWait;
                continue;
            }

            // 本地静默期满后执行 1 次索引查询（D1/KV I/O 也会推进 Workers 的 Date.now()），校验跨实例条目
            const items = await db.listTgPendingItems(itemPrefix, scope);
            if (items.length > 0) {
                const maxTs = items.reduce((max, item) => Math.max(max, item.data?.ts || 0), 0);
                const idleElapsed = Date.now() - maxTs;
                if (idleElapsed < BATCH_IDLE_MS && sleptMs < BATCH_MAX_WAIT_MS) {
                    const extra = Math.min(BATCH_IDLE_MS - idleElapsed, BATCH_MAX_WAIT_MS - sleptMs);
                    if (extra > 0) {
                        await waitDelay(extra);
                        sleptMs += extra;
                        continue;
                    }
                }
            }
            break;
        }
    } catch (err) {
        console.error('[TelegramBot] Chat window wait error:', err);
    } finally {
        counter.hasLeader = false;
        if (counter.inFlight === 0 && localBatchCounters.get(windowKey) === counter) {
            localBatchCounters.delete(windowKey);
        }
    }

    let claimed = [];
    try {
        const pendingItems = await db.listTgPendingItems(itemPrefix, scope);
        claimed = await db.claimTgPendingItems(pendingItems);
    } finally {
        await db.releaseTgWindowLock(lockKey, ownerToken).catch(() => {});
    }

    if (claimed.length > 0) {
        await sendWindowNotifications(telegramAPI, chatId, claimed);
    }

    // 锁释放后兜底检查一次是否有边界新到达的残留条目（受最大轮次限制），避免漏报
    if (round < MAX_LEADER_ROUNDS) {
        const leftover = await db.listTgPendingItems(itemPrefix, scope);
        if (leftover.length > 0) {
            const nextTask = await tryAcquireWindowLeaderTask({
                db,
                telegramAPI,
                chatId,
                windowKey,
                lockKey,
                itemPrefix,
                scope,
                round: round + 1
            });
            if (nextTask) {
                await nextTask();
            }
        }
    }
}

export async function tryAcquireWindowLeaderTask({
    db,
    telegramAPI,
    chatId,
    windowKey,
    lockKey,
    itemPrefix,
    scope,
    round = 1
}) {
    const ownerToken = generateOwnerToken();
    const acquired = await db.tryAcquireTgWindowLock(lockKey, BATCH_MAX_WAIT_MS + 5000, ownerToken);
    if (!acquired) return null;

    const counter = getOrCreateBatchCounter(windowKey);
    counter.hasLeader = true;
    return () => runChatWindowLeader({
        db,
        telegramAPI,
        chatId,
        windowKey,
        lockKey,
        ownerToken,
        itemPrefix,
        scope,
        round
    });
}
