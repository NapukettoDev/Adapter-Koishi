/**
 * transport.ts：JSON 行传输抽象。
 *
 * 真实实现包装 ChildProcess stdio（stdout 增量分帧 + stdin 发行）；
 * 测试注入内存双端（MemoryLinePair，见 tests/helpers/ipc.ts）。
 */
import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { KernelError } from "@napuketto/kernel";
import { isNativeNoiseLine } from "@napuketto/loader";
import { IpcError } from "../../shared.js";
import { LineFramer } from "./framing.js";
import { DEFAULT_MAX_IPC_LINE_BYTES } from "./limits.js";

/** 订阅集合用快照派发，回调内增删订阅不会改变本次通知。 */
export class SubscriberSet<T extends unknown[]> {
    private readonly handlers = new Set<(...args: T) => void>();

    /** 订阅；返回退订函数。 */
    add(handler: (...args: T) => void): () => void {
        this.handlers.add(handler);
        return () => {
            this.handlers.delete(handler);
        };
    }

    /** 通知全部订阅者（快照遍历，允许回调内退订）。 */
    dispatch(...args: T): void {
        for (const handler of [...this.handlers]) {
            handler(...args);
        }
    }

    /** 清空订阅。 */
    clear(): void {
        this.handlers.clear();
    }
}

/** JSON 行传输接口。 */
export interface IpcLineTransport {
    /** 当前未排空写入的起始时间。 */
    readonly blockedSince?: number | undefined;
    /** 发送一行（编码后的完整消息，含换行）。同步拒写抛错，背压不关闭通道。 */
    write(line: string): void;
    /** 订阅收到的行。返回退订函数。 */
    onLine(callback: (line: string) => void): () => void;
    /** 订阅通道关闭。返回退订函数。 */
    onClose(callback: () => void): () => void;
    /** 关闭通道（幂等）。 */
    close(): void;
}

/**
 * 行传输抽象基类：订阅管理（onLine/onClose/close）与 closed 状态共享。
 * 子类只实现 write 与数据源接线（dispatchLine/onClosed 钩子）。
 */
export abstract class BaseLineTransport implements IpcLineTransport {
    protected readonly lineHandlers = new SubscriberSet<[line: string]>();
    protected readonly closeHandlers = new SubscriberSet<[]>();
    protected closed = false;

    /** 发送一行。 */
    abstract write(line: string): void;

    /** 收到一行并分发（子类在数据源回调中调用；closed 后忽略）。 */
    protected dispatchLine(line: string): void {
        if (!this.closed) {
            this.lineHandlers.dispatch(line);
        }
    }

    onLine(callback: (line: string) => void): () => void {
        return this.lineHandlers.add(callback);
    }

    onClose(callback: () => void): () => void {
        return this.closeHandlers.add(callback);
    }

    close(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.onClosed();
        this.closeHandlers.dispatch();
        this.lineHandlers.clear();
        this.closeHandlers.clear();
    }

    /** 子类钩子：关闭时的资源清理（默认无操作）。 */
    protected onClosed(): void {}
}

/** ChildProcess 传输选项。 */
export interface ChildProcessIpcTransportOptions {
    /** 单条入站 IPC 行字节上限（默认 16 MiB，不含行尾 LF）。 */
    maxLineBytes?: number;
    /** 超限行被整行丢弃时的诊断回调。 */
    onOversizeLine?: (error: IpcError) => void;
    /** 此连接首次收到 stderr 数据，只传递通知。 */
    onStderr?: () => void;
}

/** 基于 ChildProcess stdio 的传输：stdout 增量分帧，stdin 发行。 */
export class ChildProcessIpcTransport extends BaseLineTransport {
    private readonly stdin: Writable;
    private readonly stdout: Readable;
    private readonly framer: LineFramer;
    private readonly onStderr: (() => void) | undefined;
    private readonly onOversizeLine: ((error: IpcError) => void) | undefined;
    private writeFailed = false;
    private lastWriteAt = 0;

    get blockedSince(): number | undefined {
        return this.stdin.writableLength > 0 || this.stdin.writableNeedDrain
            ? this.lastWriteAt
            : undefined;
    }

    private readonly onStdoutLine = (line: string): void => {
        // 整行原生噪音静默丢弃，协议行撕裂留给客户端诊断。
        if (!isNativeNoiseLine(line)) {
            this.dispatchLine(line);
        }
    };

