/**
 * transform.ts：kernel 数据 → koishi Universal 形状翻译。
 *
 * 纯函数（仅 import type koishi Universal，不 import 运行时）→ 可单测
 * （docs/guides/development.md 单测边界：koishi 运行时 import 会崩单测）。
 *
 * 职责：好友/群/频道/登录信息的形状映射，bot.ts 的 override 方法只做
 * 「internal 调用 + 委托本模块翻译」。
 */
import { isRecord } from "@napuketto/kernel";
import type { Bot, Universal } from "koishi";
import { readList } from "../bridge/actions/codecs.js";
import type { NapukettoInternal } from "../bridge/actions/internal.js";
import type { NapukettoInternalOptions } from "../bridge/actions/types.js";
import type { LoginSnapshot } from "../console/login-state.js";
import { nonBlank, PRIVATE_PREFIX, qqId } from "../shared.js";

/** kernel 好友列表 → koishi Universal.Friend 列表。 */
export function toFriendList(
    raw: unknown,
    logger?: NapukettoInternalOptions["logger"],
): Universal.List<Universal.Friend> {
    const data = readList(
        raw,
        "friend.getFriendList",
        (friend) => {
            if (!isRecord(friend)) return undefined;
            const id = qqId(friend["uin"]);
            if (id === undefined) return undefined;
            const name = nonBlank(friend["nickname"]) ?? id;
            return { user: { id, name }, nick: nonBlank(friend["remark"]) ?? name };
        },
        logger,
    );
    return { data };
}

/** kernel 群列表 → koishi Universal.Guild 列表。 */
export function toGuildList(
    raw: unknown,
    logger?: NapukettoInternalOptions["logger"],
): Universal.List<Universal.Guild> {
    const data = readList(
        raw,
        "group.getGroupList",
        (group) => {
            if (!isRecord(group)) return undefined;
            const id = qqId(group["groupCode"]);
            return id === undefined ? undefined : { id, name: nonBlank(group["groupName"]) ?? id };
        },
        logger,
    );
    return { data };
}

/** 私聊频道（`private:<uin>`）。 */
export function toDirectChannel(userId: string): Universal.Channel {
    return {
        id: `${PRIVATE_PREFIX}${userId}`,
        type: 1, // Channel.Type.DIRECT（const enum，verbatimModuleSyntax 禁访问）
        name: userId,
    } satisfies Universal.Channel;
}

/** 群聊频道（channelId = 群号）。 */
export function toTextChannel(channelId: string, guildName?: string): Universal.Channel {
    return {
        id: channelId,
        type: 0, // Channel.Type.TEXT（const enum，verbatimModuleSyntax 禁访问）
        name: guildName ?? channelId,
    } satisfies Universal.Channel;
}

/** Satori 的 user.id 与 selfId 联动。账号由构造器固定，后续只刷新同一账号的昵称。 */
export function syncUser(bot: Pick<Bot, "selfId" | "user">, uin: unknown, nick: unknown): void {
    const name = nonBlank(nick);
    if (bot.user && uin === bot.selfId && name !== undefined) {
        bot.user.name = name;
    }
}

type LoginBot = Pick<Bot, "selfId" | "user" | "toJSON"> & {
    internal: Pick<NapukettoInternal, "getSelf">;
};

/**
 * 登录推送已有自身信息时直接使用，缺省时才向宿主拉取。
 *
 * `isCurrent` 绑定调用时的驱动/登录轮次：异步查询返回后若已经软重登或换轮，
 * 结果必须丢弃，不能把旧账号写回 bot.selfId/user。
 */
export async function resolveBotLogin(
    bot: LoginBot,
    self: LoginSnapshot["self"],
    isCurrent: () => boolean = () => true,
): Promise<Universal.Login> {
    if (self !== undefined) {
        if (isCurrent()) {
            syncUser(bot, self.uin, self.nick);
        }
    } else {
        const data = await bot.internal.getSelf();
        if (isCurrent() && isRecord(data)) {
            syncUser(bot, data["uin"], data["nickname"]);
        }
    }
    return bot.toJSON();
}
