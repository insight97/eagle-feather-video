const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPluginLogic() {
    const context = {
        AbortController,
        EventTarget,
        FFmpegClient: class {},
        clearTimeout,
        console,
        eagle: {
            item: {},
            onPluginCreate() {},
            onPluginRun() {},
        },
        setTimeout,
    };
    vm.createContext(context);
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    vm.runInContext(`${source}\n;globalThis.__testExports = {
        applyTagRules,
        calculateSizeChange,
        cancelPendingVideoReadyWaits,
        findReplacedEagleItem,
        parseTagList,
        tagsEqual,
        waitForPreviewVideoReady,
        withTimeout,
    };`, context);
    return { context, ...context.__testExports };
}

test('tag lists trim blanks and remove duplicates', () => {
    const { parseTagList } = loadPluginLogic();
    assert.deepEqual(
        Array.from(parseTagList(' 待壓縮, 已壓縮\n待壓縮,  ')),
        ['待壓縮', '已壓縮'],
    );
});

test('tag rules remove first, then add unique tags in configured order', () => {
    const { applyTagRules } = loadPluginLogic();
    const result = applyTagRules(
        ['待壓縮', '收藏', '已壓縮'],
        { remove: ['待壓縮', '已壓縮'], add: ['已壓縮', 'H.265', 'H.265'] },
    );
    assert.deepEqual(Array.from(result), ['收藏', '已壓縮', 'H.265']);
});

test('tag equality includes order', () => {
    const { tagsEqual } = loadPluginLogic();
    assert.equal(tagsEqual(['a', 'b'], ['a', 'b']), true);
    assert.equal(tagsEqual(['a', 'b'], ['b', 'a']), false);
});

test('size change reports savings, growth, equality, and invalid input', () => {
    const { calculateSizeChange } = loadPluginLogic();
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

test('withTimeout returns completed work and bounds stalled work', async () => {
    const { withTimeout } = loadPluginLogic();
    assert.equal(await withTimeout(Promise.resolve('done'), 20, 'timeout'), 'done');
    await assert.rejects(
        withTimeout(new Promise(() => {}), 5, 'timeout'),
        (error) => error.code === 'EAGLE_TIMEOUT' && error.message === 'timeout',
    );
});

test('replacement reconciliation accepts only the expected Eagle file size', async () => {
    const { context, findReplacedEagleItem } = loadPluginLogic();
    const item = { id: 'video-1', size: 2048 };
    context.eagle.item.get = async ({ id }) => id === item.id ? [item] : [];
    assert.equal(await findReplacedEagleItem(item.id, 2048), item);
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
