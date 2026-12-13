import { describe, expect, it, vi } from "vitest";
import { NapukettoDatabase } from "../../src/bot/database.js";
import { IPC_VERSION } from "../../src/runtime/ipc/index.js";
import { BOT_STATUS } from "../../src/shared.js";
import { launch, SELF_ID, selfInfo, setupPanel, startBot } from "./harness.js";

function relogin(child: Awaited<ReturnType<typeof startBot>>) {
    child.send({ v: IPC_VERSION, type: "status", payload: { phase: "sessioning" } });
    child.ready();
}

describe("Bot 会话隔离", () => {
    it.each([true, false])("身份补查成功=%s 时控制消息、通知和原始订阅的回放", async (ok) => {
        const { bot } = setupPanel();
        const child = await startBot(bot);
        const client = bot["lifecycle"].loginClient;
        if (!client) throw new Error("连接未创建");
        const raw = vi.fn();
        bot.onOb11(raw);
        const gate = Promise.withResolvers<unknown>();
        vi.spyOn(client, "request").mockReturnValueOnce(gate.promise);
        const friend = () =>
            child.send({
                v: IPC_VERSION,
                type: "event",
                payload: {
                    service: "ob11",
                    name: "request",
                    args: [
                        {
                            post_type: "request",
                            request_type: "friend",
                            self_id: Number(SELF_ID),
                            user_id: 20001,
                            flag: "700",
                        },
                    ],
                },
            });
        friend();
        child.receiveMessage("before");
        child.send({ v: IPC_VERSION, type: "status", payload: { phase: "ready" } });
        child.receiveMessage("during");
        await vi.advanceTimersByTimeAsync(0);
        expect(raw).not.toHaveBeenCalled();
        expect(bot.dispatch).not.toHaveBeenCalled();
        gate.resolve(ok ? selfInfo : null);
        await vi.advanceTimersByTimeAsync(0);
        if (!ok) {
            friend();
            child.login({ state: "logged_in", selfInfo });
            await vi.advanceTimersByTimeAsync(0);
            expect(raw).not.toHaveBeenCalled();
            expect(bot.dispatch).not.toHaveBeenCalled();
        }
        friend();
        await vi.advanceTimersByTimeAsync(0);
        expect(raw).toHaveBeenCalledTimes(ok ? 2 : 1);
        expect(vi.mocked(bot.dispatch).mock.calls.map(([session]) => session.messageId)).toEqual(
            ok ? ["700", "before", "during"] : ["700"],
        );
    });

    it.each(["login", "status"])("%s 失败后迟到的身份响应不再生效", async (kind) => {
        const { bot, provider } = setupPanel();
        const child = await startBot(bot);
        const client = bot["lifecycle"].loginClient;
        if (!client) throw new Error("连接未创建");
        const gate = Promise.withResolvers<unknown>();
        vi.spyOn(client, "request").mockReturnValueOnce(gate.promise);
        child.receiveMessage("old");
        child.send({ v: IPC_VERSION, type: "status", payload: { phase: "ready" } });
        if (kind === "login") child.login({ state: "failed", message: "登录超时" });
        else child.send({ v: IPC_VERSION, type: "status", payload: { phase: "failed" } });
        gate.resolve(selfInfo);
        await vi.advanceTimersByTimeAsync(0);
        expect(bot.online).not.toHaveBeenCalled();
        expect(bot.dispatch).not.toHaveBeenCalled();
        expect(await provider?.get(false, {})).toMatchObject({ state: "failed" });
    });

    it("旧身份查询迟到不能覆盖新轮次或放行旧缓冲", async () => {
        const { bot } = setupPanel();
        const child = await startBot(bot);
        const client = bot["lifecycle"].loginClient;
        if (!client) throw new Error("连接未创建");
        const gate = Promise.withResolvers<unknown>();
        vi.spyOn(client, "request").mockReturnValueOnce(gate.promise);
        child.receiveMessage("old");
        child.send({ v: IPC_VERSION, type: "status", payload: { phase: "ready" } });
        relogin(child);
        gate.resolve({ ...selfInfo, uin: "20002" });
        child.receiveMessage("new");
        await vi.advanceTimersByTimeAsync(0);
        expect(bot.status).toBe(BOT_STATUS.ONLINE);
        expect(bot.dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ messageId: "new" }),
        );
    });

    it("stdin 结束后拒绝指令并立即撤销在线状态，仍等待旧进程退出", async () => {
        const { bot, provider } = setupPanel();
        const child = await startBot(bot);
        child.ready();
        const client = bot["lifecycle"].client;
        expect(bot.status).toBe(BOT_STATUS.ONLINE);
        child.stdin.end();
        expect(client?.sendControl({ command: "status" })).toBe(false);
        expect(bot["lifecycle"].client).toBeNull();
        expect(bot.status).toBe(0);
        expect(
            (await provider?.get(false, { auth: { authority: 5, expiredAt: Date.now() + 10000 } }))
                ?.state,
        ).toBe("idle");
        expect(child.kill).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
        await vi.advanceTimersByTimeAsync(500);
        expect(launch).toHaveBeenCalledOnce();
        child.emit("exit", 1, null);
        await vi.advanceTimersByTimeAsync(100);
        expect(launch).toHaveBeenCalledTimes(2);
    });

    it("预热中软重登，同 ID 可立即重投，迟到的旧预热不再派发或预热用户", async () => {
        const { bot } = setupPanel(SELF_ID, undefined, undefined, {
            autoAssign: true,
            autoAuthorize: 1,
        });
        const child = await startBot(bot);
        child.ready();
        const gate = Promise.withResolvers<void>();
        const channel = vi
            .spyOn(NapukettoDatabase.prototype, "ensureChannel")
            .mockResolvedValue(undefined)
            .mockReturnValueOnce(gate.promise);
        const user = vi
            .spyOn(NapukettoDatabase.prototype, "ensureUser")
            .mockResolvedValue(undefined);
        try {
            child.receiveMessage("same");
            await vi.advanceTimersByTimeAsync(0);
            expect(channel).toHaveBeenCalledOnce();
            relogin(child);
            child.receiveMessage("same");
            await vi.advanceTimersByTimeAsync(0);
            expect(channel).toHaveBeenCalledTimes(2);
            expect(bot.dispatch).toHaveBeenCalledOnce();
            gate.resolve();
            await vi.advanceTimersByTimeAsync(0);
            child.receiveMessage("same");
            await vi.advanceTimersByTimeAsync(0);
            expect(user).toHaveBeenCalledOnce();
            expect(bot.dispatch).toHaveBeenCalledOnce();
        } finally {
            gate.resolve();
            channel.mockRestore();
            user.mockRestore();
        }
    });

    it("公开发送接口在编码期间换轮不向新会话提交", async () => {
        const { bot } = setupPanel();
        const child = await startBot(bot);
        child.ready();
        child.actionResponses.set("msg.sendMessage", { msgId: "unexpected" });
        const sending = bot.sendMessage("50001", "old");
        relogin(child);
        await expect(sending).rejects.toMatchObject({ code: "SESSION_CHANGED", sentIds: [] });
        expect(
            child.received.some(
                (m) => m.type === "action" && m.payload.action === "msg.sendMessage",
            ),
        ).toBe(false);
    });

    it.each([true, false])("通知在原始回调内换轮=%s 时只确认实际送达的轮次", async (inside) => {
        const { bot } = setupPanel();
        const child = await startBot(bot);
        child.ready();
        const payload = {
            service: "ob11",
            name: "request",
            args: [
                {
                    post_type: "request",
                    request_type: "friend",
                    self_id: Number(SELF_ID),
                    user_id: 20001,
                    flag: "710",
                },
            ],
        };
        const friend = () => child.send({ v: IPC_VERSION, type: "event", payload });
        if (inside) {
            // PassThrough 会把 data 回调内写入的新帧留到当前帧结束，直接调用桥入口才能覆盖同步重入。
            bot.onOb11(vi.fn().mockImplementationOnce(() => relogin(child)));
            bot["bridge"].handle(payload);
        } else friend();
        if (inside) expect(bot.dispatch).not.toHaveBeenCalled();
        else {
            expect(bot.dispatch).toHaveBeenCalledOnce();
            relogin(child);
        }
        friend();
        await vi.advanceTimersByTimeAsync(0);
        expect(bot.dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ messageId: "710" }),
        );
    });

    it("不可恢复的配置错误在退出后覆盖笼统引导错误", async () => {
        const { bot, provider } = setupPanel();
        const child = await startBot(bot);
        child.send({
            v: IPC_VERSION,
            type: "status",
            payload: { phase: "failed", error: { code: "INVALID_PARAM", message: "sensitive" } },
        });
        child.emit("exit", 1, null);
        expect(await provider?.get(false, {})).toMatchObject({
            state: "failed",
            terminal: true,
            lastError: "宿主配置校验失败，已停止重试",
        });
    });

    it("首段等待确认时换轮，保留确认 ID，后续段不再提交", async () => {
        const { bot } = setupPanel();
        const child = await startBot(bot);
        child.ready();
        await vi.advanceTimersByTimeAsync(0);
        const client = bot["lifecycle"].client;
        if (!client) throw new Error("未上线");
        const gate = Promise.withResolvers<unknown>();
        const request = vi.spyOn(client, "request").mockReturnValueOnce(gate.promise);
        const sent = vi.fn();
        const sending = bot.internal.sendMessage(
            "private:20001",
            ["first", { type: "message", children: ["second"] }],
            undefined,
            sent,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(request).toHaveBeenCalledWith("msg.sendMessage", expect.anything());
        relogin(child);
        gate.resolve({ msgId: "accepted" });
        await expect(sending).rejects.toMatchObject({
            code: "SESSION_CHANGED",
            sentIds: ["accepted"],
        });
        expect(sent.mock.calls.map(([id]) => id)).toEqual(["accepted"]);
        expect(request.mock.calls.filter(([action]) => action === "msg.sendMessage")).toHaveLength(
            1,
        );
    });

    it("准备媒体期间换轮，首段也不能提交到复用的连接", async () => {
        const { bot } = setupPanel();
        const child = await startBot(bot);
        child.ready();
        const sending = bot.internal.sendMessage("private:20001", "first");
        relogin(child);
        await expect(sending).rejects.toMatchObject({ code: "SESSION_CHANGED", sentIds: [] });
        expect(
            child.received.some(
                (m) => m.type === "action" && m.payload.action === "msg.sendMessage",
            ),
        ).toBe(false);
    });
});
