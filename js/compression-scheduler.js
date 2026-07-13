(() => {
class CompressionScheduler {
    constructor({ runJob, onJobQueued, onJobCancelled, onStateChange, onSessionStart, onSessionFinish } = {}) {
        if (typeof runJob !== 'function') throw new TypeError('runJob is required');
        this.runJob = runJob;
        this.onJobQueued = onJobQueued;
        this.onJobCancelled = onJobCancelled;
        this.onStateChange = onStateChange;
        this.onSessionStart = onSessionStart;
        this.onSessionFinish = onSessionFinish;
        this.queue = [];
        this.running = new Map();
        this.concurrency = 1;
        this.session = null;
        this.cancelling = false;
    }

    get active() { return !!this.session; }
    get pendingCount() { return this.queue.length; }

    isQueued(itemId) { return this.queue.some(({ item }) => item.id === itemId); }
    isRunning(itemId) { return this.running.has(itemId); }
    isRunningAndActive(itemId) {
        const task = this.running.get(itemId);
        return !!task && !task.controller.signal.aborted;
    }

    enqueue(jobs, { concurrency = this.concurrency } = {}) {
        if (!jobs.length) return this.session?.promise || null;
        this.concurrency = Math.max(1, Number(concurrency) || 1);
        if (!this.session) this._startSession();
        for (const job of jobs) {
            this.queue.push(job);
            this.onJobQueued?.(job);
        }
        this._changed();
        this._pump();
        return this.session.promise;
    }

    removeQueued(itemIds) {
        return this._cancelQueued(itemIds, false);
    }

    cancel(itemIds) {
        if (!this.session || this.cancelling) return 0;
        const ids = itemIds instanceof Set ? itemIds : new Set(itemIds);
        let count = this._cancelQueued(ids, true);
        for (const [itemId, task] of this.running) {
            if (!ids.has(itemId) || task.controller.signal.aborted) continue;
            task.controller.abort();
            count++;
        }
        this._changed();
        this._pump();
        return count;
    }

    cancelAll() {
        if (!this.session) return 0;
        this.cancelling = true;
        let count = this._cancelQueued(null, true);
        this.session.controller.abort();
        for (const task of this.running.values()) {
            if (task.controller.signal.aborted) continue;
            task.controller.abort();
            count++;
        }
        this._changed();
        this._finishIfIdle();
        return count;
    }

    _startSession() {
        let resolve;
        const controller = new AbortController();
        const promise = new Promise((done) => { resolve = done; });
        this.session = { controller, promise, resolve };
        this.onSessionStart?.();
    }

    _cancelQueued(itemIds, notify) {
        let count = 0;
        this.queue = this.queue.filter((job) => {
            if (itemIds && !itemIds.has(job.item.id)) return true;
            if (notify) this.onJobCancelled?.(job);
            count++;
            return false;
        });
        if (count) this._changed();
        this._finishIfIdle();
        return count;
    }

    _pump() {
        if (!this.session || this.session.controller.signal.aborted) {
            this._finishIfIdle();
            return;
        }
        while (this.queue.length && this.running.size < this.concurrency) {
            const nextIndex = this.queue.findIndex((job) => this._canRun(job));
            if (nextIndex === -1) break;
            const [job] = this.queue.splice(nextIndex, 1);
            const controller = new AbortController();
            let promise;
            promise = Promise.resolve().then(() => this.runJob(job, controller.signal)).finally(() => {
                if (this.running.get(job.item.id)?.promise === promise) this.running.delete(job.item.id);
                this._changed();
                this._pump();
            });
            this.running.set(job.item.id, { promise, controller, job });
        }
        this._changed();
        this._finishIfIdle();
    }

    _canRun(job) {
        if (!job.concurrencyGroup) return true;
        const limit = Math.max(1, Number(job.concurrencyLimit) || 1);
        let activeInGroup = 0;
        for (const task of this.running.values()) {
            if (task.job.concurrencyGroup === job.concurrencyGroup) activeInGroup++;
        }
        return activeInGroup < limit;
    }

    _finishIfIdle() {
        if (!this.session || this.queue.length || this.running.size) return;
        const session = this.session;
        const cancelled = session.controller.signal.aborted;
        this.session = null;
        this.cancelling = false;
        this.onSessionFinish?.({ cancelled });
        session.resolve();
        this._changed();
    }

    _changed() { this.onStateChange?.(); }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { CompressionScheduler };
if (typeof globalThis !== 'undefined') globalThis.CompressionScheduler = CompressionScheduler;
})();
