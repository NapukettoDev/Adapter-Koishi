/** Satori 编码器收集元素，由动作桥分段提交，按宿主确认结果逐条发布 send。 */
import { type Bot, h, MessageEncoder } from "koishi";
import type { NapukettoInternal } from "../bridge/actions/internal.js";
import { bindKoishiH, PRIVATE_PREFIX, toKoishiElements } from "../shared.js";

// 使用 satorijs Context 满足 MessageEncoder / Bot 基类的约束。
type SatoriContext = Bot["ctx"];

/** 消息编码器：收集 koishi 元素 → flush 时经 internal.sendMessage 发送。 */
export class NapukettoMessageEncoder<
    C extends SatoriContext = SatoriContext,
> extends MessageEncoder<C, Bot<C>> {
    // render 和 before-send 都可能异步等待，不能等到 flush 才读取当前代次。
    private readonly generation = (this.bot.internal as NapukettoInternal).loginGeneration;
    private readonly children: unknown[] = [];

    override async prepare(): Promise<void> {
        await super.prepare();
        const channel = this.session.event.channel;
        if (channel && !channel.type) {
            // protocol Channel.Type：DIRECT=1 / TEXT=0（const enum，verbatimModuleSyntax 禁访问）
            channel.type = channel.id.startsWith(PRIVATE_PREFIX) ? 1 : 0;
        }
        if (!this.session.isDirect) {
            this.session.guildId ??= this.channelId;
        }
    }

    /** 收集元素。 */
    override async visit(element: h): Promise<void> {
        this.children.push(element);
    }

    /** 一次性发送收集的元素 → session 'send' 事件。 */
    override async flush(): Promise<void> {
        if (this.children.length === 0) {
            return;
        }
        const children = this.children.splice(0);
        const internal = this.bot.internal as NapukettoInternal;
        await internal.sendMessage(
            this.channelId,
            children,
            this.session.guildId,
            (id, sent) => {
                const elements = toKoishiElements(sent, bindKoishiH(h));
                const session = this.bot.session({
                    type: "send",
                    message: { id, elements, content: elements.join("") },
                });
                session.userId = this.bot.selfId;
                session.channelId = this.channelId;
                if (this.session.guildId !== undefined) {
                    session.guildId = this.session.guildId;
                }
                session.isDirect = this.session.isDirect;
                session.app.emit(session, "send", session);
                if (session.event.message !== undefined) {
                    this.results.push(session.event.message);
                }
            },
            this.generation,
        );
    }
}
