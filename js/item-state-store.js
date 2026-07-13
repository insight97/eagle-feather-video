(() => {
'use strict';

class ItemStateStore {
    constructor() {
        this.states = new Map();
    }

    _state(itemId) {
        if (!this.states.has(itemId)) this.states.set(itemId, {});
        return this.states.get(itemId);
    }

    getPending(itemId) {
        return this.states.get(itemId)?.pending || null;
    }

    setPending(itemId, result) {
        const state = this._state(itemId);
        state.pending = result;
        delete state.saved;
        delete state.failedTagUpdate;
    }

    discardPending(itemId) {
        const state = this.states.get(itemId);
        if (!state?.pending) return null;
        const pending = state.pending;
        delete state.pending;
        this._deleteIfEmpty(itemId);
        return pending;
    }

    resolvePending(itemId, expectedPending, savedResult) {
        const state = this.states.get(itemId);
        if (state?.pending !== expectedPending) return false;
        delete state.pending;
        state.saved = savedResult;
        return true;
    }

    getSaved(itemId) {
        return this.states.get(itemId)?.saved || null;
    }

    discardSaved(itemId) {
        const state = this.states.get(itemId);
        if (!state?.saved) return null;
        const saved = state.saved;
        delete state.saved;
        this._deleteIfEmpty(itemId);
        return saved;
    }

    getResult(itemId) {
        const state = this.states.get(itemId);
        return state?.pending || state?.saved || null;
    }

    setFailedTagUpdate(itemId, update) {
        this._state(itemId).failedTagUpdate = update;
    }

    getFailedTagUpdate(itemId) {
        return this.states.get(itemId)?.failedTagUpdate || null;
    }

    clearFailedTagUpdate(itemId) {
        const state = this.states.get(itemId);
        if (!state) return;
        delete state.failedTagUpdate;
        this._deleteIfEmpty(itemId);
    }

    hasPending(itemId) {
        return !!this.states.get(itemId)?.pending;
    }

    pendingCount() {
        let count = 0;
        for (const state of this.states.values()) if (state.pending) count++;
        return count;
    }

    pendingEntries() {
        return Array.from(this.states, ([itemId, state]) => [itemId, state.pending])
            .filter(([, pending]) => !!pending);
    }

    resultEntries() {
        return Array.from(this.states, ([itemId, state]) => [itemId, state.pending || state.saved])
            .filter(([, result]) => !!result);
    }

    remove(itemId) {
        const state = this.states.get(itemId) || null;
        this.states.delete(itemId);
        return state;
    }

    clearResults() {
        const results = [];
        for (const [itemId, state] of this.states) {
            if (state.pending) results.push(state.pending);
            if (state.saved) results.push(state.saved);
            delete state.pending;
            delete state.saved;
            this._deleteIfEmpty(itemId);
        }
        return results;
    }

    hasResults() {
        for (const state of this.states.values()) {
            if (state.pending || state.saved) return true;
        }
        return false;
    }

    _deleteIfEmpty(itemId) {
        const state = this.states.get(itemId);
        if (state && Object.keys(state).length === 0) this.states.delete(itemId);
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { ItemStateStore };
if (typeof globalThis !== 'undefined') globalThis.ItemStateStore = ItemStateStore;
})();
