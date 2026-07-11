const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EagleSaveService } = require('../js/eagle-save-service');
const { ItemStateStore } = require('../js/item-state-store');
const {
    applyTagRules,
    calculateSizeChange,
    formatBytes,
    parseTagList,
    tagsEqual,
} = require('../js/compression-utils');

function loadPluginLogic() {
    const context = {
        AbortController,
        EventTarget,
        EagleSaveService: class {},
        FFmpegClient: class {},
        ItemStateStore: class {},
        clearTimeout,
        console,
        eagle: {
            item: {},
            onPluginCreate() {},
            onPluginRun() {},
        },
        setTimeout,
        applyTagRules,
        calculateSizeChange,
        formatBytes,
        parseTagList,
        tagsEqual,
    };
    vm.createContext(context);
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    vm.runInContext(`${source}\n;globalThis.__testExports = {
        cancelPendingVideoReadyWaits,
        waitForPreviewVideoReady,
    };`, context);
    return { context, ...context.__testExports };
}

test('tag lists trim blanks and remove duplicates', () => {
    assert.deepEqual(
        Array.from(parseTagList(' 待壓縮, 已壓縮\n待壓縮,  ')),
        ['待壓縮', '已壓縮'],
    );
});

test('tag rules remove first, then add unique tags in configured order', () => {
    const result = applyTagRules(
        ['待壓縮', '收藏', '已壓縮'],
        { remove: ['待壓縮', '已壓縮'], add: ['已壓縮', 'H.265', 'H.265'] },
    );
    assert.deepEqual(Array.from(result), ['收藏', '已壓縮', 'H.265']);
});

test('tag equality includes order', () => {
    assert.equal(tagsEqual(['a', 'b'], ['a', 'b']), true);
    assert.equal(tagsEqual(['a', 'b'], ['b', 'a']), false);
});

test('size change reports savings, growth, equality, and invalid input', () => {
    const smaller = calculateSizeChange(1000, 750);
    assert.equal(smaller.isLarger, false);
    assert.equal(smaller.difference, 250);
    assert.equal(smaller.percent, 25);

    const larger = calculateSizeChange(1000, 1250);
    assert.equal(larger.isLarger, true);
    assert.equal(larger.difference, 250);
    assert.equal(larger.percent, 25);

    assert.equal(calculateSizeChange(1000, 1000).difference, 0);
    assert.equal(calculateSizeChange(0, 1000), null);
});

test('byte formatting uses stable binary units', () => {
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(1024 ** 2), '1.0 MB');
    assert.equal(formatBytes(Number.NaN), '');
});

test('withTimeout returns completed work and bounds stalled work', async () => {
    const service = new EagleSaveService({ item: {} }, { timeoutMs: 5 });
    assert.equal(await service.withTimeout(Promise.resolve('done'), 'timeout'), 'done');
    await assert.rejects(
        service.withTimeout(new Promise(() => {}), 'timeout'),
        (error) => error.code === 'EAGLE_TIMEOUT' && error.message === 'timeout',
    );
});

test('replacement reconciliation accepts only the expected Eagle file size', async () => {
    const item = { id: 'video-1', size: 2048 };
    const eagle = { item: { get: async ({ id }) => id === item.id ? [item] : [] } };
    const service = new EagleSaveService(eagle, { reconcileAttempts: 1, reconcileDelayMs: 0 });
    assert.equal(await service.findReplacedItem(item.id, 2048), item);
    assert.equal(await service.findReplacedItem(item.id, 4096), null);
});

test('replaceFile accepts legacy undefined success and rejects explicit false', async () => {
    const service = new EagleSaveService({ item: {} }, { timeoutMs: 20 });
    const successItem = { id: 'ok', replaceFile: async () => undefined };
    const result = await service.replaceFile(successItem, '/tmp/output.mp4', 100);
    assert.equal(result.item, successItem);
    assert.equal(result.reconciled, false);

    const failedItem = { id: 'failed', replaceFile: async () => false };
    await assert.rejects(
        service.replaceFile(failedItem, '/tmp/output.mp4', 100),
        /Eagle 未完成檔案覆蓋/,
    );
});

test('replaceFile reconciles a timed-out call against fresh Eagle metadata', async () => {
    const freshItem = { id: 'video-1', size: 4096 };
    const eagle = { item: { get: async () => [freshItem] } };
    const service = new EagleSaveService(eagle, {
        timeoutMs: 5,
        reconcileAttempts: 1,
        reconcileDelayMs: 0,
    });
    const stalledItem = { id: freshItem.id, replaceFile: () => new Promise(() => {}) };
    let timeoutReported = false;
    const result = await service.replaceFile(stalledItem, '/tmp/output.mp4', 4096, {
        onTimeout: () => { timeoutReported = true; },
    });
    assert.equal(result.item, freshItem);
    assert.equal(result.reconciled, true);
    assert.equal(timeoutReported, true);
});

test('addFromPath and saveTags reject explicit Eagle failures', async () => {
    const eagle = { item: { addFromPath: async () => false } };
    const service = new EagleSaveService(eagle, { timeoutMs: 20 });
    await assert.rejects(service.addFromPath('/tmp/output.mp4', {}), /Eagle 未建立新項目/);
    await assert.rejects(service.saveTags({ save: async () => false }), /Eagle 未完成標籤更新/);
});

test('item state transitions pending results to saved results atomically', () => {
    const store = new ItemStateStore();
    const pending = { path: '/tmp/pending.mp4' };
    const newerPending = { path: '/tmp/newer.mp4' };
    const saved = { path: '/tmp/saved.mp4' };

    store.setPending('video-1', pending);
    assert.equal(store.getResult('video-1'), pending);
    store.setPending('video-1', newerPending);
    assert.equal(store.resolvePending('video-1', pending, saved), false);
    assert.equal(store.getPending('video-1'), newerPending);
    assert.equal(store.resolvePending('video-1', newerPending, saved), true);
    assert.equal(store.getPending('video-1'), null);
    assert.equal(store.getSaved('video-1'), saved);
});

test('item state cleanup returns owned temp results and retains tag retry state', () => {
    const store = new ItemStateStore();
    const pending = { path: '/tmp/pending.mp4' };
    const saved = { path: '/tmp/saved.mp4' };
    const retry = { tags: ['compressed'] };
    store.setPending('video-1', pending);
    store.setPending('video-2', { path: '/tmp/other.mp4' });
    store.resolvePending('video-2', store.getPending('video-2'), saved);
    store.setFailedTagUpdate('video-2', retry);

    assert.equal(store.pendingCount(), 1);
    assert.deepEqual(new Set(store.clearResults()), new Set([pending, saved]));
    assert.equal(store.hasResults(), false);
    assert.equal(store.getFailedTagUpdate('video-2'), retry);
});

test('media-ready waits resolve immediately when ready', async () => {
    const { waitForPreviewVideoReady } = loadPluginLogic();
    const video = {
        HAVE_FUTURE_DATA: 3,
        readyState: 3,
        seeking: false,
    };
    await waitForPreviewVideoReady(video);
});

test('media-ready waits can be cancelled and cleanly reject', async () => {
    const { cancelPendingVideoReadyWaits, waitForPreviewVideoReady } = loadPluginLogic();
    class FakeVideo extends EventTarget {
        HAVE_FUTURE_DATA = 3;
        readyState = 0;
        seeking = false;
    }
    const pending = waitForPreviewVideoReady(new FakeVideo());
    cancelPendingVideoReadyWaits();
    await assert.rejects(pending, (error) => error.code === 'MEDIA_CANCELLED');
});
