(() => {
class ProcessingResultLifecycle {
    constructor({
        saveAdapter,
        tempFiles = {},
        stateStore = null,
        applyTagRules = globalThis.applyTagRules,
        tagsEqual = globalThis.tagsEqual,
        buildOutputItemName = globalThis.buildOutputItemName,
    } = {}) {
        if (!saveAdapter) throw new TypeError('saveAdapter is required');
        if (typeof applyTagRules !== 'function') throw new TypeError('applyTagRules is required');
        if (typeof tagsEqual !== 'function') throw new TypeError('tagsEqual is required');
        if (typeof buildOutputItemName !== 'function') throw new TypeError('buildOutputItemName is required');
        const Store = globalThis.ItemStateStore;
        if (!stateStore && typeof Store !== 'function') throw new TypeError('ItemStateStore is required');

        this.saveAdapter = saveAdapter;
        this.deleteTempFile = tempFiles.deleteFile || tempFiles.delete || (async () => {});
        this.state = stateStore || new Store();
        this.applyTagRules = applyTagRules;
        this.tagsEqual = tagsEqual;
        this.buildOutputItemName = buildOutputItemName;
        this.operations = new Map();
    }

    publish(result) {
        const itemId = result.item.id;
        const previousPending = this.state.getPending(itemId);
        const previousSaved = this.state.getSaved(itemId);
        this.state.setPending(itemId, result);
        this._retireResult(itemId, previousPending, result.path);
        this._retireResult(itemId, previousSaved, result.path);
        return result;
    }

    getPending(itemId) { return this.state.getPending(itemId); }
    getSaved(itemId) { return this.state.getSaved(itemId); }
    getResult(itemId) { return this.state.getResult(itemId); }
    getFailedTagUpdate(itemId) { return this.state.getFailedTagUpdate(itemId); }
    hasPending(itemId) { return this.state.hasPending(itemId); }
    pendingCount() { return this.state.pendingCount(); }
    pendingEntries() { return this.state.pendingEntries(); }
    resultEntries() { return this.state.resultEntries(); }
    hasResults() { return this.state.hasResults(); }
    hasActiveOperation(itemId) { return this.operations.has(itemId); }
    hasActiveOperations() { return this.operations.size > 0; }
    getActiveOperation(itemId) { return this.operations.get(itemId)?.promise || null; }

    discard(itemId) {
        const pending = this.state.discardPending(itemId);
        return pending ? this._delete(pending.path).then(() => pending) : Promise.resolve(null);
    }

    remove(itemId) {
        const state = this.state.remove(itemId);
        if (!state) return Promise.resolve(null);
        return Promise.all([state.pending, state.saved]
            .filter(Boolean)
            .map((result) => this._delete(result.path)))
            .then(() => state);
    }

    clearResults() {
        const results = this.state.clearResults();
        return Promise.all(results.map((result) => this._delete(result.path)));
    }

    save(itemId, mode, { beforeReplace, onTimeout } = {}) {
        const existing = this.getActiveOperation(itemId);
        if (existing) return existing;

        const pending = this.state.getPending(itemId);
        if (!pending) return Promise.resolve(null);
        if (mode !== 'new' && mode !== 'replace') throw new Error(`未知的存檔方式：${mode}`);

        const operation = Promise.resolve().then(async () => {
            const {
                item, path: outputPath, srcMeta, outMeta, tagRules, resultLabel, processingMode, rotation,
            } = pending;
            const updatedTags = this.applyTagRules(item.tags, tagRules);
            let tagUpdateError = null;
            let reconciled = false;

            if (mode === 'replace') {
                await beforeReplace?.();
                const replacement = await this.saveAdapter.replaceFile(
                    item,
                    outputPath,
                    outMeta.sizeBytes,
                    { onTimeout },
                );
                reconciled = replacement.reconciled;
                const tagTarget = replacement.item;
                const originalTags = tagTarget.tags || [];
                if (!this.tagsEqual(originalTags, updatedTags)) {
                    if (replacement.reconciled) {
                        tagUpdateError = new Error('Eagle 剛完成覆蓋，請稍後重試標籤');
                        this.state.setFailedTagUpdate(itemId, { item: tagTarget, tags: updatedTags });
                    } else {
                        tagTarget.tags = updatedTags;
                        try {
                            await this.saveAdapter.saveTags(tagTarget);
                        } catch (error) {
                            tagTarget.tags = originalTags;
                            tagUpdateError = error;
                            this.state.setFailedTagUpdate(itemId, { item: tagTarget, tags: updatedTags });
                        }
                    }
                }
            } else {
                await this.saveAdapter.addFromPath(outputPath, {
                    name: this.buildOutputItemName(item.name, processingMode),
                    tags: updatedTags,
                    folders: item.folders || [],
                    annotation: item.annotation || '',
                });
            }

            const savedResult = { path: outputPath, srcMeta, outMeta, resultLabel, processingMode, rotation };
            if (!this.state.resolvePending(itemId, pending, savedResult)) {
                const currentResult = this.state.getResult(itemId);
                if (currentResult?.path !== outputPath) await this._delete(outputPath);
                throw new Error('待存檔結果已變更');
            }
            if (!tagUpdateError) this.state.clearFailedTagUpdate(itemId);
            return {
                status: tagUpdateError ? 'saved-tag-failed' : 'saved',
                item,
                result: savedResult,
                error: tagUpdateError,
                reconciled,
            };
        });

        this.operations.set(itemId, { pending, promise: operation });
        operation.then(() => {
            if (this.operations.get(itemId)?.promise === operation) this.operations.delete(itemId);
        }, () => {
            if (this.operations.get(itemId)?.promise === operation) this.operations.delete(itemId);
        });
        return operation;
    }

    retryTagUpdate(itemId) {
        const existing = this.getActiveOperation(itemId);
        if (existing) return existing;
        const failedUpdate = this.state.getFailedTagUpdate(itemId);
        if (!failedUpdate) return Promise.resolve(null);

        const { item, tags } = failedUpdate;
        const originalTags = item.tags || [];
        const operation = Promise.resolve().then(async () => {
            item.tags = tags;
            try {
                await this.saveAdapter.saveTags(item);
                this.state.clearFailedTagUpdate(itemId);
                return { status: 'tag-saved', item };
            } catch (error) {
                item.tags = originalTags;
                throw error;
            }
        });

        this.operations.set(itemId, { pending: null, promise: operation });
        operation.then(() => {
            if (this.operations.get(itemId)?.promise === operation) this.operations.delete(itemId);
        }, () => {
            if (this.operations.get(itemId)?.promise === operation) this.operations.delete(itemId);
        });
        return operation;
    }

    waitForOperations() {
        return Promise.all(Array.from(this.operations.values(), ({ promise }) => promise.catch(() => {})));
    }

    _retireResult(itemId, result, retainedPath = null) {
        if (!result || result.path === retainedPath) return;
        const active = this.operations.get(itemId);
        if (active?.pending === result) return;
        void this._delete(result.path);
    }

    async _delete(filePath) {
        if (!filePath) return;
        await Promise.resolve(this.deleteTempFile(filePath)).catch(() => {});
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { ProcessingResultLifecycle };
if (typeof globalThis !== 'undefined') globalThis.ProcessingResultLifecycle = ProcessingResultLifecycle;
})();
