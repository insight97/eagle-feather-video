class EagleSaveService {
    constructor(eagleApi, { timeoutMs = 30000, reconcileAttempts = 6, reconcileDelayMs = 500 } = {}) {
        this.eagle = eagleApi;
        this.timeoutMs = timeoutMs;
        this.reconcileAttempts = reconcileAttempts;
        this.reconcileDelayMs = reconcileDelayMs;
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

    async findReplacedItem(itemId, expectedSize) {
        for (let attempt = 0; attempt < this.reconcileAttempts; attempt++) {
            try {
                const result = await this.eagle.item.get({ id: itemId });
                const item = Array.isArray(result) ? result[0] : result;
                if (item && Number(item.size) === Number(expectedSize)) return item;
            } catch (_) {
                // Eagle can reject reads briefly while committing metadata.
            }
            await new Promise((resolve) => setTimeout(resolve, this.reconcileDelayMs));
        }
        return null;
    }

    async replaceFile(item, outputPath, expectedSize, { onTimeout } = {}) {
        try {
            const replaced = await this.withTimeout(item.replaceFile(outputPath), 'Eagle 覆蓋逾時');
            if (replaced === false) throw new Error('Eagle 未完成檔案覆蓋');
            return { item, reconciled: false };
        } catch (error) {
            if (error.code !== 'EAGLE_TIMEOUT') throw error;
            onTimeout?.();
            const freshItem = await this.findReplacedItem(item.id, expectedSize);
            if (!freshItem) throw new Error('Eagle 覆蓋逾時，且無法確認檔案是否已更新');
            return { item: freshItem, reconciled: true };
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

    async saveTags(item) {
        const saved = await this.withTimeout(item.save(), 'Eagle 標籤更新逾時');
        if (saved === false) throw new Error('Eagle 未完成標籤更新');
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { EagleSaveService };
if (typeof globalThis !== 'undefined') globalThis.EagleSaveService = EagleSaveService;
