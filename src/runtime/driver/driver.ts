import { IpcError } from "../../shared.js";
import type { NapukettoIpcClient } from "../ipc/index.js";
import { BootResyncBuffer } from "./boot-resync.js";
import { connectHost } from "./client-events.js";
import { HeartbeatMonitor, RestartScheduler } from "./supervision.js";
import { type HostProcess, HostTerminator } from "./terminator.js";
import type {
    AccountOwner,
    AccountOwners,
    DriverEvents,
    DriverLaunchResult,
    DriverOptions,
    DriverState,
} from "./types.js";

/** 自建宿主的状态转换、IPC 接线与协作者编排。 */
export class NapukettoDriver {
    private state: DriverState = "idle";
    private client: NapukettoIpcClient | null = null;
    private host: HostProcess | null = null;
    private launching = false;
    private spawnAt = 0;
    private stopCompletion: ReturnType<typeof Promise.withResolvers<void>> | null = null;

    private readonly options: DriverOptions;
    private readonly events: DriverEvents;
    private readonly owners: AccountOwners;
    private readonly restart: RestartScheduler;
    private readonly heartbeat: HeartbeatMonitor;
    private readonly resync = new BootResyncBuffer(
        () => this.state === "booting",
        () => this.client?.sendControl({ command: "status" }),
        (payload) => this.events.onEvent?.(payload),
    );
    private readonly terminator = new HostTerminator({
        isCurrent: (host) => this.host === host,
        getClient: () => this.client,
        closeClient: () => this.closeClient(),
        onTerminating: () => this.setState("terminating"),
        stopHeartbeat: () => this.heartbeat.stop(),
        onTimeout: () => this.resolveStop("failed"),
        onLoginRestart: () => this.events.onLoginRestart?.(),
        onError: (error) => this.events.onError?.(error),
    });

    constructor(options: DriverOptions) {
        this.options = { ...options };
        this.events = options.events;
        this.owners = options.accountOwners ?? sharedAccountOwners;
        this.restart = new RestartScheduler(options.restart);
        this.heartbeat = new HeartbeatMonitor(
            {
                seenAt: () => this.client?.heartbeatReference ?? 0,
                spawnAt: () => this.spawnAt,
                state: () => this.state,
            },
            {
                intervalMs: 1_000,
                timeoutMs: options.heartbeatTimeoutMs ?? 45_000,
                onStale: () => {
                    if (this.host !== null) {
                        this.disconnect(this.host);
                    }
                },
            },
        );
    }

    get currentState(): DriverState {
        return this.state;
    }

    get currentClient(): NapukettoIpcClient | null {
        return (this.state === "booting" || this.state === "ready") && this.client?.alive
            ? this.client
            : null;
    }

    get restartAttempts(): number {
        return this.restart.attempts;
    }

    start(): void {
        if (this.state === "stopped") {
            this.restart.reset();
            this.setState("idle");
        }
        if (this.state === "idle") {
            void this.spawnProcess("spawning");
        }
    }

    /** 仅由当前登录轮次在身份检查结束后放行或丢弃缓冲。 */
    resolveEvents(verified: boolean): void {
        if (verified && this.state === "ready" && this.events.canDispatch?.()) {
            this.resync.flush();
        } else {
            this.resync.discard();
        }
    }

    restartLogin(): boolean {
        if (this.host === null || this.currentClient === null) {
            return false;
        }
        this.terminator.begin(this.host, "restart");
        return true;
    }

    /** 停止期间取消重启，等旧宿主确认退出或终止超时。 */
    stop(): Promise<void> {
        if (this.stopCompletion !== null) {
            return this.stopCompletion.promise;
        }
        if (this.state === "idle" || this.state === "stopped") {
            return Promise.resolve();
        }
        const host = this.host;
        if (this.state === "failed" && host === null) {
            return Promise.resolve();
        }
        const completion = Promise.withResolvers<void>();
        this.stopCompletion = completion;
        this.setState("stopping");
        this.restart.cancel();
        if (host !== null) {
            this.terminator.begin(host, "stop");
        } else if (!this.launching) {
            this.resolveStop("stopped");
        }
        return completion.promise;
    }

    private async spawnProcess(state: "spawning" | "restarting"): Promise<void> {
        this.setState(state);
        this.launching = true;
        const { accountDir } = this.options;
        let result: DriverLaunchResult;
        try {
            if (accountDir !== undefined) {
                const release = this.owners.waitForRelease(accountDir);
                if (release !== undefined) {
                    await release;
                }
                if (this.state === "stopping") {
                    this.launching = false;
                    this.resolveStop("stopped");
                    return;
                }
                this.owners.claim(accountDir, this);
            }
            result = await this.options.launch();
        } catch (error) {
            this.launching = false;
            this.owners.release(accountDir, this);
            if (this.state === "stopping") {
                this.resolveStop("stopped");
            } else {
                this.setState("failed");
                this.events.onExit?.({ code: null, signal: null, reason: "spawn-error" });
                this.events.onError?.(error);
            }
            return;
        }
        this.launching = false;
        const host = this.terminator.watch(result, this.state === "stopping" ? "stop" : "crash", {
            onAttach: (host) => (this.host = host),
            onExit: (host, code, signal) => this.handleChildExit(host, code, signal),
            onSpawnError: (host) => this.terminator.begin(host, "spawn-error"),
        });
        if (host === null) {
            return;
        }
        if (this.state === "stopping") {
            this.terminator.begin(host, "stop");
        } else {
            this.connect(host);
        }
    }

