/**
 * queue.ts：入站消息的按频道有界队列（docs/internals/events.md）。
 *
 * 同代次内同频道串行，不同频道共享运行名额。等待队列有每频道和全局两道上限，
 * 满载时拒绝新任务并调用其清理回调。
 */

/** 队列饱和原因（频道积压 / 全局积压）。 */
export type QueueOverflowReason = "channel" | "total";

export interface QueueTask {
    /** 执行任务；signal 在事件桥取消时 abort。 */
    run(signal: AbortSignal): Promise<void>;
    /** 拒绝入队或排队中被取消时的清理（任务不会执行）。 */
    cancel?(): void;
}

export interface ChannelQueueOptions {
    /** 所有频道及代次共享的运行名额。 */
    maxRunning?: number;
    /** 每频道最多积压的待执行任务数。 */
    maxPendingPerChannel?: number;
    /** 所有频道合计最多积压的待执行任务数。 */
    maxPendingTotal?: number;
    /** 限频告警，total 为队列自创建以来的累计拒绝数。 */
    onOverflow?: (key: string, reason: QueueOverflowReason, total: number) => void;
}

interface PendingItem {
    key: string;
    task: QueueTask;
}

const DEFAULT_MAX_RUNNING = 16;
const OVERFLOW_INTERVAL_MS = 5000;
/** 默认每频道积压上限。 */
export const DEFAULT_MAX_PENDING_PER_CHANNEL = 64;
/** 默认全局积压上限。 */
export const DEFAULT_MAX_PENDING_TOTAL = 256;

export class BoundedChannelQueue {
    private readonly maxRunning: number;
    private readonly maxPerChannel: number;
    private readonly maxTotal: number;
    private readonly onOverflow: ChannelQueueOptions["onOverflow"];
    private readonly active = new Map<string, AbortController>();
    private readonly waiting: PendingItem[] = [];
    private readonly pendingByKey = new Map<string, number>();
    private runningCount = 0;
    private rejected = 0;
    private lastWarning = -Infinity;

    constructor(options: ChannelQueueOptions = {}) {
        this.maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING;
        this.maxPerChannel = options.maxPendingPerChannel ?? DEFAULT_MAX_PENDING_PER_CHANNEL;
        this.maxTotal = options.maxPendingTotal ?? DEFAULT_MAX_PENDING_TOTAL;
        this.onOverflow = options.onOverflow;
    }

    /** 当前积压任务数（不含运行中）。 */
    get pending(): number {
        return this.waiting.length;
    }

    /** 含已收到 abort 但尚未结束的旧代次任务。 */
    get running(): number {
        return this.runningCount;
    }

    get overflowCount(): number {
        return this.rejected;
    }

    /** 返回 false 表示已拒绝并清理，任务不会执行。 */
    enqueue(key: string, task: QueueTask): boolean {
        if (!this.active.has(key) && this.running < this.maxRunning) {
            this.run(key, task);
            return true;
        }

        const count = this.pendingByKey.get(key) ?? 0;
        if (count >= this.maxPerChannel || this.pending >= this.maxTotal) {
            this.cancelTask(task);
            this.reportOverflow(key, count >= this.maxPerChannel ? "channel" : "total");
            return false;
        }
        this.waiting.push({ key, task });
        this.pendingByKey.set(key, count + 1);
        return true;
    }

    cancelAll(reason?: unknown): void {
        // abort 和 cancel 可同步重入。先摘除本代次的任务，避免误取消回调中新入队的消息。
        const controllers = [...this.active.values()];
        const waiting = this.waiting.splice(0);
        this.active.clear();
        this.pendingByKey.clear();
        for (const controller of controllers) {
            controller.abort(reason);
        }
        for (const { task } of waiting) {
            this.cancelTask(task);
        }
    }

    private run(key: string, task: QueueTask): void {
        const controller = new AbortController();
        this.active.set(key, controller);
        this.runningCount += 1;
        void (async () => {
            try {
                await task.run(controller.signal);
            } catch {
                // 任务自行上报诊断；这里只保证不产生未处理 rejection。
            } finally {
                this.runningCount -= 1;
                // 旧代次任务仅归还名额，不得解除新代次同频道的串行约束。
                if (this.active.get(key) === controller) {
                    this.active.delete(key);
                }
                this.startNext();
            }
        })();
    }

    /** 每次结束只释放一个名额，交给最早到达且频道空闲的任务。 */
    private startNext(): void {
        const index = this.waiting.findIndex(({ key }) => !this.active.has(key));
        if (index < 0) return;
        const [next] = this.waiting.splice(index, 1);
        if (!next) return;
        const count = this.pendingByKey.get(next.key) ?? 0;
        if (count <= 1) {
            this.pendingByKey.delete(next.key);
        } else {
            this.pendingByKey.set(next.key, count - 1);
        }
        this.run(next.key, next.task);
    }

    private cancelTask(task: QueueTask): void {
        try {
            task.cancel?.();
        } catch {
            // 清理回调异常不得阻塞其余任务的取消。
        }
    }

    private reportOverflow(key: string, reason: QueueOverflowReason): void {
        this.rejected += 1;
        const now = performance.now();
        if (now - this.lastWarning < OVERFLOW_INTERVAL_MS) return;
        this.lastWarning = now;
        try {
            this.onOverflow?.(key, reason, this.rejected);
        } catch {
            // 诊断回调异常不得影响入站事件处理。
        }
    }
}
