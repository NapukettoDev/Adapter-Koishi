/** 仅当前占位能确认或释放，换轮后同键的新占位不受迟到结果影响。 */
export interface Reservation {
    commit(): void;
    release(): void;
}

/** 同键派发互斥。取消只清理在途记录，已送达记录跨软重登保留。 */
export class DeliveryWindow {
    private readonly pending = new Map<string, Reservation>();
    private readonly recent = new Map<string, number>();

    constructor(
        private readonly capacity: number,
        private readonly windowMs = Infinity,
    ) {}

    get pendingCount(): number {
        return this.pending.size;
    }

    clearPending(): void {
        this.pending.clear();
    }

    has(key: string): boolean {
        const until = this.recent.get(key);
        return this.pending.has(key) || (until !== undefined && until >= Date.now());
    }

    reserve(key: string, expiresAt?: number): Reservation {
        const slot: Reservation = {
            commit: () => {
                if (this.pending.get(key) !== slot) return;
                this.pending.delete(key);
                this.remember(key, expiresAt ?? Date.now() + this.windowMs);
            },
            release: () => {
                if (this.pending.get(key) === slot) this.pending.delete(key);
            },
        };
        this.pending.set(key, slot);
        return slot;
    }

    private remember(key: string, until: number): void {
        this.recent.delete(key);
        this.recent.set(key, until);
        if (this.recent.size > this.capacity) {
            const oldest = this.recent.keys().next().value;
            if (oldest !== undefined) this.recent.delete(oldest);
        }
    }
}
