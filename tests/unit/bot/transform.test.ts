/**
 * transform.test.ts：kernel → koishi Universal 形状翻译纯函数单测。
 *
 * transform.ts 仅 import type koishi + 共享常量（无 koishi 运行时）→ 可单测
 * （规避方式见 docs/guides/development.md 单测边界）。覆盖：好友/群/频道/登录信息映射 + 空值兜底。
 */
import { describe, expect, it, vi } from "vitest";
import {
    resolveBotLogin,
    toDirectChannel,
    toFriendList,
    toGuildList,
    toTextChannel,
} from "../../../src/bot/transform.js";

describe("toFriendList", () => {
    it.each([undefined, null, { data: [] }, "bad"])("拒绝非数组好友响应 %j", (raw) => {
        expect(() => toFriendList(raw)).toThrow(
            expect.objectContaining({ code: "INVALID_RESPONSE" }),
        );
    });

    it("空数组 → 空列表", () => {
        expect(toFriendList([])).toEqual({ data: [] });
    });

    it("正常数据映射 uin/nickname", () => {
        expect(toFriendList([{ uin: "10001", nickname: "小明" }])).toEqual({
            data: [
                {
                    user: { id: "10001", name: "小明" },
                    nick: "小明",
                },
            ],
        });
    });

    it("好友备注优先，跳过缺 UIN 条目", () => {
        expect(
            toFriendList([
                null,
                { uid: "u_unknown", uin: null, nickname: "未知 UIN" },
                { uid: "u_bad", uin: " ", nickname: "空 UIN" },
                { uid: "u_friend", uin: "34567", nickname: "昵称", remark: "备注" },
            ]),
        ).toEqual({ data: [{ user: { id: "34567", name: "昵称" }, nick: "备注" }] });
    });

    it("缺 nickname → 用 uin 兜底", () => {
        expect(toFriendList([{ uin: "10002" }])).toEqual({
            data: [
                {
                    user: { id: "10002", name: "10002" },
                    nick: "10002",
                },
            ],
        });
    });
});

describe("toGuildList", () => {
    it.each([undefined, null, { data: [] }, "bad"])("拒绝非数组群响应 %j", (raw) => {
        expect(() => toGuildList(raw)).toThrow(
            expect.objectContaining({ code: "INVALID_RESPONSE" }),
        );
    });

    it("正常数据映射 groupCode/groupName", () => {
        expect(toGuildList([{ groupCode: "888", groupName: "测试群" }])).toEqual({
            data: [{ id: "888", name: "测试群" }],
        });
    });

    it("过滤无身份群条目，仅汇总条数", () => {
        const warn = vi.fn();
        expect(
            toGuildList([null, { groupCode: "", groupName: "private" }, { groupCode: "888" }], {
                warn,
            }),
        ).toEqual({
            data: [{ id: "888", name: "888" }],
        });
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("2 条"));
        expect(warn.mock.calls.flat().join("")).not.toContain("private");
    });

    it("缺 groupName → 用 groupCode 兜底", () => {
        expect(toGuildList([{ groupCode: "999" }])).toEqual({
            data: [{ id: "999", name: "999" }],
        });
    });
});

describe("toDirectChannel", () => {
    it("生成 private:<uin> DIRECT 频道", () => {
        expect(toDirectChannel("10001")).toEqual({
            id: "private:10001",
            type: 1,
            name: "10001",
        });
    });
});

describe("toTextChannel", () => {
    it("有 guildName 用群名", () => {
        expect(toTextChannel("888", "测试群")).toEqual({
            id: "888",
            type: 0,
            name: "测试群",
        });
    });

    it("无 guildName 用 channelId 兜底", () => {
        expect(toTextChannel("888")).toEqual({ id: "888", type: 0, name: "888" });
    });
});

describe("resolveBotLogin 的昵称保护", () => {
    it.each([
        ["20002", "错号"],
        ["10001", "  "],
    ])("快照 %s 不覆盖当前资料", async (uin, nick) => {
        const bot = {
            selfId: "10001",
            user: Object.freeze({ id: "10001", name: "原昵称" }),
            toJSON: () => ({}),
        } as unknown as Parameters<typeof resolveBotLogin>[0];
        await resolveBotLogin(bot, { uin, uid: "uid", nick });
        expect(bot.selfId).toBe("10001");
        expect(bot.user).toEqual({ id: "10001", name: "原昵称" });
    });
});

describe("resolveBotLogin", () => {
    type LoginBot = Parameters<typeof resolveBotLogin>[0];

    function makeBot(getSelf: () => Promise<unknown>) {
        return {
            selfId: "10001",
            user: {},
            toJSON: () => ({ selfId: "10001" }),
            internal: { getSelf },
        } as unknown as LoginBot & { selfId: string; user: Record<string, unknown> };
    }

    it("缺快照时拉取 getSelf，仍绑定配置账号", async () => {
        const bot = makeBot(async () => ({ uin: "10001", nickname: "测试号" }));
        await resolveBotLogin(bot, undefined);
        expect(bot.selfId).toBe("10001");
        expect(bot.user).toEqual({ name: "测试号" });
    });

    it("异步查询返回时已换轮 → 丢弃结果，不写回旧账号", async () => {
        const bot = makeBot(async () => ({ uin: "10001", nickname: "旧账号" }));
        await resolveBotLogin(bot, undefined, () => false);
        expect(bot.selfId).toBe("10001");
        expect(bot.user).toEqual({});
    });

    it("查询结果不是配置账号 → 不写回身份", async () => {
        const bot = makeBot(async () => ({ uin: "20002", nickname: "错误账号" }));
        await resolveBotLogin(bot, undefined);
        expect(bot.user).toEqual({});
    });

    it("快照身份在换轮后也不写回", async () => {
        const bot = makeBot(async () => ({ uin: "10001" }));
        await resolveBotLogin(bot, { uin: "10001", uid: "u1", nick: "旧快照" }, () => false);
        expect(bot.selfId).toBe("10001");
        expect(bot.user).toEqual({});
    });
});