    private disconnect(host: HostProcess): void {
        this.terminator.begin(host, "stale");
        this.events.onDisconnected?.();
    }

    private connect(host: HostProcess): void {
        connectHost(host, this.options, {
            onConnect: (client) => {
                this.client = client;
                this.resync.open();
                this.spawnAt = Date.now();
                this.setState("booting");
                this.heartbeat.start();
            },
            onClose: (client) => {
                // 主动停止和退出清理也会关闭 IPC，不能重复终止或覆盖退出原因。
                if (
                    this.host === host &&
                    this.client === client &&
                    (this.state === "booting" || this.state === "ready")
                ) {
                    this.disconnect(host);
                }
            },
            onTransportError: () => this.terminator.begin(host, "spawn-error"),
            isActive: (client) => this.currentClient === client,
            getState: () => this.state,
            onUnready: () => this.restart.cancel(),
            onReady: () => {
                this.restart.markReady();
                if (this.state === "booting") {
                    this.setState("ready");
                    this.events.onReady?.();
                } else {
                    this.resync.open();
                    this.events.onReassembled?.();
                }
                if (this.events.canDispatch?.() !== false) this.resync.flush();
            },
            onEvent: (payload) => {
                if (
                    !this.resync.enqueue(payload) &&
                    this.state === "ready" &&
                    this.events.canDispatch?.() !== false
                ) {
                    this.events.onEvent?.(payload);
                }
            },
        });
    }

    private handleChildExit(host: HostProcess, code: number | null, signal: string | null): void {
        if (this.host !== host) {
            return;
        }
        this.host = null;
        this.terminator.detach(host);
        this.heartbeat.stop();
        this.closeClient();
        this.owners.release(this.options.accountDir, this);
        this.terminator.cleanup(host);

        if (this.state === "failed") {
            if (host.reason === "stop") {
                this.resolveStop("stopped");
            }
            return;
        }
        const failure = this.terminator.getExitError(host, code, this.restart.exhausted);
        if (host.reason === "stop") {
            this.resolveStop("stopped");
        } else if (host.reason === "restart") {
            this.scheduleRestart(0); // 手动重启从新的崩溃重试配额开始。
        } else if (host.reason === "spawn-error" || failure !== null) {
            this.setState("failed");
        } else {
            this.scheduleRestart();
        }
        this.events.onExit?.({ code, signal, reason: host.reason });
        if (failure !== null && this.currentState === "failed") {
            this.events.onError?.(failure);
        }
    }

    private scheduleRestart(attempt?: number): void {
        this.setState("restarting");
        this.restart.schedule(() => void this.spawnProcess("restarting"), attempt);
    }

    private resolveStop(state: "failed" | "stopped"): void {
        this.setState(state);
        this.stopCompletion?.resolve();
        this.stopCompletion = null;
    }

    private closeClient(): void {
        this.resync.discard();
        const client = this.client;
        this.client = null;
        client?.close();
    }

    private setState(next: DriverState): void {
        if (this.state === "ready") this.restart.cancel();
        this.state = next;
        this.resync.updateTimer();
    }
}

/** 同账号的新驱动只等待已进入停止/终止流程的旧宿主。 */
export class AccountOwnerRegistry implements AccountOwners {
    private readonly owners = new Map<string, AccountOwner>();

    waitForRelease(dir: string): Promise<void> | undefined {
        const previous = this.owners.get(dir);
        if (previous === undefined) {
            return undefined;
        }
        // terminating：心跳失联/手动重启已开始杀旧进程；failed：强制终止超时后
        // 仍持有所有权。两者都要先完成或确认无法完成再尝试 claim。
        return previous.currentState === "stopping" ||
            previous.currentState === "terminating" ||
            previous.currentState === "failed"
            ? previous.stop()
            : undefined;
    }

    claim(dir: string, owner: AccountOwner): void {
        if (this.owners.has(dir)) {
            throw new IpcError("账号数据目录仍由旧宿主使用，请先停止旧宿主", "INVALID_STATE");
        }
        this.owners.set(dir, owner);
    }

    release(dir: string | undefined, owner: AccountOwner): void {
        if (dir !== undefined && this.owners.get(dir) === owner) {
            this.owners.delete(dir);
        }
    }
}

export const sharedAccountOwners = new AccountOwnerRegistry();
