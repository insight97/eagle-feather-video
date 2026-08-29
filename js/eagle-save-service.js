(() => {
class EagleSaveService {
    constructor(eagleApi, {
        timeoutMs = 30000,
        reconcileAttempts = 6,
        reconcileDelayMs = 500,
        tagRetryAttempts = 6,
        tagRetryDelayMs = 1000,
        statFile = (filePath) => require('fs').promises.stat(filePath),
    } = {}) {
        this.eagle = eagleApi;
        this.timeoutMs = timeoutMs;
        this.reconcileAttempts = reconcileAttempts;
        this.reconcileDelayMs = reconcileDelayMs;
        this.tagRetryAttempts = tagRetryAttempts;
        this.tagRetryDelayMs = tagRetryDelayMs;
        this.statFile = statFile;
    }

    withTimeout(promise, message) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const error = new Error(message);
                error.code = 'EAGLE_TIMEOUT';
                reject(error);
            }, this.timeoutMs);
        });
        return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
    }

    async verifyReplacedFile(filePath, expectedSize) {
        for (let attempt = 0; attempt < this.reconcileAttempts; attempt++) {
            try {
                const stats = await this.statFile(filePath);
                if (Number(stats.size) === Number(expectedSize)) return true;
            } catch (_) {
                // The old path can disappear briefly while Eagle swaps files.
            }
            await new Promise((resolve) => setTimeout(resolve, this.reconcileDelayMs));
        }
        return false;
    }

    async replaceFile(item, outputPath, expectedSize, { onTimeout } = {}) {
        try {
            const replaced = await this.withTimeout(item.replaceFile(outputPath), 'Eagle 覆蓋逾時');
            if (replaced === false) throw new Error('Eagle 未完成檔案覆蓋');
            return { item, reconciled: false };
        } catch (error) {
            if (error.code !== 'EAGLE_TIMEOUT') throw error;
            onTimeout?.();
            const verified = await this.verifyReplacedFile(item.filePath, expectedSize);
            if (!verified) throw new Error('Eagle 覆蓋逾時，且無法確認檔案是否已更新');
            return { item, reconciled: true };
        }
    }

    async addFromPath(outputPath, options) {
        const itemId = await this.withTimeout(
            this.eagle.item.addFromPath(outputPath, options),
            'Eagle 新增項目逾時',
        );
        if (!itemId) throw new Error('Eagle 未建立新項目');
        return itemId;
    }

    async saveTags(item, { retry = false } = {}) {
        const attempts = retry ? Math.max(1, Number(this.tagRetryAttempts) || 1) : 1;
        let lastError;
        for (let attempt = 0; attempt < attempts; attempt++) {
            try {
                const saved = await this.withTimeout(item.save(), 'Eagle 標籤更新逾時');
                if (saved === false) throw new Error('Eagle 未完成標籤更新');
                return;
            } catch (error) {
                lastError = error;
                if (attempt + 1 < attempts) {
                    await new Promise((resolve) => setTimeout(resolve, this.tagRetryDelayMs));
                }
            }
        }
        throw lastError;
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { EagleSaveService };
if (typeof globalThis !== 'undefined') globalThis.EagleSaveService = EagleSaveService;
})();
