export type LockMode = "S" | "X";

interface Waiter {
  txn: number;
  mode: LockMode;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface Held {
  shared: Set<number>;
  exclusive: number | null;
}

// Row-level lock manager with strict two-phase locking: locks are held until
// the transaction commits or rolls back. Shared locks coexist; an exclusive
// lock is alone. Conflicting requests wait in FIFO order and fail with a clear
// error after a timeout rather than deadlocking silently — that is the
// deliberate trade-off called out in the design (timeout, not full deadlock
// detection).
export class LockManager {
  private locks = new Map<string, Held>();
  private waiters = new Map<string, Waiter[]>();

  constructor(private timeoutMs = 2000) {}

  acquire(resource: string, txn: number, mode: LockMode): Promise<void> {
    const held = this.locks.get(resource) ?? { shared: new Set<number>(), exclusive: null };
    this.locks.set(resource, held);

    if (this.canGrant(held, txn, mode)) {
      this.grant(held, txn, mode);
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const queue = this.waiters.get(resource) ?? [];
      const waiter: Waiter = {
        txn,
        mode,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeWaiter(resource, waiter);
          reject(new Error(`lock timeout on ${resource} (txn ${txn} waiting for ${mode})`));
        }, this.timeoutMs),
      };
      queue.push(waiter);
      this.waiters.set(resource, queue);
    });
  }

  // Drop every lock held by a transaction and wake up whoever can now proceed.
  release(txn: number): void {
    for (const [resource, held] of this.locks) {
      held.shared.delete(txn);
      if (held.exclusive === txn) held.exclusive = null;
      this.drainWaiters(resource, held);
    }
  }

  private canGrant(held: Held, txn: number, mode: LockMode): boolean {
    if (mode === "S") {
      return held.exclusive === null || held.exclusive === txn;
    }
    const onlySelfShared = [...held.shared].every((t) => t === txn);
    return (held.exclusive === null || held.exclusive === txn) && onlySelfShared;
  }

  private grant(held: Held, txn: number, mode: LockMode): void {
    if (mode === "X") held.exclusive = txn;
    else held.shared.add(txn);
  }

  private drainWaiters(resource: string, held: Held): void {
    const queue = this.waiters.get(resource);
    if (!queue) return;
    while (queue.length > 0 && this.canGrant(held, queue[0].txn, queue[0].mode)) {
      const w = queue.shift()!;
      clearTimeout(w.timer);
      this.grant(held, w.txn, w.mode);
      w.resolve();
    }
    if (queue.length === 0) this.waiters.delete(resource);
  }

  private removeWaiter(resource: string, waiter: Waiter): void {
    const queue = this.waiters.get(resource);
    if (!queue) return;
    const i = queue.indexOf(waiter);
    if (i >= 0) queue.splice(i, 1);
  }
}
