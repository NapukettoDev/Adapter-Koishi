import { ChatType, type RawMessage } from "@napuketto/kernel";
import type { Universal } from "koishi";
import {
    bindKoishiH,
    IpcError,
    nonBlank,
    normalizeMessageTime,
    PRIVATE_PREFIX,
    qqId,
    TEMP_PREFIX,
} from "../../shared.js";
import {
    convertMessage,
    messageIdentities,
    messageSender,
    projectMessage,
} from "../events/adapt.js";
import { validateRawMessage } from "../events/validate.js";
import type { NapukettoInternalOptions, PeerTarget } from "./types.js";

export function parseChannelId(channelId: string, guildId?: string): PeerTarget {
    const temp = channelId.startsWith(TEMP_PREFIX);
    const direct = channelId.startsWith(PRIVATE_PREFIX);
    const id = direct
        ? channelId.slice(temp ? TEMP_PREFIX.length : PRIVATE_PREFIX.length)
        : channelId;
    const peerUin = qqId(id);
    if (peerUin === undefined) {
        throw new IpcError("频道 ID 缺少有效 QQ 号或群号", "INVALID_PARAM");
    }
    const chatType = !direct
        ? ChatType.GROUP
        : temp || nonBlank(guildId) !== undefined
          ? ChatType.C2C_TEMP
          : ChatType.C2C;
    return { chatType, peerUin };
}

/** 顶层格式错误使整个查询失效，条目错误只汇总数量，避免打印用户数据。 */
export function readList<T>(
    raw: unknown,
    action: string,
    decode: (item: unknown) => T | undefined,
    logger?: NapukettoInternalOptions["logger"],
): T[] {
    if (!Array.isArray(raw)) {
        throw new IpcError(`${action} 未返回数组`, "INVALID_RESPONSE");
    }
    const data: T[] = [];
    for (const item of raw) {
        const decoded = decode(item);
        if (decoded !== undefined) data.push(decoded);
    }
    if (data.length !== raw.length) {
        logger?.warn(`${action} 跳过 ${raw.length - data.length} 条无效记录`);
    }
    return data;
}

export function recentHistory(
    raw: unknown,
    anchor: string | undefined,
    channel: Universal.Channel,
    h: NonNullable<NapukettoInternalOptions["h"]>,
    options: NapukettoInternalOptions,
): Universal.Message[] {
    const self = options.getSelfIdentity?.();
    const messages = readList(
        raw,
        "msg.fetchMessages",
        (item) => {
            const result = validateRawMessage(item);
            if (!result.ok) return undefined;
            try {
                return toHistoryMessage(result.message, channel, h, self);
            } catch {
                // 原生元素的嵌套字段可能在 kernel 转换或 Satori 渲染时才暴露类型错误。
                return undefined;
            }
        },
        options.logger,
    );
    const ids = new Set(anchor === undefined ? [] : [anchor]);
    return messages.filter(({ id }) => {
        if (id === undefined || ids.has(id)) return false;
        ids.add(id);
        return true;
    });
}

function toHistoryMessage(
    raw: RawMessage,
    channel: Universal.Channel,
    h: NonNullable<NapukettoInternalOptions["h"]>,
    self?: { uid: string; uin: string },
): Universal.Message {
    const identities = messageIdentities(raw);
    const resolveUin = (uid: string) =>
        self !== undefined && uid === self.uid ? qqId(self.uin) : identities.get(uid);
    const canonical = convertMessage(raw, resolveUin, self?.uin);
    const projected = projectMessage(raw, canonical, bindKoishiH(h), resolveUin);
    const timestamp = normalizeMessageTime(raw.msgTime);
    const user = messageSender(raw, resolveUin);
    const nick = channel.type === 0 ? nonBlank(raw.sendMemberName) : undefined;

    return {
        id: raw.msgId,
        channel,
        ...(channel.type === 0 ? { guild: { id: channel.id } } : {}),
        ...(user === undefined
            ? {}
            : { user, ...(nick === undefined ? {} : { member: { user, nick } }) }),
        content: projected.elements.join(""),
        ...projected,
        ...(timestamp !== undefined ? { timestamp, createdAt: timestamp } : {}),
    };
}
