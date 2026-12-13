/**
 * internal.test.ts：NapukettoInternal 单测（mock request 注入，docs/internals/actions.md）。
 *
 * 语音用例：sendMessage 里 audio → voice 后统一转 silk
 * （mock @napuketto/media，真实文件头判断在 media.test.ts 覆盖）。
 */

import {
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { ElementType } from "@napuketto/kernel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NapukettoInternal } from "../../../../src/bridge/actions/internal.js";
import type { RequestFn } from "../../../../src/bridge/actions/types.js";
import { IpcError } from "../../../../src/shared.js";
import { makeRawMessage, mockH } from "../../../helpers/events.js";

const { encodePcmToSilkMock } = vi.hoisted(() => ({ encodePcmToSilkMock: vi.fn() }));
vi.mock("@napuketto/media", () => ({ encodePcmToSilk: encodePcmToSilkMock }));

/** koishi h 的类型（仅类型引用，测试不加载 koishi 运行时）。 */
type KoishiH = typeof import("koishi").h;

/** 内存 h（mockH 对齐 satorijs 渲染语义；按生产注入的真实类型标注）。 */
const h = mockH() as unknown as KoishiH;

/** 构造 internal + mock request（记录调用，可自定义返回）。 */
function createInternal(
    impl?: (action: string, params?: Record<string, unknown>) => Promise<unknown>,
): {
    internal: NapukettoInternal;
    request: ReturnType<typeof vi.fn<RequestFn>>;
} {
    const request = vi.fn<RequestFn>(impl ?? (async () => ({})));
    const internal = new NapukettoInternal({ request, h });
    return { internal, request };
}

/** koishi audio 元素宽松结构（toCanonicalElements 消费）。 */
function audioElement(src: string): { type: string; attrs: { src: string }; toString(): string } {
    return { type: "audio", attrs: { src }, toString: () => "[audio]" };
}

const img = (src: string) => ({ type: "img", attrs: { src } });

describe("Koishi 请求审批", () => {
    it("拒绝好友请求时不写备注，拒绝群请求时转发理由", async () => {
        const { internal, request } = createInternal(async () => ({ status: "ok", retcode: 0 }));
        await internal.handleFriendRequest("4321", false, "拒绝");
        await internal.handleGuildMemberRequest("90071992547409930", false, "请补充验证");
        expect(request.mock.calls).toEqual([
            ["set_friend_add_request", { flag: "4321", approve: false }],
            [
                "set_group_add_request",
                { flag: "90071992547409930", approve: false, reason: "请补充验证" },
            ],
        ]);
    });

    it("空 ID、OB11 业务失败和异常信封均拒绝", async () => {
        const { internal, request } = createInternal(async () => ({
            status: "failed",
            retcode: 102,
        }));
        await expect(internal.handleFriendRequest("", true)).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        expect(request).not.toHaveBeenCalled();
        await expect(internal.handleGuildMemberRequest("42", false)).rejects.toMatchObject({
            code: "102",
        });
        request.mockResolvedValueOnce(null);
        await expect(internal.handleFriendRequest("43", true)).rejects.toMatchObject({
            code: "INVALID_RESPONSE",
        });
    });
});

describe("NapukettoInternal", () => {
    let dir: string;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "napuketto-koishi-internal-"));
        encodePcmToSilkMock.mockReset();
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it("sendMessage：群聊 → msg.sendMessage（元素反向映射）", async () => {
        const { internal, request } = createInternal(async () => ({ msgId: "m1" }));
        const ids = await internal.sendMessage("123456789", "你好");
        expect(ids).toEqual(["m1"]);
        expect(request).toHaveBeenCalledWith("msg.sendMessage", {
            chatType: 2,
            peerUin: "123456789",
            elements: [{ type: "text", text: "你好" }],
        });
    });

    it("sendMessage：白名单语音只暂存一次，IPC 消费 SILK 后清理并保留输入", async () => {
        const source = join(dir, "voice.ogg");
        writeFileSync(source, "OggS");
        let silk = "";
        let staged = "";
        encodePcmToSilkMock.mockImplementation(async (input: string) => {
            staged = input;
            silk = input.replace(/\.ogg$/, ".silk");
            writeFileSync(silk, "silk");
            return silk;
        });
        const request = vi.fn<RequestFn>(async (_action, params) => {
            expect(dirname(staged)).not.toBe(dir);
            expect(staged).toBe(normalize(staged));
            expect(readdirSync(dirname(staged)).sort()).toEqual([basename(staged), basename(silk)]);
            expect(readFileSync(staged, "utf8")).toBe("OggS");
            expect(params?.["elements"]).toEqual([
                { type: "voice", path: silk.replaceAll("\\", "/") },
            ]);
            expect(existsSync(silk)).toBe(true);
            throw new Error("IPC failed");
        });
        const internal = new NapukettoInternal({ request, localMediaRoots: [dir] });
        await expect(internal.sendMessage("123456789", [audioElement(source)])).rejects.toThrow(
            "IPC failed",
        );
        expect(request).toHaveBeenCalledOnce();
        expect(existsSync(dirname(staged))).toBe(false);
        expect(existsSync(silk)).toBe(false);
        expect(existsSync(source)).toBe(true);
    });

    it.each([false, true])("白名单在 IPC 消费时提供稳定副本（IPC 失败：%s）", async (fails) => {
        const file = join(dir, "海报.png");
        const moved = join(dir, "已移走.png");
        writeFileSync(file, "original");
        let staged = "";
        const request = vi.fn<RequestFn>(async (action, params) => {
            expect(action).toBe("msg.sendMessage");
            const elements = params?.["elements"] as { type: string; path: string }[];
            expect(elements).toHaveLength(1);
            expect(elements[0]?.type).toBe("image");
            staged = elements[0]?.path ?? "";
            expect(extname(staged)).toBe(".png");
            expect(dirname(staged)).not.toBe(dir);
            renameSync(file, moved);
            writeFileSync(file, "replacement");
            expect(readFileSync(staged, "utf8")).toBe("original");
            if (fails) {
                throw new Error("IPC failed");
            }
            return { msgId: "1" };
        });
        const internal = new NapukettoInternal({
            request,
            localFilePolicy: "allowlist",
            localMediaRoots: [dir],
        });
        const send = internal.sendMessage("123456", img(pathToFileURL(file).href));
        if (fails) {
            await expect(send).rejects.toThrow("IPC failed");
        } else {
            await expect(send).resolves.toEqual(["1"]);
        }
        expect(request).toHaveBeenCalledOnce();
        expect(staged).not.toBe("");
        expect(existsSync(dirname(staged))).toBe(false);
        expect(readFileSync(moved, "utf8")).toBe("original");
        expect(readFileSync(file, "utf8")).toBe("replacement");
    });

    it("IPC 超时后保留工作文件直到延迟清理", async () => {
        vi.useFakeTimers();
        try {
            const outboundRoot = join(dir, "outbound-media");
            let staged = "";
            const request = vi.fn<RequestFn>(async (_action, params) => {
                const elements = params?.["elements"] as { path: string }[];
                staged = elements[0]?.path ?? "";
                throw new IpcError("模拟超时", "TIMEOUT");
            });
            const internal = new NapukettoInternal({ request, outboundRoot });
            await expect(
                internal.sendMessage("123456", img("data:image/png;base64,YQ==")),
            ).rejects.toMatchObject({ code: "TIMEOUT" });
            expect(dirname(dirname(normalize(staged)))).toBe(outboundRoot);
            expect(readFileSync(staged, "utf8")).toBe("a");
            await vi.advanceTimersByTimeAsync(119_999);
            expect(existsSync(staged)).toBe(true);
            await vi.advanceTimersByTimeAsync(1);
            vi.useRealTimers();
            await vi.waitFor(() => expect(existsSync(staged)).toBe(false));
        } finally {
            vi.useRealTimers();
        }
    });

    it("标准发送执行本地策略，原始 OB11 请求保留参数与响应", async () => {
        const response = { status: "ok", retcode: 0, data: {} };
        const request = vi.fn<RequestFn>(async () => response);
        const internal = new NapukettoInternal({
            request,
            localFilePolicy: "allowlist",
            remoteMediaPolicy: "public-only",
        });
        const file = join(dir, "outside.png");
        writeFileSync(file, "test");
        await expect(internal.sendMessage("123456", img(file))).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        expect(request).not.toHaveBeenCalled();
        await expect(
            internal._request("download_file", { url: "http://localhost/image" }),
        ).resolves.toBe(response);
        expect(request).toHaveBeenLastCalledWith("download_file", {
            url: "http://localhost/image",
        });
    });

    it("原始入口拒绝诊断，可信专用入口需要显式授权", async () => {
        const action = "diag.richMediaTmpPaths";
        const request = vi.fn<RequestFn>(async () => ({}));
        const defaults = new NapukettoInternal({ request });
        const trusted = new NapukettoInternal({ request, diagnostics: true });
        await expect(defaults.requestDiagnostic(action)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        await expect(trusted._request(action)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(trusted.requestDiagnostic("msg.sendMessage")).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        expect(request).not.toHaveBeenCalled();
        await expect(trusted.requestDiagnostic(action)).resolves.toEqual({});
        expect(request).toHaveBeenCalledExactlyOnceWith(action, undefined);
    });

    it("sendMessage：私聊 → chatType=1", async () => {
        const { internal, request } = createInternal(async () => ({ msgId: "m2" }));
        await internal.sendMessage("private:10001", "在吗");
        expect(request).toHaveBeenCalledWith("msg.sendMessage", {
            chatType: 1,
            peerUin: "10001",
            elements: [{ type: "text", text: "在吗" }],
        });
    });

    it("消息动作使用登录 UID 寻址自聊", async () => {
        const request = vi.fn<RequestFn>(async (action) =>
            action === "msg.fetchMessages" ? [] : { msgId: "self-message" },
        );
        const internal = new NapukettoInternal({
            request,
            h,
            getSelfIdentity: () => ({ uin: "10001", uid: "u_self" }),
        });
        const channel = "private:10001";
        await expect(internal.sendMessage(channel, "发给自己")).resolves.toEqual(["self-message"]);
        await internal.getMessageList(channel);
        await internal.markAsRead(channel);
        await internal.deleteMessage(channel, "self-message");

        expect(request.mock.calls.map(([action, params]) => [action, params?.["peerUid"]])).toEqual(
            [
                ["msg.sendMessage", "u_self"],
                ["msg.fetchMessages", "u_self"],
                ["msg.markRead", "u_self"],
                ["msg.recallMessage", "u_self"],
            ],
        );
    });

    it("sendMessage：空内容 → 不请求返回 []", async () => {
        const { internal, request } = createInternal();
        const ids = await internal.sendMessage("123", "");
        expect(ids).toEqual([]);
        expect(request).not.toHaveBeenCalled();
    });

    it("sendMessage：result 无 msgId → 返回 []", async () => {
        const { internal } = createInternal(async () => ({}));
        const ids = await internal.sendMessage("123", "hi");
        expect(ids).toEqual([]);
    });

    it("deleteMessage → msg.recallMessage", async () => {
        const { internal, request } = createInternal();
        await internal.deleteMessage("123", "mid-1");
        expect(request).toHaveBeenCalledWith("msg.recallMessage", {
            chatType: 2,
            peerUin: "123",
            msgIds: ["mid-1"],
        });
    });

    it("markAsRead → msg.markRead", async () => {
        const { internal, request } = createInternal();
        await internal.markAsRead("123");
        expect(request).toHaveBeenCalledWith("msg.markRead", {
            chatType: 2,
            peerUin: "123",
        });
    });

    it("getGroupList / getFriendList / getSelf 透传", async () => {
        const { internal, request } = createInternal(async () => []);
        await internal.getGroupList();
        await internal.getFriendList();
        await internal.getSelf();
        expect(request).toHaveBeenNthCalledWith(1, "group.getGroupList");
        expect(request).toHaveBeenNthCalledWith(2, "friend.getFriendList");
        expect(request).toHaveBeenNthCalledWith(3, "login.getSelf");
    });

    it("_request 透传（传输抽象）", async () => {
        const { internal, request } = createInternal(async () => ({ ok: 1 }));
        const value = await internal._request("msg.sendMessage", { chatType: 2 });
        expect(value).toEqual({ ok: 1 });
        expect(request).toHaveBeenCalledWith("msg.sendMessage", { chatType: 2 });
    });
});

describe("getMessageList", () => {
    it.each([null, undefined, "bad", { data: [] }])("拒绝非数组历史响应 %j", async (raw) => {
        const { internal } = createInternal(async () => raw);
        await expect(internal.getMessageList("123")).rejects.toMatchObject({
            code: "INVALID_RESPONSE",
        });
    });

    it("缺失 senderUid 和自身身份时不误认发送者", async () => {
        const raw = {
            ...makeRawMessage({ msgId: "anonymous" }),
            senderUid: undefined,
            senderUin: undefined,
        };
        const { internal } = createInternal(async () => [raw]);
        const result = await internal.getMessageList("123");
        expect(result.data).toHaveLength(1);
        expect(result.data[0]?.user).toBeUndefined();
    });

    it("仅汇总坏记录条数，不计锚点与重复项", async () => {
        const warn = vi.fn();
        const valid = makeRawMessage({ msgId: "valid" });
        const internal = new NapukettoInternal({
            h,
            logger: { warn },
            request: async () => [
                makeRawMessage({ msgId: "anchor" }),
                valid,
                valid,
                null,
                { msgId: "private" },
            ],
        });
        const page = await internal.getMessageList("123", "anchor");
        expect(page.data.map((message) => message.id)).toEqual(["valid"]);
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("2 条"));
        expect(warn.mock.calls.flat().join("")).not.toContain("private");
    });

    it("将群聊历史转为 Koishi 消息，保留原始 ID、文本、引用和毫秒精度", async () => {
        const raw = makeRawMessage({
            msgId: "7483933495418198130",
            msgTime: "1700000000123",
            elements: [
                { elementType: ElementType.REPLY, replyElement: { replayMsgId: "original" } },
                { elementType: ElementType.TEXT, textElement: { content: "你好" } },
            ],
        });
        const { internal, request } = createInternal(async () => [raw]);
        const result = await internal.getMessageList("10001");
        expect(request).toHaveBeenCalledWith("msg.fetchMessages", {
            chatType: 2,
            peerUin: "10001",
            count: 21,
        });
        expect(result).toEqual({
            data: [
                {
                    id: "7483933495418198130",
                    user: { id: "20001", name: "小明" },
                    channel: { id: "10001", type: 0 },
                    guild: { id: "10001" },
                    elements: [h.text("你好")],
                    content: "你好",
                    quote: { id: "original" },
                    timestamp: 1_700_000_000_123,
                    createdAt: 1_700_000_000_123,
                },
            ],
        });
    });

    it("私聊频道固定为查询对端，发送者取自各条记录，非法时间省略", async () => {
        const received = makeRawMessage({
            chatType: 1,
            msgId: "received",
            msgTime: "0",
            sendNickName: "",
            sendMemberName: "对方",
        });
        const sent = makeRawMessage({
            chatType: 1,
            msgId: "sent",
            msgTime: "1600000000",
            senderUin: "10086",
            sendNickName: "本人",
        });
        const { internal, request } = createInternal(async () => [received, sent, { msgId: "" }]);
        const { data } = await internal.getMessageList("private:20001");
        expect(request).toHaveBeenCalledWith("msg.fetchMessages", {
            chatType: 1,
            peerUin: "20001",
            count: 21,
        });
        expect(data).toMatchObject([
            {
                id: "sent",
                user: { id: "10086", name: "本人" },
                channel: { id: "private:20001", type: 1 },
                timestamp: 1_600_000_000_000,
            },
            {
                id: "received",
                user: { id: "20001", name: "对方" },
                channel: { id: "private:20001" },
            },
        ]);
        expect(data[1]).not.toHaveProperty("timestamp");
        expect(data[1]).not.toHaveProperty("createdAt");
        expect(data[0]).not.toHaveProperty("guild");
    });

    it.each([true, false])(
        "翻页不重复锚点且顺序不影响游标（服务端含锚点=%s）",
        async (inclusive) => {
            const history = ["newest", "newer", "older", "oldest"].map((msgId) =>
                makeRawMessage({ msgId }),
            );
            const { internal, request } = createInternal(async (_action, params) => {
                const anchor = params?.["msgId"];
                const index = history.findIndex((message) => message.msgId === anchor);
                const start = index < 0 ? 0 : index + (inclusive ? 0 : 1);
                return history.slice(start, start + Number(params?.["count"]));
            });

            const first = await internal.getMessageList("123", undefined, 2);
            expect(first.data.map((message) => message.id)).toEqual(["newer", "newest"]);
            expect(first).toMatchObject({ next: "newer", prev: "newer" });
            expect(request).toHaveBeenNthCalledWith(1, "msg.fetchMessages", {
                chatType: 2,
                peerUin: "123",
                count: 3,
            });

            const second = await internal.getMessageList("123", first.next, 1, "before", "desc");
            expect(second.data.map((message) => message.id)).toEqual(["older"]);
            expect(second).toMatchObject({ next: "older", prev: "older" });
            expect(request).toHaveBeenNthCalledWith(2, "msg.fetchMessages", {
                chatType: 2,
                peerUin: "123",
                count: 3,
                msgId: "newer",
            });

            const last = await internal.getMessageList("123", second.next, 1);
            expect(last.data.map((message) => message.id)).toEqual(["oldest"]);
            expect(last).not.toHaveProperty("next");
            expect(last).not.toHaveProperty("prev");
            await expect(internal.getMessageList("123", "oldest", 1)).resolves.toEqual({
                data: [],
            });

            const descending = await internal.getMessageList("123", undefined, 2, "before", "desc");
            expect(descending.data.map((message) => message.id)).toEqual(["newest", "newer"]);
            expect(descending.next).toBe(first.next);
        },
    );

    it.each(["after", "around"] as const)("明确拒绝 %s 分页", async (direction) => {
        const { internal, request } = createInternal();
        await expect(internal.getMessageList("123", "a", 1, direction)).rejects.toMatchObject({
            code: "UNSUPPORTED",
        });
        expect(request).not.toHaveBeenCalled();
    });

    it.each([0, -1, 1.5, NaN, Infinity, 2 ** 31])("拒绝非法 limit %s", async (limit) => {
        const { internal, request } = createInternal();
        await expect(internal.getMessageList("123", undefined, limit)).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        expect(request).not.toHaveBeenCalled();
    });
});

