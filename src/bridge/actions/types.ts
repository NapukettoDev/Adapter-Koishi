/** 动作桥类型（docs/internals/actions.md）。 */
import type { CanonicalElement, SelfInfo } from "@napuketto/kernel";
import type { h, Universal } from "koishi";
import type { OutboundMediaPolicy } from "../../shared.js";

/** 传输抽象：IPC 动作请求（由 Bot 注入，使用当前已验证的客户端）。 */
export type RequestFn = (action: string, params?: Record<string, unknown>) => Promise<unknown>;

/** 发送确认只公开可直接重建正文的元素，不对外暴露媒体文件信息。 */
export type SentElement = Extract<CanonicalElement, { type: "text" | "at" | "face" | "reply" }>;

/** 动作桥选项。 */
export interface NapukettoInternalOptions extends OutboundMediaPolicy {
    /** 传输抽象（IPC 动作请求）。 */
    request: RequestFn;
    diagnostics?: boolean;
    /** 运行 Koishi 的账户控制的临时文件根。 */
    outboundRoot?: string;
    /** 软重登前后可能复用相同的 IPC 客户端。 */
    getLoginGeneration?: () => number;
    /** 登录返回的身份，用于私聊自身时直接获取 UID。 */
    getSelfIdentity?: () => Pick<SelfInfo, "uin" | "uid"> | undefined;
    /** Koishi 元素工厂，历史查询时使用。 */
    h?: typeof h;
    /** 远程媒体下载失败等告警日志（缺省静默）。 */
    logger?: { warn(message: string): void };
}

/** Peer 目标参数（channelId 解析结果，loader 侧 toPeer 消费）。 */
export interface PeerTarget {
    chatType: number;
    peerUin: string;
}

/** Koishi 双向分页列表。 */
export type MessageListResponse<T> = Universal.BidiList<T>;
