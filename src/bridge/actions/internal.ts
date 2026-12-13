/** 动作桥通过 Bot 注入的 IPC 请求访问子进程的 kernel 和 OB11 动作。 */
import { type CanonicalElement, isRecord } from "@napuketto/kernel";
import type { Universal } from "koishi";
import { IpcError, nonBlank } from "../../shared.js";
import { groupRequestResponse } from "../group-request.js";
import { parseChannelId, recentHistory } from "./codecs.js";
import { toCanonicalMessages } from "./elements.js";
import { prepareOutboundMedia } from "./media/prepare.js";
import {
    readOb11Member,
    readOb11MemberList,
    readOb11User,
    requireFirstPage,
    toOb11QqNumber,
} from "./ob11-resources.js";
import type { MessageListResponse, NapukettoInternalOptions, SentElement } from "./types.js";

const DEFAULT_HISTORY_LIMIT = 20;
// 将包含锚点和探测条目的 IPC count 限制在有符号 32 位整数范围内。
const MAX_HISTORY_LIMIT = 2 ** 31 - 3;

function publicElement(element: CanonicalElement): SentElement {
    switch (element.type) {
        case "text":
        case "at":
        case "face":
        case "reply":
            return element;
        default:
            return { type: "text", text: `[${element.type}]` };
    }
}

/** koishi bot.internal 封装（动作方法签名对齐 koishi Internal 惯例）。 */
export class NapukettoInternal {
    constructor(private readonly options: NapukettoInternalOptions) {}

    get loginGeneration(): number | undefined {
        return this.options.getLoginGeneration?.();
    }

    private resolveMessagePeer(channelId: string, guildId?: string) {
        const peer = parseChannelId(channelId, guildId);
        const self = this.options.getSelfIdentity?.();
        // Linux 原生 getUidByUins 可能没有自己的 UIN 记录，登录已提供同一账号的 UID。
        if (peer.chatType === 1 && peer.peerUin === self?.uin && self.uid !== "") {
            return { chatType: peer.chatType, peerUid: self.uid };
        }
        return peer;
    }

    /**
     * 统一动作调用。
     *
     * 两个动作面（docs/internals/actions.md）：
     * - kernel 动作（点分命名）：`msg.sendMessage` 等，返回 kernel API 原始值；
     * - OB11 动作（snake_case）：`send_like` / `set_group_ban` /
     *   `get_group_msg_history` 等已注册动作（含别名变体），参数与 OneBot 11
     *   规范一致，返回 OB11 标准信封 `{ status, retcode, data, message }`
     *   （retcode=0 / status="ok" 为成功，业务数据在 data）——例：
     *   `const res = await internal._request("send_like", { user_id, times })`。
     */
    _request(action: string, params?: Record<string, unknown>): Promise<unknown> {
        if (action.startsWith("diag.")) {
            return Promise.reject(new IpcError("诊断动作需要调用 requestDiagnostic", "NOT_FOUND"));
        }
        return this.options.request(action, params);
    }

    /** 仅供启用了诊断的受信任进程内集成调用。 */
    requestDiagnostic(action: string, params?: Record<string, unknown>): Promise<unknown> {
        if (this.options.diagnostics !== true || !action.startsWith("diag.")) {
            return Promise.reject(new IpcError("诊断动作不可用", "NOT_FOUND"));
        }
        return this.options.request(action, params);
    }

