import { ElementType } from "@napuketto/kernel";
import { h, Session } from "@satorijs/core";
import { describe, expect, it, vi } from "vitest";
import { PNG_BASE64 } from "../fixtures/png.js";
import { makeRawMessage } from "../helpers/events.js";
import { SELF_ID, setupPanel, startBot } from "./harness.js";

vi.mock("@napuketto/media", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@napuketto/media")>()),
    downloadPublicUrl: vi.fn().mockRejectedValue(new Error("下载失败")),
    downloadUrl: vi.fn().mockRejectedValue(new Error("下载失败")),
}));

async function startSender() {
    const { bot, emitted } = setupPanel();
    const child = await startBot(bot);
    child.ready();
    const client = bot["lifecycle"].client;
    if (!client) throw new Error("未上线");
    const sessions = () =>
        emitted.mock.calls.filter(([, type]) => type === "send").map(([session]) => session);
    return { bot, child, client, sessions };
}

describe("Satori 发送会话", () => {
    it("历史坏元素不影响有效消息与翻页", async () => {
        const { bot, child } = await startSender();
        const raw = makeRawMessage({ msgId: "clean" });
        child.actionResponses.set("msg.fetchMessages", [
            {
                ...raw,
                msgId: "bad-text",
                elements: [{ elementType: ElementType.TEXT, textElement: { content: 42 } }],
            },
            {
                ...raw,
                msgId: "bad-path",
                elements: [{ elementType: ElementType.PIC, picElement: { sourcePath: {} } }],
            },
            raw,
            { ...raw, msgId: "next" },
        ]);
        const result = await bot.getMessageList("50001", undefined, "before", 1);
        expect(result.data.map((m) => m.id)).toEqual(["clean"]);
        expect(result.next).toBe("clean");
        expect(bot.logger.warn).toHaveBeenCalledExactlyOnceWith(
            "[napuketto] %s",
            expect.stringContaining("跳过 2 条"),
        );
    });

    it("sendMessage 回传确认 ID 并在群 send 会话保留正文", async () => {
        const { bot, child, sessions } = await startSender();
        child.actionResponses.set("msg.sendMessage", { msgId: "123" });
        await expect(bot.sendMessage("50001", "hello")).resolves.toEqual(["123"]);
        expect(child.received.at(-1)).toMatchObject({
            payload: {
                action: "msg.sendMessage",
                params: { elements: [{ type: "text", text: "hello" }] },
            },
        });
        expect(sessions()).toHaveLength(1);
        const [session] = sessions();
        expect(session).toBeInstanceOf(Session);
        expect(session).toMatchObject({
            channelId: "50001",
            guildId: "50001",
            userId: SELF_ID,
            messageId: "123",
            content: "hello",
        });
        expect(session?.event.message).toMatchObject({
            id: "123",
            content: "hello",
            elements: [h.text("hello")],
        });
    });

    it("多段独立生成正文和元素，跳过无 ID 段", async () => {
        const { bot, client, sessions } = await startSender();
        vi.spyOn(client, "request")
            .mockResolvedValueOnce({ msgId: "first" })
            .mockResolvedValueOnce({ msgId: "" })
            .mockResolvedValueOnce({ msgId: "last" });
        const rich = [h("quote", { id: "42" }), h("at", { id: "20001" }), h("face", { id: "1" })];
        const results = await bot.createMessage("50001", [
            h("message", {}, "first"),
            h("message", {}, "ignored"),
            h("message", {}, ...rich),
        ]);
        expect(results).toMatchObject([
            { id: "first", content: "first", elements: [h.text("first")] },
            { id: "last", content: rich.join(""), elements: rich },
        ]);
        expect(sessions().map((session) => session.event.message)).toEqual(results);
    });

    it("私聊媒体只公开类别和实际降级提示", async () => {
        const { bot, child, sessions } = await startSender();
        child.actionResponses.set("msg.sendMessage", { msgId: "456" });
        const results = await bot.createMessage("private:20001", [
            h("img", { src: `data:image/png;base64,${PNG_BASE64}` }),
            h("img", { src: "https://example.org/private.png" }),
        ]);
        expect(child.received.at(-1)).toMatchObject({
            payload: {
                params: {
                    elements: [
                        { type: "image", path: expect.any(String) },
                        { type: "text", text: "[图片下载失败]" },
                    ],
                },
            },
        });
        expect(results).toMatchObject([
            {
                id: "456",
                content: "[image][图片下载失败]",
                elements: [h.text("[image]"), h.text("[图片下载失败]")],
            },
        ]);
        expect(JSON.stringify(results)).not.toMatch(/private\.png|base64|outbound-media/);
        expect(sessions().map((session) => session.event.message)).toEqual(results);
        expect(sessions()[0]?.isDirect).toBe(true);
    });

    it("后段失败仍发布已确认段的正文", async () => {
        const { bot, client, sessions } = await startSender();
        vi.spyOn(client, "request")
            .mockResolvedValueOnce({ msgId: "first" })
            .mockRejectedValueOnce(new Error("send failed"));
        await expect(
            bot.sendMessage("50001", [h("message", {}, "ok"), h("message", {}, "failed")]),
        ).rejects.toThrow("send failed");
        expect(sessions().map((session) => session.event.message)).toMatchObject([
            { id: "first", content: "ok", elements: [h.text("ok")] },
        ]);
    });
});