describe("Koishi 消息边界和路由", () => {
    it.each([null, {}, { msgId: null }, { msgId: 12 }, { msgId: "" }, { msgId: " " }])(
        "无有效 ID 的宿主结果 %j 不生成发送回调",
        async (response) => {
            const { internal } = createInternal(async () => response);
            const onSent = vi.fn();
            await expect(internal.sendMessage("123", "消息", undefined, onSent)).resolves.toEqual(
                [],
            );
            expect(onSent).not.toHaveBeenCalled();
        },
    );

    it("只回报带 ID 的分段发送，后段失败前仍交付已取得的 ID", async () => {
        const { internal, request } = createInternal(async () => ({}));
        request
            .mockResolvedValueOnce({ msgId: "first" })
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("send failed"));
        const onSent = vi.fn();
        const message = (text: string) => h("message", {}, h.text(text));
        await expect(
            internal.sendMessage(
                "123",
                [message("first"), message("empty"), message("third")],
                undefined,
                onSent,
            ),
        ).rejects.toThrow("send failed");
        expect(onSent).toHaveBeenCalledExactlyOnceWith("first", [{ type: "text", text: "first" }]);
        expect(request.mock.calls.map(([, params]) => params?.["elements"])).toEqual(
            ["first", "empty", "third"].map((text) => [{ type: "text", text }]),
        );
    });

    it("同一临时频道发送、撤回、历史、已读请求都走 TEMP", async () => {
        const record = makeRawMessage({ chatType: 100, peerUin: "24680" });
        const { internal, request } = createInternal(async (action) =>
            action === "msg.fetchMessages" ? [record, record, null, { msgId: " " }] : {},
        );
        const channel = "private:temp:24680";
        await internal.sendMessage(channel, "消息");
        await internal.deleteMessage(channel, record.msgId);
        const { data } = await internal.getMessageList(channel);
        await internal.markAsRead(channel);
        expect(data).toHaveLength(1);
        expect(data[0]?.channel).toEqual({ id: channel, type: 1 });
        expect(data[0]).not.toHaveProperty("guild");
        expect(
            request.mock.calls.map(([action, params]) => [
                action,
                params?.["chatType"],
                params?.["peerUin"],
            ]),
        ).toEqual([
            ["msg.sendMessage", 100, "24680"],
            ["msg.recallMessage", 100, "24680"],
            ["msg.fetchMessages", 100, "24680"],
            ["msg.markRead", 100, "24680"],
        ]);
    });

    it("空频道和空撤回 ID 在进入 IPC 之前被拒绝", async () => {
        const { internal, request } = createInternal();
        await expect(internal.markAsRead("private:temp:")).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        await expect(internal.deleteMessage("123", " ")).rejects.toMatchObject({
            code: "INVALID_PARAM",
        });
        expect(request).not.toHaveBeenCalled();
    });
});