    /** 发消息：koishi 元素 → canonical →（媒体策略及格式归一化）→ msg.sendMessage。返回消息 id 数组。 */
    async sendMessage(
        channelId: string,
        content: unknown,
        guildId?: string,
        onSent?: (id: string, elements: SentElement[]) => void,
        generation = this.loginGeneration,
    ): Promise<string[]> {
        const peer = this.resolveMessagePeer(channelId, guildId);
        const ids: string[] = [];
        const checkSession = () => {
            if (this.loginGeneration !== generation) {
                throw Object.assign(
                    new IpcError("登录会话已更换，停止发送剩余消息", "SESSION_CHANGED"),
                    {
                        sentIds: ids,
                    },
                );
            }
        };
        for (const elements of toCanonicalMessages(content)) {
            checkSession();
            const sent = await this.sendOne(peer, elements, checkSession);
            if (sent !== undefined) {
                ids.push(sent.id);
                // 从最终提交的分段提取正文，保留下载失败时真正发送的占位文本。
                onSent?.(sent.id, sent.elements.map(publicElement));
            }
        }
        return ids;
    }

    private async sendOne(
        peer: ReturnType<NapukettoInternal["resolveMessagePeer"]>,
        elements: CanonicalElement[],
        checkSession: () => void,
    ): Promise<{ id: string; elements: CanonicalElement[] } | undefined> {
        const prepared = await prepareOutboundMedia(elements, this.options);
        let uncertain = false;
        try {
            checkSession();
            const result = await this.options.request("msg.sendMessage", {
                ...peer,
                elements: prepared.elements,
            });
            const id = isRecord(result) ? nonBlank(result["msgId"]) : undefined;
            return id === undefined ? undefined : { id, elements: prepared.elements };
        } catch (error) {
            uncertain =
                error instanceof IpcError &&
                ["TIMEOUT", "CLOSED", "IPC_SEND_FAILED"].includes(error.code);
            throw error;
        } finally {
            await prepared.cleanup(uncertain);
        }
    }

    /** 撤回消息（messageId → msg.recallMessage）。 */
    async deleteMessage(channelId: string, messageId: string): Promise<void> {
        const peer = this.resolveMessagePeer(channelId);
        if (nonBlank(messageId) === undefined) {
            throw new IpcError("撤回需要消息 ID", "INVALID_PARAM");
        }
        await this.options.request("msg.recallMessage", {
            ...peer,
            msgIds: [messageId],
        });
    }

    async handleFriendRequest(
        messageId: string,
        approve: boolean,
        comment?: string,
    ): Promise<void> {
        this.validateRequestFlag(messageId);
        await this.requestOb11("set_friend_add_request", {
            flag: messageId,
            approve,
            ...(approve && comment !== undefined ? { remark: comment } : {}),
        });
    }

    async handleGuildRequest(messageId: string, approve: boolean, comment?: string): Promise<void> {
        const response = groupRequestResponse(messageId, true, approve, comment);
        if (response === undefined) {
            throw new IpcError("审批群邀请需要 guild-request 的 messageId", "INVALID_PARAM");
        }
        await this.options.request("group.respondToRequest", response);
    }

    async handleGuildMemberRequest(
        messageId: string,
        approve: boolean,
        comment?: string,
    ): Promise<void> {
        const response = groupRequestResponse(messageId, false, approve, comment);
        if (response !== undefined) {
            await this.options.request("group.respondToRequest", response);
            return;
        }
        this.validateRequestFlag(messageId);
        await this.requestOb11("set_group_add_request", {
            flag: messageId,
            approve,
            ...(comment === undefined ? {} : { reason: comment }),
        });
    }

    private validateRequestFlag(flag: string): void {
        if (flag.trim() === "") {
            throw new IpcError("审批需要请求事件的 messageId", "INVALID_PARAM");
        }
    }

    private async requestOb11(action: string, params: Record<string, unknown>): Promise<unknown> {
        const response = await this._request(action, params);
        if (!isRecord(response)) {
            throw new IpcError(`OB11 动作响应格式无效（${action}）`, "INVALID_RESPONSE");
        }
        const retcode = response["retcode"];
        if (retcode !== 0) {
            const code = Number.isInteger(retcode) ? String(retcode) : "INVALID_RESPONSE";
            throw new IpcError(`OB11 动作失败（${action}, ${code}）`, code);
        }
        return response["data"];
    }