    private readonly onStdoutData = (chunk: Buffer | string): void => {
        this.framer.push(chunk);
    };

    private readonly onStdoutEnd = (): void => {
        this.framer.end();
        this.close();
    };

    private readonly onFramerOversize = (limitBytes: number): void => {
        const error = new IpcError(
            `IPC 入站行超过单行上限（${limitBytes} 字节），已整行丢弃`,
            "IPC_LINE_TOO_LARGE",
        );
        try {
            this.onOversizeLine?.(error);
        } catch {
            // 诊断回调异常不得中断 stdout 的后续分帧。
        }
    };

    private readonly onStderrData = (): void => {
        try {
            this.onStderr?.();
        } catch {
            // 观察回调不能影响底层管道排空。
        }
    };

    private readonly onChildClose = (): void => {
        this.close();
    };

    private readonly handleWriteError = (error?: Error | null): void => {
        if (error == null || this.writeFailed) {
            return;
        }
        // 同一次写入可能先调用回调，随后触发 stdin 的 error 事件。
        this.writeFailed = true;
        this.close();
        this.onWriteError?.(error);
    };

    constructor(
        private readonly child: ChildProcess,
        private readonly onWriteError?: (error: Error) => void,
        options: ChildProcessIpcTransportOptions = {},
    ) {
        super();
        const { stdin, stdout } = child;
        if (stdout === null || stdin === null) {
            throw new KernelError("子进程 stdio 未启用（需要 stdout/stdin pipe）", "INVALID_STATE");
        }
        this.stdin = stdin;
        this.stdout = stdout;
        this.onOversizeLine = options.onOversizeLine;
        // IPC 可以先于 stdin 关闭，已提交的写入此后仍可能触发 error。
        if (!stdin.closed) {
            stdin.on("error", this.handleWriteError);
            stdin.once("close", () => stdin.off("error", this.handleWriteError));
        }
        this.framer = new LineFramer({
            maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_IPC_LINE_BYTES,
            onLine: this.onStdoutLine,
            onOversize: this.onFramerOversize,
        });
        stdout.on("data", this.onStdoutData);
        stdout.on("end", this.onStdoutEnd);
        stdout.once("close", this.onChildClose);
        stdout.once("error", this.onChildClose);
        stdin.once("finish", this.onChildClose);
        stdin.once("close", this.onChildClose);
        // 排空 stderr 防止子进程阻塞。自由文本可能含凭据，不分帧也不转发。
        this.onStderr = options.onStderr;
        if (this.onStderr !== undefined) {
            child.stderr?.once("data", this.onStderrData);
        }
        child.stderr?.resume();
        child.once("close", this.onChildClose);
    }

    write(line: string): void {
        if (this.closed) {
            throw new IpcError("IPC 通道已关闭", "CLOSED");
        }
        const { stdin } = this;
        if (!stdin.writable) {
            const error = new IpcError("IPC stdin 不可写", "IPC_STDIN_UNAVAILABLE");
            this.handleWriteError(stdin.errored ?? error);
            throw error;
        }
        // 即使未达高水位，阻塞写入后追加的行也会留在 Node 内部队列，超时后无法撤回。
        if (this.blockedSince !== undefined || stdin.writableCorked > 0) {
            throw new IpcError("IPC stdin 背压，消息未提交", "IPC_BACKPRESSURE");
        }
        this.lastWriteAt = Date.now();
        stdin.write(line, this.handleWriteError);
        // _write 同步回报失败时 errored 已可见，写回调和 error 事件可能要到下一拍。
        if (stdin.errored !== null) {
            this.handleWriteError(stdin.errored);
            throw new IpcError("IPC stdin 写入失败", "IPC_SEND_FAILED");
        }
    }

    protected override onClosed(): void {
        this.child.off("close", this.onChildClose);
        this.stdout.off("data", this.onStdoutData);
        this.stdout.off("end", this.onStdoutEnd);
        this.stdout.off("close", this.onChildClose);
        this.stdout.off("error", this.onChildClose);
        this.stdin.off("finish", this.onChildClose);
        this.stdin.off("close", this.onChildClose);
        this.stdout.pause();
        this.framer.reset();
        if (this.onStderr !== undefined) {
            this.child.stderr?.off("data", this.onStderrData);
        }
    }
}
