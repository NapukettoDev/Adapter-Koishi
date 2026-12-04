import { type BigIntStats, constants, createWriteStream } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { IpcError, isLocalPath } from "../../../shared.js";

const WINDOWS = process.platform === "win32";
const SERVICE_UID = WINDOWS ? undefined : process.getuid?.();

/** 属主信息只取硬链接策略所需字段，便于对真实 stat 与边界值复用同一判定。 */
export interface LinkOwnership {
    nlink: bigint;
    uid: bigint;
}

/**
 * 授权单位是受信任根内的目录项：Linux `protected_hardlinks` 与 Windows `CreateHardLink`
 * 的目标访问检查已阻止低权限方引用无权读取的 inode；缺少该保护的 POSIX 系统上，
 * 拒绝「文件属主为服务账号而所在目录属于其他用户」的多硬链接文件，防止外带服务凭据。
 */
export function hardLinkOwnerMismatch(
    file: LinkOwnership,
    directory: LinkOwnership,
    serviceUid: number | undefined,
): boolean {
    if (file.nlink <= 1n || serviceUid === undefined) {
        return false;
    }
    const service = BigInt(serviceUid);
    return file.uid === service && directory.uid !== service;
}

function contains(root: string, target: string): boolean {
    const prefix = root.endsWith(sep) ? root : root + sep;
    const matched = WINDOWS
        ? target.toLowerCase().startsWith(prefix.toLowerCase())
        : target.startsWith(prefix);
    return matched && target.length > prefix.length;
}

async function isUnderAllowedRoot(target: string, roots: string[]): Promise<boolean> {
    for (const rootSpec of roots) {
        const entry = rootSpec.trim();
        if (entry === "" || !isLocalPath(entry)) {
            continue;
        }
        const root = await realpath(resolve(entry)).catch(() => null);
        if (root !== null && isLocalPath(root) && contains(root, target)) {
            return true;
        }
    }
    return false;
}

function invalidLocalMedia(): IpcError {
    return new IpcError(
        "本地媒体文件不在允许的目录内，或无法在大小限制内安全复制",
        "INVALID_PARAM",
    );
}

function unconfiguredMediaRoots(): IpcError {
    return new IpcError(
        "未配置允许的本地媒体目录（localMediaRoots），请在适配器配置中填写白名单目录或将 localFilePolicy 设为 legacy",
        "INVALID_PARAM",
    );
}

function checkLinkPolicy(file: BigIntStats, directory: BigIntStats | undefined): void {
    if (!file.isFile()) {
        throw invalidLocalMedia();
    }
    if (directory !== undefined && hardLinkOwnerMismatch(file, directory, SERVICE_UID)) {
        throw new IpcError(
            `本地媒体文件有 ${file.nlink} 个硬链接，且属主为服务账号而所在目录属于其他用户，出于安全策略拒绝`,
            "INVALID_PARAM",
        );
    }
}

function sameFile(expected: BigIntStats, actual: BigIntStats): boolean {
    return (
        actual.isFile() &&
        actual.dev === expected.dev &&
        actual.ino === expected.ino &&
        actual.ino !== 0n &&
        actual.size === expected.size &&
        actual.mtimeNs === expected.mtimeNs
    );
}

export async function stageAllowedMedia(
    path: string,
    roots: string[],
    maxBytes: number,
    createDestination: (target: string) => Promise<string>,
): Promise<string> {
    if (roots.every((root) => root.trim() === "")) {
        throw unconfiguredMediaRoots();
    }
    try {
        if (!isLocalPath(path)) {
            throw invalidLocalMedia();
        }
        const target = await realpath(path);
        if (!isLocalPath(target) || !(await isUnderAllowedRoot(target, roots))) {
            throw invalidLocalMedia();
        }
        const expected = await lstat(target, { bigint: true });
        const directory = WINDOWS ? undefined : await lstat(dirname(target), { bigint: true });
        checkLinkPolicy(expected, directory);
        if (expected.ino === 0n || expected.size > maxBytes) {
            throw invalidLocalMedia();
        }
        // 避免最终路径分量被替换成链接，或在打开期间被替换成 FIFO 导致阻塞。
        const flags =
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        const handle = await open(target, flags);
        try {
            // Linux 直接核对打开的对象所处路径。Windows 的路径复核依赖部署保护目录树。
            const openedPath =
                process.platform === "linux"
                    ? await readlink(`/proc/self/fd/${handle.fd}`)
                    : await realpath(target);
            const opened = await handle.stat({ bigint: true });
            if (openedPath !== target || !sameFile(expected, opened)) {
                throw invalidLocalMedia();
            }
            checkLinkPolicy(opened, directory);

            const destination = await createDestination(target);
            // 从同一个句柄复制，使调用方路径后续被替换时，原生层仍读取本次副本。
            const source = handle.createReadStream({
                autoClose: false,
                start: 0,
                end: maxBytes - 1,
            });
            await pipeline(source, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
            if (
                BigInt(source.bytesRead) !== expected.size ||
                !sameFile(expected, await handle.stat({ bigint: true }))
            ) {
                throw invalidLocalMedia();
            }
            return destination;
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (error instanceof IpcError) {
            throw error;
        }
        // 路径越界、文件变更和 I/O 失败使用同一错误，避免暴露调用方无权读取的文件信息。
        throw invalidLocalMedia();
    }
}