    async getUser(userId: string, guildId?: string): Promise<Universal.User> {
        if (guildId !== undefined) {
            return (await this.getGuildMember(guildId, userId)).user;
        }
        const user = toOb11QqNumber(userId);
        const data = await this.requestOb11("get_stranger_info", { user_id: user });
        return readOb11User(data, user);
    }

    async getGuildMember(guildId: string, userId: string) {
        const group = toOb11QqNumber(guildId);
        const user = toOb11QqNumber(userId);
        const data = await this.requestOb11("get_group_member_info", {
            group_id: group,
            user_id: user,
        });
        return readOb11Member(data, group, user);
    }

    async getGuildMemberList(
        guildId: string,
        next?: string,
    ): Promise<Universal.List<Universal.GuildMember>> {
        requireFirstPage(next);
        const group = toOb11QqNumber(guildId);
        const data = await this.requestOb11("get_group_member_list", { group_id: group });
        return readOb11MemberList(data, group);
    }

    async kickGuildMember(guildId: string, userId: string, permanent = false): Promise<void> {
        await this.requestOb11("set_group_kick", {
            group_id: toOb11QqNumber(guildId),
            user_id: toOb11QqNumber(userId),
            reject_add_request: permanent,
        });
    }

    async muteGuildMember(guildId: string, userId: string, duration: number): Promise<void> {
        if (!Number.isSafeInteger(duration) || duration < 0) {
            throw new IpcError("禁言时长必须是非负整数毫秒", "INVALID_PARAM");
        }
        // 不足一秒的正时长不能沿用 0（解除禁言）。
        await this.requestOb11("set_group_ban", {
            group_id: toOb11QqNumber(guildId),
            user_id: toOb11QqNumber(userId),
            duration: Math.ceil(duration / 1000),
        });
    }

    /** 拉取比锚点更早的消息；排序只影响单页显示。 */
    async getMessageList(
        channelId: string,
        next?: string,
        limit = DEFAULT_HISTORY_LIMIT,
        direction: Universal.Direction = "before",
        order: Universal.Order = "asc",
    ): Promise<MessageListResponse<Universal.Message>> {
        if (direction !== "before") {
            throw new IpcError(`消息历史暂不支持 ${direction} 方向`, "UNSUPPORTED");
        }
        if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_HISTORY_LIMIT) {
            throw new IpcError("消息历史 limit 超出支持的正整数范围", "INVALID_PARAM");
        }
        const h = this.options.h;
        if (h === undefined) {
            throw new IpcError("消息历史需要 Koishi 元素工厂", "UNSUPPORTED");
        }

        const peer = this.resolveMessagePeer(channelId);
        const anchor = next || undefined;
        const raw = await this.options.request("msg.fetchMessages", {
            ...peer,
            count: limit + (anchor === undefined ? 1 : 2),
            ...(anchor === undefined ? {} : { msgId: anchor }),
        });
        const channel: Universal.Channel = { id: channelId, type: peer.chatType === 2 ? 0 : 1 };
        const messages = recentHistory(raw, anchor, channel, h, this.options);
        const data = messages.slice(0, limit);
        const cursor = messages.length > limit ? data.at(-1)?.id : undefined;
        if (order !== "desc") data.reverse();
        return { data, ...(cursor === undefined ? {} : { prev: cursor, next: cursor }) };
    }

    /** 标记已读。 */
    async markAsRead(channelId: string): Promise<void> {
        const peer = this.resolveMessagePeer(channelId);
        await this.options.request("msg.markRead", { ...peer });
    }

    /** 群列表。 */
    getGroupList(): Promise<unknown> {
        return this.options.request("group.getGroupList");
    }

    /** 好友列表。 */
    getFriendList(): Promise<unknown> {
        return this.options.request("friend.getFriendList");
    }

    /** 登录账号自身信息。 */
    getSelf(): Promise<unknown> {
        return this.options.request("login.getSelf");
    }
}
