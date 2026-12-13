/**
 * queue.test.ts：按频道有界队列。
 *
 * 覆盖：同频道串行 / 异频道并行 / 运行和等待上限 / 拒绝清理与限频告警 /
 * 取消在途与排队 / 跨代共享名额。
 */
import { describe, expect, it, vi } from "vitest";
import { BoundedChannelQueue } from "../../../../src/bridge/events/queue.js";

function deferred() {
    return Promise.withResolvers<void>();
}

async function flushMicrotasks(rounds = 4): Promise<void> {
    for (let index = 0; index < rounds; index += 1) {
        await Promise.resolve();
    }
}

describe("BoundedChannelQueue", () => {
    it("同频道串行：按入队顺序执行", async () => {
        const order: string[] = [];
        const queue = new BoundedChannelQueue();
        const first = deferred();
        const a = queue.enqueue("g1", {
            run: async () => {
                order.push("a-start");
                await first.promise;
                order.push("a-end");
            },
        });
        const b = queue.enqueue("g1", {
            run: async () => {
                order.push("b");
            },
        });
        expect(a).toBe(true);
        expect(b).toBe(true);
        await flushMicrotasks();
        expect(order).toEqual(["a-start"]);
        first.resolve();
        await vi.waitFor(() => expect(order).toEqual(["a-start", "a-end", "b"]));
        expect(queue.pending).toBe(0);
        expect(queue.running).toBe(0);
    });

    it("异频道并行：慢频道不阻塞其他频道", async () => {
        const order: string[] = [];
        const gate = deferred();
        const queue = new BoundedChannelQueue();
        queue.enqueue("slow", {
            run: async () => {
                order.push("slow-start");
                await gate.promise;
                order.push("slow-end");
            },
        });
        queue.enqueue("fast", {
            run: async () => {
                order.push("fast");
            },
        });
        await vi.waitFor(() => expect(order).toEqual(["slow-start", "fast"]));
        gate.resolve();
        await vi.waitFor(() => expect(order).toEqual(["slow-start", "fast", "slow-end"]));
    });

    it("每频道饱和：拒绝并清理新任务，同频道顺序不变", async () => {
        const overflow = vi.fn();
        const queue = new BoundedChannelQueue({
            maxPendingPerChannel: 1,
            maxPendingTotal: 10,
            onOverflow: overflow,
        });
        const gate = deferred();
        const order: string[] = [];
        queue.enqueue("g1", {
            run: async () => {
                order.push("running");
                await gate.promise;
            },
        });
        queue.enqueue("g1", {
            run: async () => {
                order.push("queued");
            },
        });
        const cancel = vi.fn();
        const result = queue.enqueue("g1", {
            cancel,
            run: async () => {
                order.push("overflow");
            },
        });
        expect(result).toBe(false);
        expect(overflow).toHaveBeenCalledExactlyOnceWith("g1", "channel", 1);
        expect(cancel).toHaveBeenCalledOnce();
        expect(queue.running).toBe(1);
        expect(queue.pending).toBe(1);
        expect(order).toEqual(["running"]);
        gate.resolve();
        await vi.waitFor(() => expect(order).toEqual(["running", "queued"]));
    });

    it("全局等待已满时仍可使用空闲运行名额，需等待的消息被拒绝", async () => {
        const overflow = vi.fn();
        const queue = new BoundedChannelQueue({
            maxPendingPerChannel: 10,
            maxPendingTotal: 1,
            onOverflow: overflow,
        });
        const gate = deferred();
        queue.enqueue("g1", {
            run: async () => {
                await gate.promise;
            },
        });
        // g1 已有 1 个待执行任务，全局积压达到上限；g2 的首个任务立即运行，
        // g2 的第二个任务因全局积压已满而拒绝。
        queue.enqueue("g1", { run: async () => undefined });
        queue.enqueue("g2", { run: async () => undefined });
        const result = queue.enqueue("g2", { run: async () => undefined });
        expect(result).toBe(false);
        expect(overflow).toHaveBeenCalledExactlyOnceWith("g2", "total", 1);
        gate.resolve();
        await vi.waitFor(() => expect(queue.pending).toBe(0));
    });

    it.each([
        { channels: 1, running: 1, pending: 64 },
        { channels: 1000, running: 16, pending: 256 },
    ])(
        "持续阻塞 1000 条消息，$channels 个频道的运行和等待均有界",
        async ({ channels, running, pending }) => {
            const queue = new BoundedChannelQueue();
            const gate = deferred();
            const run = vi.fn(() => gate.promise);
            const cancel = vi.fn();
            for (let i = 0; i < 1000; i++) {
                queue.enqueue(String(i % channels), { run, cancel });
            }
            expect(queue.running).toBe(running);
            expect(run).toHaveBeenCalledTimes(running);
            expect(queue.pending).toBe(pending);
            expect(queue.overflowCount).toBe(1000 - running - pending);
            expect(cancel).toHaveBeenCalledTimes(queue.overflowCount);
            queue.cancelAll();
            expect(cancel).toHaveBeenCalledTimes(1000 - running);
            expect(queue.pending).toBe(0);
            expect(queue.running).toBe(running);
            gate.resolve();
            await flushMicrotasks();
            expect(queue.running).toBe(0);
            expect(run).toHaveBeenCalledTimes(running);
        },
    );

    it("名额释放时优先运行最早可执行的任务，跳过仍忙的频道", async () => {
        const queue = new BoundedChannelQueue({ maxRunning: 2 });
        const slow = deferred();
        const fast = deferred();
        const order: string[] = [];
        queue.enqueue("a", { run: () => slow.promise });
        queue.enqueue("b", { run: () => fast.promise });
        for (const key of ["a", "c", "b", "c"]) {
            queue.enqueue(key, {
                run: async () => {
                    order.push(key);
                },
            });
        }
        expect(order).toEqual([]);
        fast.resolve();
        await flushMicrotasks(8);
        expect(order).toEqual(["c", "b", "c"]);
        expect(queue.pending).toBe(1);
        slow.resolve();
        await flushMicrotasks();
        expect(order).toEqual(["c", "b", "c", "a"]);
        expect(queue.running).toBe(0);
    });

    it("告警跨频道限频，每次拒绝均清理和计数", async () => {
        vi.useFakeTimers();
        const gate = deferred();
        try {
            const onOverflow = vi.fn();
            const queue = new BoundedChannelQueue({
                maxRunning: 1,
                maxPendingTotal: 0,
                onOverflow,
            });
            const cancel = vi.fn();
            queue.enqueue("running", { run: () => gate.promise });
            const task = { run: vi.fn(async () => undefined), cancel };
            expect(queue.enqueue("first", task)).toBe(false);
            vi.advanceTimersByTime(4999);
            expect(queue.enqueue("second", task)).toBe(false);
            expect(onOverflow).toHaveBeenCalledExactlyOnceWith("first", "total", 1);
            vi.advanceTimersByTime(1);
            expect(queue.enqueue("third", task)).toBe(false);
            expect(onOverflow).toHaveBeenCalledTimes(2);
            expect(onOverflow).toHaveBeenLastCalledWith("third", "total", 3);
            expect(cancel).toHaveBeenCalledTimes(3);
            expect(task.run).not.toHaveBeenCalled();
        } finally {
            gate.resolve();
            await flushMicrotasks();
            vi.useRealTimers();
        }
    });

    it("旧代中止后仍计入并发，多次取消不提前释放名额", async () => {
        const queue = new BoundedChannelQueue({ maxRunning: 1 });
        const old = deferred();
        const run = vi.fn(async () => undefined);
        const cancel = vi.fn();
        queue.enqueue("g", { run: () => old.promise });
        for (let i = 0; i < 10; i++) {
            queue.cancelAll();
            queue.enqueue("g", { run, cancel });
            expect(queue.running).toBe(1);
            expect(queue.pending).toBe(1);
        }
        expect(cancel).toHaveBeenCalledTimes(9);
        expect(run).not.toHaveBeenCalled();
        old.resolve();
        await flushMicrotasks();
        expect(run).toHaveBeenCalledOnce();
        expect(queue.running).toBe(0);
        expect(queue.pending).toBe(0);
    });

    it("取消回调同步入队的新消息不会被本次取消清掉", async () => {
        const queue = new BoundedChannelQueue({ maxRunning: 1, maxPendingTotal: 1 });
        const gate = deferred();
        const run = vi.fn(async () => undefined);
        const cancel = vi.fn();
        queue.enqueue("old", {
            run: (signal) => {
                signal.addEventListener("abort", () => queue.enqueue("new", { run, cancel }));
                return gate.promise;
            },
        });
        queue.enqueue("old", { run: async () => undefined });
        queue.cancelAll();
        expect(cancel).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(queue.pending).toBe(1);
        gate.resolve();
        await flushMicrotasks();
        expect(run).toHaveBeenCalledOnce();
        expect(queue.running).toBe(0);
    });

    it("取消：中止运行中的 signal、丢弃排队任务并调用其清理", async () => {
        const queue = new BoundedChannelQueue();
        const gate = deferred();
        const cancelled = vi.fn();
        const runningSignals: AbortSignal[] = [];
        queue.enqueue("g1", {
            run: async (signal) => {
                runningSignals.push(signal);
                await gate.promise;
            },
        });
        queue.enqueue("g1", { run: async () => undefined, cancel: cancelled });
        expect(queue.pending).toBe(1);
        queue.cancelAll(new Error("relogin"));
        expect(queue.pending).toBe(0);
        expect(cancelled).toHaveBeenCalledOnce();
        expect(runningSignals[0]?.aborted).toBe(true);
        gate.resolve();
        await flushMicrotasks(8);
        expect(queue.running).toBe(0);
    });

    it("旧任务结束释放名额，不会解除新代次同频道的串行约束", async () => {
        const queue = new BoundedChannelQueue({ maxRunning: 2 });
        const order: string[] = [];
        const gate = deferred();
        const current = deferred();
        queue.enqueue("g1", {
            run: async () => {
                order.push("old-start");
                await gate.promise;
                order.push("old-end");
            },
        });
        queue.cancelAll();
        queue.enqueue("g1", {
            run: async () => {
                order.push("new");
                await current.promise;
            },
        });
        queue.enqueue("g1", {
            run: async () => {
                order.push("next");
            },
        });
        queue.enqueue("g2", {
            run: async () => {
                order.push("other");
            },
        });
        await vi.waitFor(() => expect(order).toEqual(["old-start", "new"]));
        gate.resolve();
        await flushMicrotasks(8);
        expect(order).toEqual(["old-start", "new", "old-end", "other"]);
        expect(queue.pending).toBe(1);
        current.resolve();
        await flushMicrotasks();
        expect(order).toEqual(["old-start", "new", "old-end", "other", "next"]);
        expect(queue.pending).toBe(0);
    });
});
