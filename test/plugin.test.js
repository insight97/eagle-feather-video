const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { cleanupOrphanedTempFiles, deleteFileWithRetry } = require('../js/temp-file-utils');
require('../js/process-utils');
const { EagleSaveService } = require('../js/eagle-save-service');
const { ItemStateStore } = require('../js/item-state-store');
const { CompressionScheduler } = require('../js/compression-scheduler');
const { PreviewController } = require('../js/preview-controller');
const { VideoProcessing, video2xResizeSettings } = require('../js/video-processing');
const { ProcessingResultLifecycle } = require('../js/processing-result-lifecycle');
const {
    FFmpegClient,
    buildMetadataRotationArgs,
    buildVideoFilter,
    customLongEdgeScaleFilter,
    durationFromPacketCountData,
    h264CodecString,
    parseMediaDuration,
    metadataRotationFor,
    normalizeDisplayRotation,
    parseDisplayRotation,
    resolveSampleStart,
    rotationVideoFilter,
    shouldApplyResolutionLimit,
} = require('../js/ffmpeg-client');
const {
    buildVideo2XArgs,
    defaultVideo2XPath,
    detectInstalledRealEsrganModels,
    estimateVideo2XOutputBytes,
    hasCompletedVideo2XOutput,
    isCudaDecodeFailure,
    parseVideo2XProgress,
    parseVideo2XProgressDetails,
    parseVideo2XDevices,
    parseVideo2XVersion,
    terminateVideo2XProcessTree,
    validateVideo2XOutput,
} = require('../js/video2x-client');
const {
    NCNN_INSTALL_ASSETS,
    RealEsrganNcnnClient,
    buildRealEsrganNcnnArgs,
    defaultRealEsrganNcnnPath,
    detectInstalledNcnnModels,
    parseRealEsrganNcnnProgress,
    sha256File,
} = require('../js/realesrgan-ncnn-client');
const {
    applyTagRules,
    buildOutputItemName,
    calculateSizeChange,
    formatBytes,
    parseTagList,
    tagsEqual,
} = require('../js/compression-utils');

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

test('compression scheduler respects concurrency and drains queued jobs', async () => {
    const gates = new Map();
    const started = [];
    const scheduler = new CompressionScheduler({
        runJob: ({ item }) => {
            started.push(item.id);
            const gate = deferred();
            gates.set(item.id, gate);
            return gate.promise;
        },
    });
    const done = scheduler.enqueue(['a', 'b', 'c'].map((id) => ({ item: { id } })), { concurrency: 2 });
    await Promise.resolve();
    assert.deepEqual(started, ['a', 'b']);
    assert.equal(scheduler.pendingCount, 1);
    gates.get('a').resolve();
    await new Promise(setImmediate);
    assert.deepEqual(started, ['a', 'b', 'c']);
    gates.get('b').resolve();
    gates.get('c').resolve();
    await done;
    assert.equal(scheduler.active, false);
});

test('compression scheduler cancels selected queued and running jobs', async () => {
    const cancelledQueued = [];
    const signals = new Map();
    const scheduler = new CompressionScheduler({
        runJob: ({ item }, signal) => new Promise((resolve) => {
            signals.set(item.id, signal);
            signal.addEventListener('abort', resolve, { once: true });
        }),
        onJobCancelled: ({ item }) => cancelledQueued.push(item.id),
    });
    const done = scheduler.enqueue(['a', 'b', 'c'].map((id) => ({ item: { id } })), { concurrency: 1 });
    await Promise.resolve();
    assert.equal(scheduler.cancel(new Set(['a', 'b'])), 2);
    assert.equal(signals.get('a').aborted, true);
    assert.deepEqual(cancelledQueued, ['b']);
    await Promise.resolve();
    await Promise.resolve();
    scheduler.cancelAll();
    await done;
    assert.equal(scheduler.active, false);
});

test('compression scheduler keeps exclusive jobs serialized when global concurrency changes', async () => {
    const gates = new Map();
    const started = [];
    const scheduler = new CompressionScheduler({
        runJob: ({ item }) => {
            started.push(item.id);
            const gate = deferred();
            gates.set(item.id, gate);
            return gate.promise;
        },
    });
    const aiJobs = ['ai-1', 'ai-2'].map((id) => ({ item: { id }, exclusive: true }));
    const done = scheduler.enqueue(aiJobs, { concurrency: 1 });
    await Promise.resolve();
    scheduler.enqueue([{ item: { id: 'ffmpeg' } }], { concurrency: 4 });
    await Promise.resolve();
    assert.deepEqual(started, ['ai-1', 'ffmpeg']);
    gates.get('ffmpeg').resolve();
    await new Promise(setImmediate);
    assert.deepEqual(started, ['ai-1', 'ffmpeg']);
    gates.get('ai-1').resolve();
    await new Promise(setImmediate);
    assert.deepEqual(started, ['ai-1', 'ffmpeg', 'ai-2']);
    gates.get('ai-2').resolve();
    await done;
});

test('VideoProcessing returns a completed compression run without taking result ownership', async () => {
    const calls = [];
    const deleted = [];
    const processing = new VideoProcessing({
        ffmpeg: {
            async compress(options) { calls.push({ type: 'compress', options }); },
            async probe() { return { width: 1280, height: 720, durationSec: 4, sizeBytes: 80 }; },
        },
        formatProfiles: { 'mp4-h264': { container: 'mp4' } },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
        createTempPath: (prefix, extension) => `/tmp/${prefix}.${extension}`,
    });

    const result = await processing.process({
        item: { id: 'clip-1', filePath: '/videos/input.mp4', size: 100 },
        settings: { processingMode: 'compress', format: 'mp4-h264' },
        sourceMeta: { width: 1280, height: 720, durationSec: 4, audioCodec: 'aac', audioBitrateKbps: 128 },
        signal: new AbortController().signal,
    });

    assert.equal(result.path, '/tmp/eagle-compress-clip-1.mp4');
    assert.equal(result.outMeta.width, 1280);
    assert.equal(calls[0].options.inputPath, '/videos/input.mp4');
    assert.deepEqual(deleted, []);
});

test('VideoProcessing metadata rotation remux keeps the source container and validates the written orientation', async () => {
    const calls = [];
    const processing = new VideoProcessing({
        ffmpeg: {
            async rotateMetadata(options) { calls.push({ type: 'rotateMetadata', options }); },
            async probe() {
                return { width: 1920, height: 1080, displayRotation: 270, durationSec: 4, sizeBytes: 210 };
            },
        },
        tempFiles: { deleteFile: () => {} },
        createTempPath: (prefix, extension) => `/tmp/${prefix}.${extension}`,
    });

    const result = await processing.process({
        item: { id: 'metadata-clip', filePath: '/videos/input.mp4', ext: 'MP4', size: 200 },
        settings: { processingMode: 'rotate-metadata', rotation: 90 },
        sourceMeta: { width: 1920, height: 1080, displayRotation: 0, durationSec: 4 },
        signal: new AbortController().signal,
    });

    assert.equal(result.path, '/tmp/eagle-compress-metadata-clip.mp4');
    assert.equal(result.processingMode, 'rotate-metadata');
    assert.equal(calls[0].type, 'rotateMetadata');
    assert.equal(calls[0].options.outputExtension, 'mp4');
    assert.equal(calls[0].options.rotation, 90);
    assert.equal(calls[0].options.sourceDisplayRotation, 0);
});

test('VideoProcessing keeps sample estimation behind the same processing seam', async () => {
    let captured;
    let previewCaptured;
    const processing = new VideoProcessing({
        ffmpeg: {
            async createSourcePreview(options) {
                previewCaptured = options;
                return { samplePath: '/tmp/source-preview.mp4', sampleStart: 6, sampleDurationSec: 3 };
            },
            async estimateOutputSize(options) {
                captured = options;
                return { estimatedBytes: 250, samplePath: '/tmp/sample.mp4', sampleStart: 6, sampleDurationSec: 3 };
            },
        },
    });
    const sourceMeta = { durationSec: 20, frameRate: 30, audioCodec: 'aac', audioBitrateKbps: 128 };

    const result = await processing.estimate({
        inputPath: '/videos/input.mp4',
        settings: { processingMode: 'compress', format: 'mp4-h264' },
        sourceMeta,
        sampleStart: 6,
        sampleStartIsFrameTime: true,
        signal: new AbortController().signal,
    });

    assert.equal(result.estimatedBytes, 250);
    assert.equal(result.sourcePreviewPath, '/tmp/source-preview.mp4');
    assert.equal(previewCaptured.sourceAudioCodec, 'aac');
    assert.equal(previewCaptured.sourceAudioBitrateKbps, 128);
    assert.equal(captured.inputPath, '/tmp/source-preview.mp4');
    assert.equal(captured.durationSec, 20);
    assert.equal(captured.sourceAudioCodec, 'aac');
    assert.equal(captured.sampleStart, 0);
    assert.equal(captured.sampleStartIsFrameTime, true);
    assert.equal(captured.frameRate, 30);
    assert.equal(result.sampleStart, 6);
    assert.equal(result.sampleDurationSec, 3);
});

test('VideoProcessing metadata rotation samples skip compression estimation and retain the source preview', async () => {
    const calls = [];
    const processing = new VideoProcessing({
        ffmpeg: {
            async createMetadataRotationPreview(options) {
                calls.push({ type: 'metadataSample', options });
                const samplePath = calls.length === 1
                    ? '/tmp/metadata-sample.mp4'
                    : '/tmp/metadata-source.mp4';
                return { samplePath, sampleStart: 6, sampleDurationSec: 3 };
            },
            async estimateOutputSize() {
                throw new Error('metadata mode must not estimate an encoded size');
            },
        },
    });

    const result = await processing.estimate({
        inputPath: '/videos/input.mp4',
        sourceExtension: 'mp4',
        settings: { processingMode: 'rotate-metadata', rotation: 90 },
        sourceMeta: {
            durationSec: 20, frameRate: 30, displayRotation: 0,
            audioCodec: 'aac', audioBitrateKbps: 128, sizeBytes: 500,
        },
        sampleStart: 6,
        sampleStartIsFrameTime: true,
        signal: new AbortController().signal,
    });

    assert.equal(result.metadataOnly, true);
    assert.equal(result.estimatedBytes, 500);
    assert.equal(result.samplePath, '/tmp/metadata-sample.mp4');
    assert.equal(result.sourcePreviewPath, '/tmp/metadata-source.mp4');
    assert.equal(result.hasAudio, true);
    assert.equal(calls[0].type, 'metadataSample');
    assert.equal(calls[0].options.sourceDisplayRotation, 0);
    assert.equal(calls[0].options.rotation, 90);
    assert.equal(calls[0].options.outputExtension, 'mp4');
    assert.equal(calls[1].type, 'metadataSample');
    assert.equal(calls[1].options.rotation, 0);
    assert.equal(calls[1].options.sampleStart, 6);
});

test('VideoProcessing keeps AI resize and output validation behind its seam', async () => {
    const calls = [];
    const deleted = [];
    const processing = new VideoProcessing({
        ffmpeg: {
            async compress(options) { calls.push({ type: 'compress', options }); },
            async probe() { return { width: 1920, height: 1080, durationSec: 4, sizeBytes: 200 }; },
        },
        video2x: { async upscale(options) { calls.push({ type: 'video2x', options }); } },
        formatProfiles: { 'mp4-h264': { container: 'mp4' } },
        shouldApplyResolutionLimit: (_settings, meta) => meta.width > 2000,
        validateVideo2XOutput: ({ scale }) => { calls.push({ type: 'validate', scale }); return []; },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
        createTempPath: (prefix, extension) => `/tmp/${prefix}.${extension}`,
    });

    const result = await processing.process({
        item: { id: 'clip-2', filePath: '/videos/input.mp4', size: 100 },
        settings: {
            processingMode: 'video2x', format: 'mp4-h264', upscaleFactor: 2,
            sizeMode: 'target-size', audioMode: 'remove', customArgs: '-tune grain',
        },
        sourceMeta: { width: 1280, height: 720, durationSec: 4, audioCodec: 'aac', audioBitrateKbps: 128 },
        signal: new AbortController().signal,
    });

    assert.equal(result.path, '/tmp/eagle-compress-clip-2.mp4');
    assert.equal(calls[0].type, 'video2x');
    assert.equal(calls[0].options.outputPath, '/tmp/eagle-compress-video2x-native-clip-2.mp4');
    assert.equal(calls[1].type, 'compress');
    assert.equal(calls[1].options.settings.sizeMode, 'crf');
    assert.equal(calls[1].options.settings.audioMode, 'keep');
    assert.equal(calls[2].type, 'validate');
    assert.equal(calls[2].scale, null);
    assert.deepEqual(deleted, ['/tmp/eagle-compress-video2x-native-clip-2.mp4']);
});

test('VideoProcessing checks AI size limits after quarter-turn rotation', async () => {
    const checkedMeta = [];
    const processing = new VideoProcessing({
        ffmpeg: {
            async probe() { return { width: 720, height: 1280, durationSec: 4, sizeBytes: 200 }; },
        },
        video2x: { async upscale() {} },
        formatProfiles: { 'mp4-h264': { container: 'mp4' } },
        shouldApplyResolutionLimit: (_settings, meta) => {
            checkedMeta.push(meta);
            return false;
        },
        validateVideo2XOutput: () => [],
        createTempPath: (prefix, extension) => `/tmp/${prefix}.${extension}`,
    });

    await processing.process({
        item: { id: 'rotated-clip', filePath: '/videos/input.mp4', size: 100 },
        settings: {
            processingMode: 'video2x', format: 'mp4-h264', upscaleFactor: 2,
            rotation: 90, sizeMode: 'crf', audioMode: 'keep', customArgs: '',
        },
        sourceMeta: { width: 1280, height: 720, durationSec: 4, audioCodec: null },
        signal: new AbortController().signal,
    });

    assert.deepEqual(checkedMeta[0], { width: 1440, height: 2560 });
});

test('VideoProcessing cleans an unfinished output when an adapter fails', async () => {
    const deleted = [];
    const processing = new VideoProcessing({
        ffmpeg: { async compress() { throw new Error('encoder failed'); } },
        formatProfiles: { 'mp4-h264': { container: 'mp4' } },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
        createTempPath: (prefix, extension) => `/tmp/${prefix}.${extension}`,
    });

    await assert.rejects(processing.process({
        item: { id: 'clip-3', filePath: '/videos/input.mp4', size: 100 },
        settings: { processingMode: 'compress', format: 'mp4-h264' },
        sourceMeta: { width: 1280, height: 720, durationSec: 4 },
        signal: new AbortController().signal,
    }), /encoder failed/);
    assert.deepEqual(deleted, ['/tmp/eagle-compress-clip-3.mp4']);
});

function processingResult(item, outputPath, overrides = {}) {
    return {
        item,
        path: outputPath,
        srcMeta: { width: 1280, height: 720, durationSec: 4, sizeBytes: 1000 },
        outMeta: { width: 1280, height: 720, durationSec: 4, sizeBytes: 750 },
        tagRules: { remove: ['待壓縮'], add: ['已壓縮'] },
        resultLabel: '壓縮後',
        processingMode: 'compress',
        ...overrides,
    };
}

test('processing result lifecycle retires replaced and discarded pending outputs', async () => {
    const deleted = [];
    const lifecycle = new ProcessingResultLifecycle({
        saveAdapter: { async addFromPath() {} },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
    });
    const item = { id: 'lifecycle-1', name: 'clip', tags: ['待壓縮'] };

    lifecycle.publish(processingResult(item, '/tmp/first.mp4'));
    lifecycle.publish(processingResult(item, '/tmp/second.mp4'));
    assert.deepEqual(deleted, ['/tmp/first.mp4']);
    assert.equal(lifecycle.getPending(item.id).path, '/tmp/second.mp4');

    await lifecycle.discard(item.id);
    assert.deepEqual(deleted, ['/tmp/first.mp4', '/tmp/second.mp4']);
    assert.equal(lifecycle.hasResults(), false);

    const samePathDeleted = [];
    const samePathLifecycle = new ProcessingResultLifecycle({
        saveAdapter: { async addFromPath() {} },
        tempFiles: { deleteFile: (filePath) => { samePathDeleted.push(filePath); } },
    });
    samePathLifecycle.publish(processingResult(item, '/tmp/reused.mp4'));
    samePathLifecycle.publish(processingResult(item, '/tmp/reused.mp4'));
    assert.deepEqual(samePathDeleted, []);
});

test('processing result lifecycle serializes one item save and owns saved output cleanup', async () => {
    const deleted = [];
    const gate = deferred();
    const added = [];
    const lifecycle = new ProcessingResultLifecycle({
        saveAdapter: {
            async addFromPath(filePath, options) {
                added.push({ filePath, options });
                await gate.promise;
                return 'new-item-id';
            },
        },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
    });
    const item = {
        id: 'lifecycle-2', name: 'clip', tags: ['待壓縮'], folders: ['folder'], annotation: 'note',
    };
    lifecycle.publish(processingResult(item, '/tmp/saved.mp4', { rotation: 90 }));

    const firstSave = lifecycle.save(item.id, 'new');
    const secondSave = lifecycle.save(item.id, 'new');
    assert.strictEqual(secondSave, firstSave);
    assert.equal(lifecycle.hasActiveOperation(item.id), true);

    gate.resolve();
    const outcome = await firstSave;
    assert.equal(outcome.status, 'saved');
    assert.equal(lifecycle.getSaved(item.id).path, '/tmp/saved.mp4');
    assert.equal(lifecycle.getSaved(item.id).rotation, 90);
    assert.deepEqual(added, [{
        filePath: '/tmp/saved.mp4',
        options: {
            name: 'clip (compressed)',
            tags: ['已壓縮'],
            folders: ['folder'],
            annotation: 'note',
        },
    }]);

    await lifecycle.clearResults();
    assert.deepEqual(deleted, ['/tmp/saved.mp4']);
    assert.equal(lifecycle.hasResults(), false);
});

test('processing result lifecycle exposes partial tag failure and retries it', async () => {
    const deleted = [];
    let tagAttempts = 0;
    const item = { id: 'lifecycle-3', name: 'clip', tags: ['待壓縮'] };
    const lifecycle = new ProcessingResultLifecycle({
        saveAdapter: {
            async replaceFile() { return { item, reconciled: false }; },
            async saveTags(target) {
                tagAttempts++;
                if (tagAttempts === 1) throw new Error('tag update failed');
                assert.deepEqual(target.tags, ['已壓縮']);
            },
        },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
    });
    lifecycle.publish(processingResult(item, '/tmp/replaced.mp4'));

    const outcome = await lifecycle.save(item.id, 'replace');
    assert.equal(outcome.status, 'saved-tag-failed');
    assert.equal(lifecycle.getSaved(item.id).path, '/tmp/replaced.mp4');
    assert.deepEqual(item.tags, ['待壓縮']);
    assert.deepEqual(lifecycle.getFailedTagUpdate(item.id).tags, ['已壓縮']);

    const retry = await lifecycle.retryTagUpdate(item.id);
    assert.equal(retry.status, 'tag-saved');
    assert.equal(lifecycle.getFailedTagUpdate(item.id), null);
    assert.deepEqual(item.tags, ['已壓縮']);

    await lifecycle.remove(item.id);
    assert.deepEqual(deleted, ['/tmp/replaced.mp4']);
});

test('processing result lifecycle updates tags after a reconciled large-file replacement', async () => {
    const item = {
        id: 'lifecycle-large',
        name: 'large-clip',
        filePath: '/library/large-clip.mp4',
        tags: ['待壓縮'],
        replaceFile: () => new Promise(() => {}),
    };
    let tagAttempts = 0;
    const saveService = new EagleSaveService({ item: {} }, {
        timeoutMs: 5,
        reconcileAttempts: 1,
        reconcileDelayMs: 0,
        tagRetryAttempts: 3,
        tagRetryDelayMs: 0,
        statFile: async () => ({ size: 750 }),
    });
    item.save = async () => {
        tagAttempts++;
        assert.deepEqual(item.tags, ['已壓縮']);
        return tagAttempts === 3;
    };
    const lifecycle = new ProcessingResultLifecycle({
        saveAdapter: saveService,
    });
    lifecycle.publish(processingResult(item, '/tmp/large-replaced.mp4'));

    const outcome = await lifecycle.save(item.id, 'replace');

    assert.equal(outcome.status, 'saved');
    assert.equal(tagAttempts, 3);
    assert.equal(lifecycle.getFailedTagUpdate(item.id), null);
    assert.deepEqual(item.tags, ['已壓縮']);
});

test('processing result lifecycle does not let a late save delete a newer same-path result', async () => {
    const deleted = [];
    const gate = deferred();
    const lifecycle = new ProcessingResultLifecycle({
        saveAdapter: {
            async addFromPath() { await gate.promise; },
        },
        tempFiles: { deleteFile: (filePath) => { deleted.push(filePath); } },
    });
    const item = { id: 'lifecycle-4', name: 'clip', tags: [] };
    lifecycle.publish(processingResult(item, '/tmp/reused.mp4'));
    const save = lifecycle.save(item.id, 'new');

    lifecycle.publish(processingResult(item, '/tmp/reused.mp4', { resultLabel: '新的壓縮後' }));
    gate.resolve();
    await assert.rejects(save, /待存檔結果已變更/);
    assert.equal(lifecycle.getPending(item.id).resultLabel, '新的壓縮後');
    assert.deepEqual(deleted, []);
});

test('VideoProcessing runs the NCNN frame pipeline inside its implementation', async () => {
    const calls = [];
    const processing = new VideoProcessing({
        ffmpeg: {
            async extractFrames(options) { calls.push({ type: 'extract', options }); },
            async encodeUpscaledFrames(options) { calls.push({ type: 'encode', options }); },
            async probe() { return { width: 2560, height: 1440, durationSec: 4, sizeBytes: 200, audioCodec: 'aac' }; },
        },
        ncnn: { async upscaleFrames(options) { calls.push({ type: 'ncnn', options }); } },
        formatProfiles: { 'mp4-h264': { container: 'mp4' } },
        tempFiles: { deleteFile() {} },
        createTempPath: (prefix, extension) => `/tmp/${prefix}.${extension}`,
    });

    await processing.process({
        item: { id: 'clip-4', filePath: '/videos/input.mp4', size: 100 },
        settings: { processingMode: 'realesrgan-ncnn', format: 'mp4-h264', upscaleFactor: 2 },
        sourceMeta: { width: 1280, height: 720, durationSec: 4, frameRate: 30, audioCodec: 'aac' },
        signal: new AbortController().signal,
    });

    assert.deepEqual(calls.map(({ type }) => type), ['extract', 'ncnn', 'encode']);
    assert.equal(calls[2].options.settings.sizeMode, 'crf');
    assert.equal(calls[2].options.settings.audioMode, 'keep');
});

test('preview controller starts one sync loop and cancels its pending frame', () => {
    const controller = new PreviewController();
    const callbacks = new Map();
    const cancelled = [];
    let nextId = 1;
    let ticks = 0;
    const requestFrame = (callback) => {
        const id = nextId++;
        callbacks.set(id, callback);
        return id;
    };
    controller.startSyncLoop({
        requestFrame,
        cancelFrame: (id) => cancelled.push(id),
        onTick: () => { ticks++; },
    });
    controller.startSyncLoop({ requestFrame, cancelFrame() {}, onTick() {} });
    assert.equal(callbacks.size, 1);
    callbacks.get(1)();
    assert.equal(ticks, 1);
    assert.equal(callbacks.has(2), true);
    assert.equal(controller.isSyncLoopRunning(), true);
    controller.stopSyncLoop();
    assert.deepEqual(cancelled, [2]);
    assert.equal(controller.isSyncLoopRunning(), false);
});

test('paused sample selection uses the frame Chromium actually presented', () => {
    const controller = new PreviewController();
    const video = { paused: true, seeking: false, currentTime: 4.017 };
    controller.presentedMediaTimes.set(video, 4);

    assert.deepEqual(controller.sampleStartSelection(video), { time: 4, isFrameTime: true });
    video.seeking = true;
    assert.deepEqual(controller.sampleStartSelection(video), { time: 4.017, isFrameTime: false });

    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    assert.match(source, /sampleStart:\s*sampleStartSelection\.time/);
    assert.match(source, /sampleStartIsFrameTime:\s*sampleStartSelection\.isFrameTime/);
});

test('paused comparison realigns a subframe mismatch from presented media times', () => {
    const controller = new PreviewController();
    const original = { paused: true, seeking: false, currentTime: 3.038 };
    const result = { paused: true, seeking: false, currentTime: 0.038 };
    controller.setPairs([{ original, result }]);
    controller.setSample({ start: 3, duration: 3 });
    controller.enterSampleMode();
    controller.presentedMediaTimes.set(original, 3);
    controller.presentedMediaTimes.set(result, 1 / 30);

    assert.equal(controller.pausedAlignmentTarget(original, result), 0);
    result.paused = false;
    assert.equal(controller.pausedAlignmentTarget(original, result), null);
});

test('source preview maps the absolute sample timeline onto relative media time', () => {
    const controller = new PreviewController();
    const original = { paused: true, currentTime: 0, playbackRate: 1 };
    const result = { paused: true, currentTime: 0, playbackRate: 1 };
    controller.setPairs([{ original, result }]);
    controller.setSample({
        start: 30,
        duration: 3,
        sourcePreviewPath: '/tmp/source-preview.mp4',
    });
    controller.enterSampleMode();

    controller.seek(31.25);

    assert.equal(original.currentTime, 1.25);
    assert.equal(result.currentTime, 1.25);
    assert.equal(controller.originalTimelineTime(original.currentTime), 31.25);
});

test('source preview seeks both short clips immediately instead of waiting on the original', () => {
    const controller = new PreviewController();
    let resultSeeks = 0;
    let resultTime = 0;
    const original = {
        paused: true,
        currentTime: 0,
        playbackRate: 1,
        requestVideoFrameCallback() {},
    };
    const result = {
        paused: true,
        playbackRate: 1,
        get currentTime() { return resultTime; },
        set currentTime(value) { resultSeeks++; resultTime = value; },
    };
    controller.setPairs([{ original, result }]);
    controller.setSample({
        start: 30,
        duration: 3,
        sourcePreviewPath: '/tmp/source-preview.mp4',
    });
    controller.enterSampleMode();

    controller.seek(31.25, { deferPausedResult: true });

    assert.equal(original.currentTime, 1.25);
    assert.equal(result.currentTime, 1.25);
    assert.equal(resultSeeks, 1);
});

test('paused source preview alignment compares the two relative frame timestamps', () => {
    const controller = new PreviewController();
    const original = { paused: true, seeking: false, currentTime: 1.04 };
    const result = { paused: true, seeking: false, currentTime: 1.04, duration: 3 };
    controller.setPairs([{ original, result }]);
    controller.setSample({
        start: 30,
        duration: 3,
        sourcePreviewPath: '/tmp/source-preview.mp4',
    });
    controller.enterSampleMode();
    controller.presentedMediaTimes.set(original, 1);
    controller.presentedMediaTimes.set(result, 1 + 1 / 30);

    assert.equal(controller.pausedAlignmentTarget(original, result), 1);
});

test('paused timeline seeks can defer result decoding until the original frame is presented', () => {
    const controller = new PreviewController();
    let resultSeeks = 0;
    let resultTime = 0.5;
    const original = {
        paused: true,
        seeking: false,
        currentTime: 3,
        playbackRate: 1,
        requestVideoFrameCallback() {},
    };
    const result = {
        paused: true,
        seeking: false,
        playbackRate: 1,
        get currentTime() { return resultTime; },
        set currentTime(value) { resultSeeks++; resultTime = value; },
    };
    controller.setPairs([{ original, result }]);
    controller.setSample({ start: 3, duration: 3 });
    controller.enterSampleMode();

    controller.seek(3.038, { deferPausedResult: true });

    assert.equal(original.currentTime, 3.038);
    assert.equal(resultSeeks, 0);
});

test('paused seeks discard stale presented frames before aligning the result', () => {
    const controller = new PreviewController();
    const original = {
        paused: true,
        seeking: false,
        currentTime: 1,
        playbackRate: 1,
        requestVideoFrameCallback() {},
    };
    const result = { paused: true, seeking: false, currentTime: 0.5, duration: 10 };
    controller.setPairs([{ original, result }]);
    controller.setSample({ start: 0, duration: 10 });
    controller.enterSampleMode();
    controller.presentedMediaTimes.set(original, 1);
    controller.presentedMediaTimes.set(result, 0.5);

    controller.seek(4, { deferPausedResult: true });

    assert.equal(controller.pausedAlignmentTarget(original, result), null);
    controller.presentedMediaTimes.set(original, 4);
    assert.equal(controller.pausedAlignmentTarget(original, result), 4);
});

test('paused timeline seek falls back to immediate result positioning without frame callbacks', () => {
    const controller = new PreviewController();
    const original = { paused: true, currentTime: 3, playbackRate: 1 };
    const result = { paused: true, currentTime: 0, playbackRate: 1 };
    controller.setPairs([{ original, result }]);
    controller.setSample({ start: 3, duration: 3 });
    controller.enterSampleMode();

    controller.seek(3.5, { deferPausedResult: true });

    assert.equal(original.currentTime, 3.5);
    assert.equal(result.currentTime, 0.5);
});

test('presented-frame tracking notifies paused alignment after storing mediaTime', () => {
    const controller = new PreviewController();
    let frameCallback;
    let notifiedTime = null;
    const video = {
        requestVideoFrameCallback(callback) {
            frameCallback = callback;
            return 1;
        },
    };

    controller.trackPresentedFrames(video, (mediaTime) => { notifiedTime = mediaTime; });
    frameCallback(0, { mediaTime: 2.5 });

    assert.equal(controller.presentedMediaTimes.get(video), 2.5);
    assert.equal(notifiedTime, 2.5);
});

test('preview animation frame host methods retain their window receiver', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    assert.match(source, /requestFrame\(callback\)\s*\{\s*return window\.requestAnimationFrame\(callback\)/);
    assert.match(source, /cancelFrame\(frameId\)\s*\{\s*window\.cancelAnimationFrame\(frameId\)/);
    assert.match(source, /requestFrame:\s*BrowserScheduler\.requestFrame/);
    assert.match(source, /cancelFrame:\s*BrowserScheduler\.cancelFrame/);
    assert.doesNotMatch(source, /requestFrame:\s*requestAnimationFrame/);
    assert.doesNotMatch(source, /cancelFrame:\s*cancelAnimationFrame/);
});

function loadPluginLogic({
    tempFileUtils,
    document: documentMock,
    window: windowMock,
    mediaSourceClass,
    urlApi,
    ffmpegClientClass = class {},
    compressionSchedulerClass = CompressionScheduler,
    processingResultLifecycleClass = ProcessingResultLifecycle,
} = {}) {
    const context = {
        AbortController,
        EventTarget,
        EagleSaveService: class {},
        CompressionScheduler: compressionSchedulerClass,
        PreviewController,
        VideoProcessing,
        ProcessingResultLifecycle: processingResultLifecycleClass,
        FFmpegClient: ffmpegClientClass,
        Video2XClient: class {},
        FEATURES: { video2xUpscale: false },
        ItemStateStore: class {},
        MediaSource: mediaSourceClass,
        URL: urlApi,
        require,
        clearTimeout,
        document: documentMock,
        console,
        eagle: {
            item: {},
            onPluginCreate() {},
            onPluginRun() {},
            onPluginBeforeExit() {},
        },
        setTimeout,
        window: windowMock,
        TempFileUtils: tempFileUtils || { cleanupOrphanedTempFiles, deleteFileWithRetry },
        applyTagRules,
        calculateSizeChange,
        formatBytes,
        h264CodecString,
        parseTagList,
        shouldApplyResolutionLimit,
        tagsEqual,
    };
    vm.createContext(context);
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    const testExports = `;globalThis.__testExports = {
        cancelPendingVideoReadyWaits,
        chooseSupportedUpscaleFactor,
        alignPausedPreviewFrames,
        activatePreviewPair,
        activePreviewPair,
        currentPreviewWindow,
        deleteTempFile,
        discardCurrentSample,
        enterSamplePreview,
        getActiveTempCleanupCount: () => activeTempCleanupPromises.size,
        getPreviewPairs: () => previewController.getPairs(),
        getSampleLoopState: () => ({
            activePreviewPairIndex: previewController.getActivePairIndex(),
            hasPreparedSamplePair: previewController.hasPreparedSamplePair(),
        }),
        invalidateSamplePreparation: () => previewController.invalidateSamplePreparation(),
        handlePreviewSeekInput,
        handlePreviewWheel,
        handleKeyboardShortcut,
        itemSizeChangeLabel,
        isMpegTransportStreamItem,
        isVideoItem,
        mpegTsMimeType,
        setupMarqueeSelect,
        toggleBulkSelection,
        setBulkSelectionForTest: (ids) => { selectedForBulk = new Set(ids); },
        getBulkSelectionForTest: () => Array.from(selectedForBulk),
        loopFullPreview,
        loopSamplePreview,
        metaLine,
        prepareSampleLoopPair,
        getPreviewZoom: () => previewController.getZoom(),
        presentFirstPreviewFrame,
        primeFirstPreviewFrame,
        previewDriftPlaybackRate,
        releasePreviewMediaSources,
        restorePreviewTime,
        seekPreviewTo,
        showPreview,
        setPreviewRotation,
        startMpegTsPreview,
        stopMpegTsPreview,
        setPreviewSelectionForTest: (items, itemId) => {
            selectedItems = items;
            activeItemId = itemId;
        },
        setPreviewTestState: (state) => {
            previewController.exitSampleMode();
            previewController.clearSample();
            if (state.sample) {
                previewController.setSample(state.sample);
                if (state.mode === 'sample') previewController.enterSampleMode();
            }
            previewController.setResultAvailable(!!state.resultAvailable);
            previewController.setPairs([
                { original: state.primary, result: state.result },
                { original: state.buffer, result: state.resultBuffer || null },
            ]);
            const usesBuffer = state.original && state.original === state.buffer
                || state.activeResult && state.activeResult === state.resultBuffer;
            previewController.activatePair(previewController.pairAt(usesBuffer ? 1 : 0));
            previewVideoOriginal = previewController.activePair().original;
            previewVideoResult = previewController.activePair().result;
            previewController.setDuration(state.durationSec || 0);
            previewController.setZoom(state.zoom || { scale: 1, tx: 0, ty: 0 });
        },
        setPresentedMediaTime: (video, mediaTime) => previewController.presentedMediaTimes.set(video, mediaTime),
        saveTagFieldsForMode,
        loadTagFieldsForMode,
        getTagFieldsByMode: () => tagFieldsByMode,
        updatePreviewAudioSource,
        waitAtMost,
        waitForActiveTempCleanup,
        waitForPreviewVideoReady,
        zoomPreviewBy,
        shouldLoopSampleResult,
        shouldUseSampleLoopBuffer,
        takePreparedSamplePair,
    };`;
    const instrumentedSource = source.replace(/\n\}\)\(\);\s*$/, `\n${testExports}\n})();`);
    assert.notEqual(instrumentedSource, source, 'plugin IIFE test hook was not injected');
    vm.runInContext(instrumentedSource, context);
    return { context, ...context.__testExports };
}

test('global keyboard shortcuts preserve native controls and support the platform modifier', () => {
    const { context, handleKeyboardShortcut } = loadPluginLogic();
    const interactiveTargets = [
        { tagName: 'BUTTON', closest: () => ({}) },
        { tagName: 'INPUT', id: 'preview-seek', closest: () => ({}) },
        { tagName: 'SUMMARY', closest: () => ({}) },
        { tagName: 'DIV', isContentEditable: true, closest: () => ({}) },
    ];

    for (const target of interactiveTargets) {
        let prevented = false;
        handleKeyboardShortcut({
            target,
            code: target.tagName === 'INPUT' ? 'ArrowRight' : 'Space',
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            shiftKey: false,
            repeat: false,
            preventDefault() { prevented = true; },
        });
        assert.equal(prevented, false, `${target.tagName} should retain its native keyboard behavior`);
    }

    let sampleClicks = 0;
    let prevented = false;
    context.document = {
        getElementById(id) {
            assert.equal(id, 'estimate-size-button');
            return { click() { sampleClicks++; } };
        },
    };
    handleKeyboardShortcut({
        target: { tagName: 'BODY', closest: () => null },
        code: 'Backslash',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
        repeat: false,
        preventDefault() { prevented = true; },
    });
    assert.equal(sampleClicks, 1);
    assert.equal(prevented, true);
});

test('unsupported upscale factors automatically fall back to a model-supported scale', () => {
    const { chooseSupportedUpscaleFactor } = loadPluginLogic();
    assert.equal(chooseSupportedUpscaleFactor(4, [2]), 2);
    assert.equal(chooseSupportedUpscaleFactor(3, [2, 3, 4]), 3);
    assert.equal(chooseSupportedUpscaleFactor(2, [4]), 4);
    assert.equal(chooseSupportedUpscaleFactor(2, []), null);
});

test('background Video2X capability detection cannot overwrite the active NCNN scale', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    const start = source.indexOf('function updateVideo2XModelOptions()');
    const end = source.indexOf('function updateVideo2XScaleOptions()', start);
    const functionSource = source.slice(start, end);
    assert.match(functionSource, /processing-mode-select'\)\.value === 'video2x'/);
    assert.match(functionSource, /updateVideo2XScaleOptions\(\)/);
});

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

test('completion tag fields are kept per processing mode instead of shared', () => {
    const { context, saveTagFieldsForMode, loadTagFieldsForMode, getTagFieldsByMode } = loadPluginLogic();
    const fields = {
        'remove-tags-input': { value: '' },
        'add-tags-input': { value: '' },
    };
    context.document = { getElementById: (id) => fields[id] };

    fields['remove-tags-input'].value = '待壓縮';
    fields['add-tags-input'].value = '已壓縮';
    saveTagFieldsForMode('compress');

    fields['remove-tags-input'].value = '待放大';
    fields['add-tags-input'].value = '已放大';
    saveTagFieldsForMode('video2x');

    loadTagFieldsForMode('compress');
    assert.equal(fields['remove-tags-input'].value, '待壓縮');
    assert.equal(fields['add-tags-input'].value, '已壓縮');

    loadTagFieldsForMode('video2x');
    assert.equal(fields['remove-tags-input'].value, '待放大');
    assert.equal(fields['add-tags-input'].value, '已放大');

    // A mode with no saved tags yet starts blank, not leaking another mode's.
    loadTagFieldsForMode('realesrgan-ncnn');
    assert.equal(fields['remove-tags-input'].value, '');
    assert.equal(fields['add-tags-input'].value, '');

    // deepEqual can misreport across the vm's separate realm (different
    // Object prototype), so compare via JSON instead of object identity.
    assert.equal(JSON.stringify(getTagFieldsByMode()), JSON.stringify({
        compress: { removeTags: '待壓縮', addTags: '已壓縮' },
        video2x: { removeTags: '待放大', addTags: '已放大' },
    }));
});

test('output item names reflect compression and AI upscaling modes', () => {
    assert.equal(buildOutputItemName('clip', 'compress'), 'clip (compressed)');
    assert.equal(buildOutputItemName('clip', 'video2x'), 'clip (upscaled)');
    assert.equal(buildOutputItemName('clip', 'realesrgan-ncnn'), 'clip (upscaled)');
});

test('Real-ESRGAN NCNN discovers its standard Windows install and complete model pair', () => {
    assert.equal(defaultRealEsrganNcnnPath({
        platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/Test/AppData/Local' }, path: path.win32,
    }), 'C:\\Users\\Test\\AppData\\Local\\Programs\\realesrgan-ncnn-vulkan\\realesrgan-ncnn-vulkan.exe');
    assert.equal(defaultRealEsrganNcnnPath({ platform: 'linux', env: {}, path }), null);
    assert.deepEqual(detectInstalledNcnnModels([
        'Photo-Small-W2xEX.param', 'Photo-Small-W2xEX.bin', 'unrelated.bin',
    ]), { 'Photo-Small-W2xEX': 2 });
    assert.deepEqual(detectInstalledNcnnModels(['Photo-Small-W2xEX.param']), {});
});

test('Real-ESRGAN NCNN args select Photo-Small-W2xEX at its native 2x scale', () => {
    assert.deepEqual(buildRealEsrganNcnnArgs({
        ncnnModel: 'Photo-Small-W2xEX', upscaleFactor: 2,
    }, {
        inputDirectory: 'in', outputDirectory: 'out', modelDirectory: 'models',
    }), [
        '-i', 'in', '-o', 'out', '-m', 'models', '-n', 'Photo-Small-W2xEX',
        '-s', '2', '-f', 'png', '-v',
    ]);
    assert.throws(() => buildRealEsrganNcnnArgs({
        ncnnModel: 'Photo-Small-W2xEX', upscaleFactor: 4,
    }, { inputDirectory: 'in', outputDirectory: 'out', modelDirectory: 'models' }), /only supports 2x/);
});

test('Real-ESRGAN NCNN progress combines completed frames and current tile progress', () => {
    assert.equal(parseRealEsrganNcnnProgress('50.00%', { completedFrames: 2, totalFrames: 4 }), 62.5);
    assert.equal(parseRealEsrganNcnnProgress('100.00%', { completedFrames: 4, totalFrames: 4 }), 100);
});

test('Real-ESRGAN NCNN installer verifies assets and installs a ready model pair', async () => {
    const crypto = require('node:crypto');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ncnn-installer-test-'));
    const executablePath = path.join(root, 'install', 'realesrgan-ncnn-vulkan.exe');
    const contents = {
        cli: Buffer.from('fake zip'),
        param: Buffer.from('fake param'),
        bin: Buffer.from('fake bin'),
    };
    const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
    const assets = {
        cli: { url: 'cli', fileName: 'cli.zip', sha256: hash(contents.cli) },
        modelParam: { url: 'param', fileName: 'Photo-Small-W2xEX.param', sha256: hash(contents.param) },
        modelBin: { url: 'bin', fileName: 'Photo-Small-W2xEX.bin', sha256: hash(contents.bin) },
    };
    const progress = [];
    const client = new RealEsrganNcnnClient({
        executablePath,
        assets,
        platform: 'win32',
        downloader: async (url, destination, { onProgress }) => {
            fs.writeFileSync(destination, contents[url]);
            onProgress({ downloadedBytes: contents[url].length, totalBytes: contents[url].length });
        },
        extractor: async (_zipPath, destination) => {
            fs.writeFileSync(path.join(destination, 'realesrgan-ncnn-vulkan.exe'), 'exe');
            fs.writeFileSync(path.join(destination, 'vcomp140.dll'), 'dll');
        },
    });
    try {
        const capabilities = await client.install({ onProgress: (value) => progress.push(value) });
        assert.equal(capabilities.ready, true);
        assert.equal(fs.readFileSync(path.join(root, 'install', 'models', 'Photo-Small-W2xEX.bin'), 'utf8'), 'fake bin');
        assert.equal(progress.at(-1).percent, 100);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Real-ESRGAN NCNN installer pins official download hashes', async () => {
    assert.equal(NCNN_INSTALL_ASSETS.cli.sha256.length, 64);
    const file = path.join(os.tmpdir(), `ncnn-hash-${Date.now()}`);
    fs.writeFileSync(file, 'hash me');
    try {
        assert.equal(await sha256File(file), 'eb201af5aaf0d60629d3d2a61e466cfc0fedb517add831ecac5235e1daa963d6');
    } finally {
        fs.unlinkSync(file);
    }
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

test('item size change labels show colored growth or savings', () => {
    const { itemSizeChangeLabel } = loadPluginLogic();
    const larger = itemSizeChangeLabel(1000, 1250);
    assert.equal(larger.text, '+25.0%');
    assert.equal(larger.className, 'larger');
    assert.equal(larger.title, '增加 25.0%');
    const smaller = itemSizeChangeLabel(1000, 750);
    assert.equal(smaller.text, '−25.0%');
    assert.equal(smaller.className, 'smaller');
    assert.equal(smaller.title, '減少 25.0%');
    assert.equal(itemSizeChangeLabel(1000, 1000), null);
});

test('byte formatting uses stable binary units', () => {
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(1024 ** 2), '1.0 MB');
    assert.equal(formatBytes(Number.NaN), '');
});

test('Video2X path discovery is isolated to the standard Windows install', () => {
    const fakePath = { join: (...parts) => parts.join('/') };
    assert.equal(defaultVideo2XPath({
        platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/Test/AppData/Local' }, path: fakePath,
    }), 'C:/Users/Test/AppData/Local/Programs/video2x/video2x.exe');
    assert.equal(defaultVideo2XPath({ platform: 'linux', env: {}, path: fakePath }), null);
});

test('Video2X capability output parses versions, GPUs, and complete model pairs', () => {
    assert.equal(parseVideo2XVersion('Video2X version 6.4.0\n'), '6.4.0');
    assert.deepEqual(parseVideo2XDevices([
        '0. NVIDIA GeForce RTX 3060 Ti',
        '\tType: Discrete GPU',
        '1. Intel UHD Graphics',
        '\tType: Integrated GPU',
    ].join('\n')), [
        { id: 0, name: 'NVIDIA GeForce RTX 3060 Ti' },
        { id: 1, name: 'Intel UHD Graphics' },
    ]);
    assert.deepEqual(detectInstalledRealEsrganModels([
        'realesr-animevideov3-x2.bin', 'realesr-animevideov3-x2.param',
        'realesr-animevideov3-x3.bin',
        'realesrgan-plus-x4.bin', 'realesrgan-plus-x4.param',
    ]), {
        'realesr-animevideov3': [2],
        'realesrgan-plus': [4],
    });
});

test('Video2X is ready when any supported RealESRGAN model is installed', async () => {
    const client = new Video2XClient({ executablePath: '/video2x/video2x.exe' });
    client.isAvailable = async () => true;
    client._run = async (args) => args[0] === '-V'
        ? { stdout: 'Video2X version 6.4.0\n' }
        : { stdout: '0. NVIDIA GPU\n' };
    client._readRealEsrganModelFiles = async () => [
        'realesrgan-plus-x4.bin', 'realesrgan-plus-x4.param',
    ];

    const capabilities = await client.probeCapabilities();
    assert.equal(capabilities.ready, true);
    assert.deepEqual(capabilities.models, { 'realesrgan-plus': [4] });
});

test('Video2X args select AnimeVideo-v3 without changing the FFmpeg builder', () => {
    const args = buildVideo2XArgs({
        upscaleFactor: 2,
        format: 'mp4-h265',
        video2xDevice: 0,
        video2xHardwareDecode: true,
        crf: 21,
        preset: 'slow',
    }, { inputPath: 'in.mp4', outputPath: 'out.mp4' });
    assert.deepEqual(args, [
        '-i', 'in.mp4', '-o', 'out.mp4',
        '-p', 'realesrgan', '-s', '2',
        '--realesrgan-model', 'realesr-animevideov3',
        '-d', '0', '-a', 'cuda', '-c', 'libx265',
        '-e', 'crf=21', '-e', 'preset=slow',
        '--log-level', 'info',
    ]);
});

test('Video2X retries with software decoding only after a CUDA decode failure', async () => {
    const client = new Video2XClient({ executablePath: '/video2x/video2x.exe' });
    const attempts = [];
    client._upscaleOnce = async ({ hardwareDecode }) => {
        attempts.push(hardwareDecode);
        if (hardwareDecode) throw new Error('Failed to initialize CUDA hardware decoder');
    };

    await client.upscale({
        inputPath: 'in.mp4',
        outputPath: path.join(os.tmpdir(), 'video2x-hwdecode-fallback-test.mp4'),
        settings: { video2xHardwareDecode: true },
    });
    assert.deepEqual(attempts, [true, false]);

    client._upscaleOnce = async () => { throw new Error('RealESRGAN model failed'); };
    await assert.rejects(client.upscale({
        inputPath: 'in.mp4',
        outputPath: 'out.mp4',
        settings: { video2xHardwareDecode: true },
    }), /RealESRGAN model failed/);
    assert.equal(isCudaDecodeFailure(new Error('NVDEC unavailable')), true);
    assert.equal(isCudaDecodeFailure(new Error('encoder failed')), false);
});

test('Video2X maps H.264 and H.265 output to NVENC quality options', () => {
    const args = buildVideo2XArgs({
        upscaleFactor: 4, format: 'mp4-h264', hwAccel: 'nvenc',
        crf: 24, preset: 'slow',
    }, { inputPath: 'in.mp4', outputPath: 'out.mp4' });
    assert.equal(args[args.indexOf('-c') + 1], 'h264_nvenc');
    assert.equal(args.includes('crf=24'), false);
    assert.equal(args.includes('rc=vbr'), true);
    assert.equal(args.includes('cq=24'), true);
    assert.equal(args.includes('preset=p5'), true);

    const hevcArgs = buildVideo2XArgs({
        upscaleFactor: 2, format: 'mp4-h265', hwAccel: 'nvenc',
        crf: 20, preset: 'medium',
    }, { inputPath: 'in.mp4', outputPath: 'out.mp4' });
    assert.equal(hevcArgs[hevcArgs.indexOf('-c') + 1], 'hevc_nvenc');
});

test('Video2X passes a selected installed RealESRGAN model to the CLI', () => {
    const args = buildVideo2XArgs({
        upscaleFactor: 4,
        video2xModel: 'realesrgan-plus-anime',
        format: 'mp4-h264',
        hwAccel: 'none',
        crf: 22,
        preset: 'medium',
    }, { inputPath: 'in.mp4', outputPath: 'out.mp4' });
    assert.equal(args[args.indexOf('--realesrgan-model') + 1], 'realesrgan-plus-anime');
    assert.throws(() => buildVideo2XArgs({
        upscaleFactor: 4,
        video2xModel: 'unknown-model',
        format: 'mp4-h264',
    }, { inputPath: 'in.mp4', outputPath: 'out.mp4' }), /Unsupported RealESRGAN model/);
});

test('Video2X keeps VP9 on its software encoder when NVENC is selected', () => {
    const args = buildVideo2XArgs({
        upscaleFactor: 2, format: 'webm-vp9', hwAccel: 'nvenc',
        crf: 28, preset: 'fast',
    }, { inputPath: 'in.webm', outputPath: 'out.webm' });
    assert.equal(args[args.indexOf('-c') + 1], 'libvpx-vp9');
    assert.equal(args.includes('crf=28'), true);
    assert.equal(args.includes('cq=28'), false);
});

test('FFmpeg and Video2X renderer scripts share a global scope without declaration collisions', () => {
    const context = vm.createContext({ module: undefined, process, require });
    for (const file of ['ffmpeg-client.js', 'video2x-client.js']) {
        const source = fs.readFileSync(path.join(__dirname, '..', 'js', file), 'utf8');
        assert.doesNotThrow(() => vm.runInContext(source, context, { filename: file }));
    }
});

test('all renderer scripts load in index order inside one browser global scope', () => {
    const registeredWindowEvents = [];
    const context = vm.createContext({
        AbortController,
        EventTarget,
        console,
        module: undefined,
        process,
        require,
        setTimeout,
        clearTimeout,
        document: { getElementById: () => null },
        window: {
            addEventListener: (name) => registeredWindowEvents.push(name),
        },
        eagle: {
            item: {},
            onPluginCreate() {},
            onPluginRun() {},
            onPluginBeforeExit() {},
        },
    });
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const scripts = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(scripts.length > 0);
    for (const relativePath of scripts) {
        const source = fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
        assert.doesNotThrow(() => vm.runInContext(source, context, { filename: relativePath }), relativePath);
    }
    assert.deepEqual(registeredWindowEvents, ['error', 'unhandledrejection']);
});

test('processing mode UI keeps AI engines and compression-only controls explicitly separated', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    for (const id of [
        'video2x-settings-title', 'upscale-factor-field', 'ncnn-model-field', 'upscale-scale-field',
        'compression-settings-title', 'format-field', 'resolution-field', 'rotation-field', 'size-mode-field',
        'concurrency-field', 'audio-field', 'custom-args-field',
    ]) {
        assert.match(html, new RegExp(`id="${id}"`), id);
    }
    for (const id of ['size-mode-field', 'concurrency-field', 'audio-field', 'custom-args-field']) {
        assert.match(source, new RegExp(`getElementById\\('${id}'\\)\\.hidden = aiMode`), id);
    }
    assert.match(source, /getElementById\('resolution-field'\)\.hidden = metadataMode/);
    assert.match(source, /getElementById\('resolution-original-option'\)\.textContent = aiMode \? '沒有上限' : '保持原始'/);
    assert.match(source, /getElementById\('video2x-settings-title'\)\.hidden = !aiMode/);
    assert.match(source, /getElementById\('compression-settings-title'\)\.hidden = aiMode/);
    assert.match(source, /getElementById\('rotation-field'\)\.hidden = video2xMode/);
    assert.match(source, /getElementById\('format-field'\)\.hidden = metadataMode/);
    assert.match(source, /\['resolution-select', 'audio-select', 'format-select', 'rotation-select'\]/);
    assert.match(html, /id="install-ncnn"/);
    assert.match(html, /data-processing-mode="compress"[^>]*>壓縮</);
    assert.match(html, /data-processing-mode="rotate-metadata"[^>]*title="只修改影片旋轉 metadata，不重新編碼影片或音訊。"[^>]*>只旋轉</);
    assert.match(html, /data-processing-mode="video2x"[^>]*>Video2X 放大</);
    assert.match(html, /data-processing-mode="realesrgan-ncnn"[^>]*>NCNN 放大</);
    assert.match(source, /只修改旋轉 metadata，不重新編碼影片或音訊/);
    assert.match(source, /getElementById\('install-ncnn'\)\.addEventListener\('click', \(\) =>/);
});

test('completed item rows show size change beside the concise save prompt', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'style.css'), 'utf8');
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    assert.match(html, /id="item-list"/);
    assert.match(source, /className = 'item-size-change'/);
    assert.match(source, /setItemSizeChange\(item\.id, srcMeta\?\.sizeBytes \?\? item\.size, outMeta\?\.sizeBytes\)/);
    assert.match(source, /setItemStatus\(item\.id, '請選擇存檔', 'preview'\)/);
    assert.match(css, /\.item-size-change\.larger\s*\{\s*color: #ef5350;/);
    assert.match(css, /\.item-size-change\.smaller\s*\{\s*color: #81c784;/);
});

test('initial video selection is the anchor for ctrl multi-selection', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    assert.match(source, /if \(!activeItemId\) selectSingle\(newItems\[0\]\.id\);/);
    assert.match(source, /else if \(event\.ctrlKey \|\| event\.metaKey\) \{\s*toggleBulkSelection\(itemId\);/);
});

test('marquee selection does not clear the existing selection on a ctrl row click', () => {
    const listeners = new Map();
    const makeEventTarget = () => ({
        addEventListener(type, listener) {
            const callbacks = listeners.get(type) || [];
            callbacks.push(listener);
            listeners.set(type, callbacks);
        },
        dispatch(type, event) {
            for (const listener of listeners.get(type) || []) listener(event);
        },
    });
    const panel = makeEventTarget();
    const browserWindow = makeEventTarget();
    const elements = new Map();
    const makeElement = () => ({
        disabled: false,
        hidden: false,
        textContent: '',
        focus() {},
    });
    for (const id of [
        'item-list', 'batch-actions', 'pending-count', 'selected-count', 'batch-new',
        'batch-replace', 'batch-discard', 'select-all-button', 'start-selected-button',
        'start-button', 'cancel-selected-button', 'cancel-button',
    ]) elements.set(id, makeElement());
    const documentMock = { getElementById: (id) => elements.get(id) || makeElement() };
    class TestScheduler {
        cancelling = false;
        active = false;
        isQueued() { return false; }
        isRunningAndActive() { return false; }
    }
    class TestResults {
        pendingCount() { return 0; }
        hasPending() { return false; }
        hasActiveOperation() { return false; }
    }
    const { setupMarqueeSelect, toggleBulkSelection, setBulkSelectionForTest, getBulkSelectionForTest } = loadPluginLogic({
        document: documentMock,
        window: browserWindow,
        compressionSchedulerClass: TestScheduler,
        processingResultLifecycleClass: TestResults,
    });
    const marquee = { hidden: true, style: {} };
    const row = { closest: (selector) => selector.includes('li') ? row : null };
    setBulkSelectionForTest(['first']);
    setupMarqueeSelect(panel, marquee);

    panel.dispatch('mousedown', {
        button: 0,
        clientX: 10,
        clientY: 10,
        target: row,
        preventDefault() {},
    });
    browserWindow.dispatch('mouseup', { target: row });
    toggleBulkSelection('second');

    assert.deepEqual(Array.from(getBulkSelectionForTest()), ['first', 'second']);
});

test('Video2X progress parser accepts terminal progress output', () => {
    assert.equal(parseVideo2XProgress('Processing 17.5% 12/68'), 17.5);
    assert.equal(parseVideo2XProgress('\r\u001b[Kframe=12/240 (5.00%); fps=2.40'), 5);
    assert.equal(parseVideo2XProgress('frame=12/240 (5.'), null);
    assert.equal(parseVideo2XProgress('frame=12/240 (5.00%); fps=2.40'), 5);
    assert.equal(parseVideo2XProgress('no percentage here'), null);
    assert.equal(parseVideo2XProgress(' 101%'), 100);
});

test('Video2X progress parser returns frames, FPS, and remaining time', () => {
    assert.deepEqual(parseVideo2XProgressDetails(
        '\r\u001b[Kframe=12/240 (5.00%); fps=2.40; elapsed=00:00:05; remaining=00:01:35',
    ), {
        processedFrames: 12,
        totalFrames: 240,
        percent: 5,
        fps: 2.4,
        elapsed: '00:00:05',
        remaining: '00:01:35',
    });
    assert.equal(parseVideo2XProgressDetails('Processing 5%'), null);
});

test('Video2X accepts a native teardown error only after a completed non-empty output', () => {
    const successLog = [
        'Total frames processed: 71',
        'Total time taken: 00:00:02',
        'Output written to: C:\\Temp\\out.mp4',
    ].join('\n');
    assert.equal(hasCompletedVideo2XOutput(successLog, 'out.mp4', {
        statSync: () => ({ size: 1234 }),
    }), true);
    assert.equal(hasCompletedVideo2XOutput(successLog, 'out.mp4', {
        statSync: () => ({ size: 0 }),
    }), false);
    assert.equal(hasCompletedVideo2XOutput('Video processing failed', 'out.mp4', {
        statSync: () => ({ size: 1234 }),
    }), false);
});

test('Video2X size estimates include copied audio for the full duration', () => {
    assert.equal(estimateVideo2XOutputBytes({
        sampleBytes: 3_000_000,
        sampleDurationSec: 3,
        fullDurationSec: 60,
        sourceAudioCodec: 'aac',
        sourceAudioBitrateKbps: 128,
    }), 60_960_000);
    assert.equal(estimateVideo2XOutputBytes({
        sampleBytes: 3_000_000,
        sampleDurationSec: 3,
        fullDurationSec: 60,
        sourceAudioCodec: null,
        sourceAudioBitrateKbps: null,
    }), 60_000_000);
    assert.equal(estimateVideo2XOutputBytes({
        sampleBytes: 3_000_000,
        sampleDurationSec: 3,
        fullDurationSec: 60,
        sourceAudioCodec: 'aac',
        sourceAudioBitrateKbps: null,
    }), 61_200_000);
});

test('Video2X output validation accepts matching dimensions, duration, size, and audio', () => {
    assert.deepEqual(validateVideo2XOutput({
        source: { width: 640, height: 360, durationSec: 60, audioCodec: 'aac' },
        output: { width: 1280, height: 720, durationSec: 60.2, sizeBytes: 1000, audioCodec: 'aac' },
        scale: 2,
    }), []);
});

test('Video2X output validation swaps dimensions for quarter-turn rotation', () => {
    assert.deepEqual(validateVideo2XOutput({
        source: { width: 640, height: 360, durationSec: 60, audioCodec: null },
        output: { width: 720, height: 1280, durationSec: 60, sizeBytes: 1000, audioCodec: null },
        scale: 2,
        rotation: 90,
    }), []);
});

test('Video2X output validation reports corrupt or incomplete output details', () => {
    assert.deepEqual(validateVideo2XOutput({
        source: { width: 640, height: 360, durationSec: 60, audioCodec: 'aac' },
        output: { width: 1920, height: 1080, durationSec: 57, sizeBytes: 0, audioCodec: null },
        scale: 2,
    }), [
        '輸出檔案為空',
        '解析度不符，預期 1280×720，實際 1920×1080',
        '時長不符，原始 60.00 秒，輸出 57.00 秒',
        '原始影片有音訊，但輸出音訊已遺失',
    ]);
});

test('Video2X output duration validation allows at least half a second of muxing tolerance', () => {
    assert.deepEqual(validateVideo2XOutput({
        source: { width: 100, height: 100, durationSec: 3, audioCodec: null },
        output: { width: 200, height: 200, durationSec: 3.49, sizeBytes: 1, audioCodec: null },
        scale: 2,
    }), []);
});

test('Video2X cancellation terminates the Windows process tree with a safe fallback', () => {
    const listeners = {};
    let invocation;
    let fallbackKills = 0;
    const child = { pid: 4321, kill: () => { fallbackKills++; } };
    terminateVideo2XProcessTree(child, {
        platform: 'win32',
        spawn(command, args, options) {
            invocation = { command, args, options };
            return { once: (name, callback) => { listeners[name] = callback; } };
        },
    });
    assert.equal(invocation.command, 'taskkill.exe');
    assert.deepEqual(invocation.args, ['/pid', '4321', '/t', '/f']);
    assert.equal(invocation.options.windowsHide, true);
    assert.equal(fallbackKills, 0);
    listeners.close(1);
    assert.equal(fallbackKills, 1);
});

test('Video2X cancellation directly kills non-Windows children', () => {
    let signal;
    terminateVideo2XProcessTree({ kill: (value) => { signal = value; } }, { platform: 'linux' });
    assert.equal(signal, 'SIGKILL');
});

test('media duration falls back across ffprobe container and stream fields', () => {
    assert.equal(parseMediaDuration({ format: { duration: '12.5' }, streams: [] }), 12.5);
    assert.equal(parseMediaDuration({
        format: {},
        streams: [{ duration_ts: '9000', time_base: '1/1000' }],
    }), 9);
    assert.equal(parseMediaDuration({
        format: {},
        streams: [{ tags: { DURATION: '00:01:02.500000000' } }],
    }), 62.5);
    assert.equal(parseMediaDuration({
        format: {},
        streams: [{ duration: '4' }, { duration: '6.25' }],
    }), 6.25);
    assert.equal(parseMediaDuration({
        format: { size: '1250000', bit_rate: '1000000' },
        streams: [],
    }), 10);
    assert.equal(parseMediaDuration({ format: {}, streams: [] }), 0);
});

test('media duration can be calculated from a fallback packet count', () => {
    assert.equal(durationFromPacketCountData({
        streams: [{ nb_read_packets: '300', avg_frame_rate: '30000/1001' }],
    }), 10.01);
    assert.equal(durationFromPacketCountData({
        streams: [{ nb_read_packets: '150', avg_frame_rate: '25/1' }],
    }), 6);
    assert.equal(durationFromPacketCountData({ streams: [] }), 0);
});

test('MPEG transport stream MIME uses the probed H.264 profile and level', () => {
    assert.equal(h264CodecString('High', 13), 'avc1.64000d');
    assert.equal(h264CodecString('Main', 31), 'avc1.4d001f');
    assert.equal(h264CodecString('Constrained Baseline', 30), 'avc1.42e01e');
    assert.equal(h264CodecString('High 10', 40), null);
});

test('MPEG transport stream preview streams original bytes through MediaSource', () => {
    const { isMpegTransportStreamItem, mpegTsMimeType } = loadPluginLogic();
    assert.equal(isMpegTransportStreamItem({ ext: 'ts' }), true);
    assert.equal(isMpegTransportStreamItem({ filePath: '/videos/input.MTS' }), true);
    assert.equal(isMpegTransportStreamItem({ ext: 'm2ts' }), true);
    assert.equal(isMpegTransportStreamItem({ ext: 'mp4' }), false);
    assert.equal(mpegTsMimeType({
        videoCodec: 'h264',
        videoProfile: 'High',
        videoLevel: 40,
        audioCodec: 'aac',
    }), 'video/mp2t; codecs="avc1.640028, mp4a.40.2"');
    assert.equal(mpegTsMimeType({
        videoCodec: 'hevc',
        videoProfile: 'Main',
        videoLevel: 40,
        audioCodec: 'aac',
    }), null);
    assert.equal(mpegTsMimeType({
        videoCodec: 'h264',
        videoProfile: 'High',
        videoLevel: 40,
        audioCodec: 'ac3',
    }), null);

    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    assert.match(source, /isMpegTransportStreamItem\(item\)/);
    assert.match(source, /MediaSource\.isTypeSupported\(mimeType\)/);
    assert.match(source, /createReadStream\(item\.filePath/);
    assert.doesNotMatch(source, /createBrowserPreview/);
});

test('MPEG transport stream reader appends original bytes and stops cleanly', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-ts-preview-'));
    const sourcePath = path.join(tempDir, 'source.ts');
    fs.writeFileSync(sourcePath, Buffer.from([0x47, 0x40, 0x00, 0x10]));

    class FakeSourceBuffer extends EventTarget {
        updating = false;
        appended = [];
        buffered = { length: 0, end: () => 0 };

        appendBuffer(buffer) {
            this.appended.push(Buffer.from(buffer));
            this.updating = true;
            setImmediate(() => {
                this.updating = false;
                this.dispatchEvent(new Event('updateend'));
            });
        }

        abort() {
            this.updating = false;
        }
    }

    let mediaSource;
    class FakeMediaSource extends EventTarget {
        static isTypeSupported() { return true; }
        readyState = 'closed';
        sourceBuffer = new FakeSourceBuffer();
        ended = deferred();

        constructor() {
            super();
            mediaSource = this;
        }

        addSourceBuffer() { return this.sourceBuffer; }
        endOfStream() {
            this.readyState = 'ended';
            this.ended.resolve();
        }
    }

    const revoked = [];
    const video = Object.assign(new EventTarget(), {
        currentTime: 0,
        loadCalls: 0,
        load() { this.loadCalls++; },
        removeAttribute(name) { if (name === 'src') delete this.src; },
    });
    const { startMpegTsPreview, stopMpegTsPreview } = loadPluginLogic({
        mediaSourceClass: FakeMediaSource,
        urlApi: {
            createObjectURL: () => 'blob:mpeg-ts-preview',
            revokeObjectURL: (url) => revoked.push(url),
        },
    });

    try {
        const state = startMpegTsPreview({ id: 'source', filePath: sourcePath }, video, {
            durationSec: 1,
            videoCodec: 'h264',
            videoProfile: 'High',
            videoLevel: 40,
            audioCodec: 'aac',
        }, assert.fail);
        mediaSource.readyState = 'open';
        mediaSource.dispatchEvent(new Event('sourceopen'));
        await mediaSource.ended.promise;

        assert.deepEqual(Buffer.concat(mediaSource.sourceBuffer.appended), fs.readFileSync(sourcePath));
        stopMpegTsPreview(state);
        assert.equal(state.readStream.destroyed, true);
        assert.deepEqual(revoked, ['blob:mpeg-ts-preview']);
        assert.equal(video.loadCalls, 1);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('custom resolution caps the longest edge and preserves aspect ratio', () => {
    assert.equal(
        customLongEdgeScaleFilter(2560),
        'scale=trunc(iw*min(1\\,2560/max(iw\\,ih))/2)*2:trunc(ih*min(1\\,2560/max(iw\\,ih))/2)*2',
    );

    const args = new FFmpegClient().buildArgs({
        format: 'mp4-h264',
        hwAccel: 'none',
        preset: 'medium',
        sizeMode: 'crf',
        crf: 23,
        resolution: 'custom',
        customLongEdge: 2560,
        audioMode: 'remove',
    }, { inputPath: 'input.mp4', outputPath: 'output.mp4' });
    assert.equal(args[args.indexOf('-vf') + 1], customLongEdgeScaleFilter(2560));
    assert.equal(shouldApplyResolutionLimit({ resolution: 'custom', customLongEdge: 2560 }, { width: 3840, height: 2160 }), true);
    assert.equal(shouldApplyResolutionLimit({ resolution: 'custom', customLongEdge: 2560 }, { width: 1440, height: 2560 }), false);
    assert.equal(shouldApplyResolutionLimit({ resolution: '1080p' }, { width: 3840, height: 2160 }), true);
    assert.equal(shouldApplyResolutionLimit({ resolution: '1080p' }, { width: 1920, height: 1080 }), false);
    assert.equal(shouldApplyResolutionLimit({ resolution: '1080p' }, { width: 1080, height: 1920 }), false);
    assert.equal(shouldApplyResolutionLimit({ resolution: '720p' }, { width: 1080, height: 1920 }), true);
});

test('rotation filters compose before resolution scaling and clear output orientation metadata', () => {
    assert.equal(rotationVideoFilter(0), null);
    assert.equal(rotationVideoFilter(90), 'transpose=clock');
    assert.equal(rotationVideoFilter('180'), 'hflip,vflip');
    assert.equal(rotationVideoFilter(270), 'transpose=cclock');
    assert.equal(buildVideoFilter({ rotation: 180, resolution: 'original' }), 'hflip,vflip');
    assert.equal(
        buildVideoFilter({ rotation: 90, resolution: '1080p' }),
        'transpose=clock,scale=if(gt(iw\\,ih)\\,-2\\,trunc(min(1080\\,iw)/2)*2):if(gt(iw\\,ih)\\,trunc(min(1080\\,ih)/2)*2\\,-2)',
    );

    const args = new FFmpegClient().buildArgs({
        format: 'mp4-h264',
        hwAccel: 'none',
        preset: 'medium',
        sizeMode: 'crf',
        crf: 23,
        rotation: 270,
        resolution: 'original',
        audioMode: 'remove',
    }, { inputPath: 'input.mp4', outputPath: 'output.mp4' });
    assert.equal(args[args.indexOf('-vf') + 1], 'transpose=cclock');
    assert.equal(args[args.indexOf('-metadata:s:v:0') + 1], 'rotate=0');
});

test('metadata rotation remux selects compatible streams and composes clockwise UI rotation', () => {
    assert.equal(metadataRotationFor(0, 90), 270);
    assert.equal(metadataRotationFor(90, 90), 0);
    assert.equal(metadataRotationFor(270, 180), 90);
    assert.equal(normalizeDisplayRotation(-90), 270);
    assert.equal(parseDisplayRotation({
        side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }],
    }), 270);

    const args = buildMetadataRotationArgs({
        inputPath: 'input.mp4',
        outputPath: 'output.mp4',
        rotation: 90,
        sourceDisplayRotation: 0,
        outputExtension: 'mp4',
        sampleStart: 4,
        sampleDurationSec: 3,
    });
    assert.equal(args[args.indexOf('-display_rotation:v:0') + 1], '270');
    assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-c')), [
        '-map', '0:V:0',
        '-map', '0:a?',
        '-map', '0:s?',
    ]);
    assert.equal(args[args.indexOf('-c') + 1], 'copy');
    assert.equal(args[args.indexOf('-ss') + 1], '4');
    assert.equal(args[args.indexOf('-t') + 1], '3');
    assert.equal(args[args.indexOf('-movflags') + 1], '+faststart');
    assert.equal(args.includes('-vf'), false);
    assert.equal(args.includes('-metadata:s:v:0'), false);
});

test('Video2X resize pass keeps its resolution cap and avoids hidden compression settings', () => {
    const settings = video2xResizeSettings({
        resolution: 'custom',
        customLongEdge: 2560,
        rotation: 90,
        sizeMode: 'target-size',
        audioMode: 'remove',
        customArgs: '-tune grain',
    });
    assert.equal(settings.resolution, 'custom');
    assert.equal(settings.customLongEdge, 2560);
    assert.equal(settings.sizeMode, 'crf');
    assert.equal(settings.audioMode, 'keep');
    assert.equal(settings.customArgs, '');
    assert.equal(settings.rotation, 90);
});

test('source preview samples are three-second lossless short-GOP clips with source audio', async () => {
    const client = new FFmpegClient();
    let captured;
    client.getPaths = async () => ({ ffmpeg: 'ffmpeg' });
    client._spawnFfmpeg = async (binary, args, options) => { captured = { binary, args, options }; };
    const result = await client.createSourcePreview({
        inputPath: 'input.mp4', durationSec: 20, sampleStart: 8.017, frameRate: 30,
        sourceAudioCodec: 'aac', sourceAudioBitrateKbps: 128,
    });
    assert.equal(captured.binary, 'ffmpeg');
    assert.equal(captured.args[captured.args.indexOf('-t') + 1], '3');
    assert.equal(captured.args[captured.args.indexOf('-crf') + 1], '0');
    assert.equal(captured.args[captured.args.indexOf('-g') + 1], '24');
    assert.equal(captured.args.includes('0:a:0?'), true);
    assert.equal(captured.args.includes('128k'), true);
    assert.equal(captured.options.durationSec, 3);
    assert.equal(result.sampleStart, 8);
    assert.equal(result.sampleDurationSec, 3);
    assert.match(result.samplePath, /eagle-compress-source-preview-.+\.mp4$/);
});

test('metadata rotation samples use stream copy and preserve the source extension', async () => {
    const client = new FFmpegClient();
    let capturedArgs;
    let result;
    client.getPaths = async () => ({ ffmpeg: 'ffmpeg' });
    client._spawnFfmpeg = async (_binary, args) => {
        capturedArgs = args;
        fs.writeFileSync(args.at(-1), 'sample');
    };

    try {
        result = await client.createMetadataRotationPreview({
            inputPath: 'input.webm',
            durationSec: 10,
            sampleStart: 4,
            frameRate: 30,
            sourceDisplayRotation: 0,
            rotation: 90,
            outputExtension: 'webm',
        });
        assert.equal(capturedArgs[capturedArgs.indexOf('-display_rotation:v:0') + 1], '270');
        assert.equal(capturedArgs[capturedArgs.indexOf('-c') + 1], 'copy');
        assert.equal(capturedArgs.includes('-vf'), false);
        assert.equal(capturedArgs.includes('-movflags'), false);
        assert.equal(result.sampleStart, 4);
        assert.equal(result.sampleDurationSec, 3);
        assert.match(result.samplePath, /eagle-compress-metadata-rotation-.+\.webm$/);
    } finally {
        if (result?.samplePath) fs.unlinkSync(result.samplePath);
    }
});

test('Video2X source samples preserve an exact Chromium frame timestamp', async () => {
    const client = new FFmpegClient();
    client.getPaths = async () => ({ ffmpeg: 'ffmpeg' });
    client._spawnFfmpeg = async () => {};

    const result = await client.extractVideoSample({
        inputPath: 'input.mp4',
        durationSec: 20,
        sampleStart: 3.005,
        frameRate: 8000 / 267,
        sampleStartIsFrameTime: true,
    });

    assert.equal(result.sampleStart, 3.005);
});

test('sample starts use the source frame at or before a non-frame-aligned request', () => {
    assert.equal(resolveSampleStart({
        sampleStart: 4.017,
        durationSec: 10,
        sampleDurationSec: 3,
        frameRate: 30,
    }), 4);
    assert.ok(Math.abs(resolveSampleStart({
        sampleStart: 4.034,
        durationSec: 10,
        sampleDurationSec: 3,
        frameRate: 30,
    }) - 121 / 30) < 1e-9);
    assert.equal(resolveSampleStart({
        sampleStart: 4.017,
        durationSec: 10,
        sampleDurationSec: 3,
        frameRate: null,
    }), 4.017);
    assert.equal(resolveSampleStart({
        sampleStart: null,
        durationSec: 10,
        sampleDurationSec: 3,
        frameRate: 30,
    }), 3);
    assert.equal(resolveSampleStart({
        sampleStart: 3.005,
        durationSec: 10,
        sampleDurationSec: 3,
        frameRate: 8000 / 267,
        sampleStartIsFrameTime: true,
    }), 3.005, 'an exact Chromium mediaTime must not be re-quantized using average FPS');
});

test('compression samples encode and report the aligned frame start', async () => {
    const client = new FFmpegClient();
    let capturedArgs;
    let result;
    client.getPaths = async () => ({ ffmpeg: 'ffmpeg' });
    client._spawnFfmpeg = async (_binary, args) => {
        capturedArgs = args;
        fs.writeFileSync(args.at(-1), 'sample');
    };

    try {
        result = await client.estimateOutputSize({
            inputPath: 'input.mp4',
            settings: {
                format: 'mp4-h264',
                hwAccel: 'none',
                preset: 'medium',
                sizeMode: 'crf',
                crf: 23,
                rotation: 90,
                resolution: 'original',
                audioMode: 'remove',
            },
            durationSec: 10,
            frameRate: 30,
            sampleStart: 4.017,
        });
        assert.equal(result.sampleStart, 4);
        assert.deepEqual(capturedArgs.filter((arg, index) => capturedArgs[index - 1] === '-ss'), ['2', '2']);
        assert.equal(capturedArgs[capturedArgs.indexOf('-vf') + 1], 'transpose=clock');
        assert.equal(capturedArgs[capturedArgs.indexOf('-metadata:s:v:0') + 1], 'rotate=0');
    } finally {
        if (result?.samplePath) fs.unlinkSync(result.samplePath);
    }
});

test('withTimeout returns completed work and bounds stalled work', async () => {
    const service = new EagleSaveService({ item: {} }, { timeoutMs: 5 });
    assert.equal(await service.withTimeout(Promise.resolve('done'), 'timeout'), 'done');
    await assert.rejects(
        service.withTimeout(new Promise(() => {}), 'timeout'),
        (error) => error.code === 'EAGLE_TIMEOUT' && error.message === 'timeout',
    );
});

test('replacement reconciliation checks the file system without querying Eagle', async () => {
    const eagle = { item: { get: async () => { throw new Error('must not query Eagle'); } } };
    const service = new EagleSaveService(eagle, {
        reconcileAttempts: 1,
        reconcileDelayMs: 0,
        statFile: async () => ({ size: 2048 }),
    });
    assert.equal(await service.verifyReplacedFile('/library/video.webm', 2048), true);
    assert.equal(await service.verifyReplacedFile('/library/video.webm', 4096), false);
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

test('replaceFile reconciles a timed-out call against the replaced file', async () => {
    const eagle = { item: {} };
    const service = new EagleSaveService(eagle, {
        timeoutMs: 5,
        reconcileAttempts: 1,
        reconcileDelayMs: 0,
        statFile: async () => ({ size: 4096 }),
    });
    const stalledItem = {
        id: 'video-1',
        filePath: '/library/video.webm',
        replaceFile: () => new Promise(() => {}),
    };
    let timeoutReported = false;
    const result = await service.replaceFile(stalledItem, '/tmp/output.mp4', 4096, {
        onTimeout: () => { timeoutReported = true; },
    });
    assert.equal(result.item, stalledItem);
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

test('media-ready cancellation scopes do not cancel background preparation', async () => {
    const { cancelPendingVideoReadyWaits, waitForPreviewVideoReady } = loadPluginLogic();
    class FakeVideo extends EventTarget {
        HAVE_FUTURE_DATA = 3;
        readyState = 0;
        seeking = false;
    }
    const playbackVideo = new FakeVideo();
    const preparationVideo = new FakeVideo();
    const playback = waitForPreviewVideoReady(playbackVideo, 'playback');
    const preparation = waitForPreviewVideoReady(preparationVideo, 'preparation');
    cancelPendingVideoReadyWaits('playback');
    await assert.rejects(playback, (error) => error.code === 'MEDIA_CANCELLED');

    preparationVideo.readyState = preparationVideo.HAVE_FUTURE_DATA;
    preparationVideo.dispatchEvent(new Event('canplay'));
    await preparation;
});

test('shutdown waiting is bounded when work does not settle', async () => {
    const { waitAtMost } = loadPluginLogic();
    const startedAt = Date.now();
    await waitAtMost(new Promise(() => {}), 5);
    assert.ok(Date.now() - startedAt < 100);
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'plugin.js'), 'utf8');
    assert.match(source, /waitAtMost\(batchPromise, BATCH_SHUTDOWN_TIMEOUT_MS\)/);
});

test('Eagle selection filtering accepts videos and rejects non-video items', () => {
    const { isVideoItem } = loadPluginLogic();
    assert.equal(isVideoItem({ type: 'video', ext: 'mp4' }), true);
    assert.equal(isVideoItem({ mimeType: 'video/webm', ext: 'webm' }), true);
    assert.equal(isVideoItem({ ext: 'MKV' }), true);
    assert.equal(isVideoItem({ filePath: '/library/clip.mov' }), true);
    assert.equal(isVideoItem({ type: 'image' }), false);
    assert.equal(isVideoItem({ ext: 'png' }), false);
});

test('temporary file deletion is awaitable and idempotent', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-compress-test-'));
    const filePath = path.join(tempDir, 'eagle-compress-output.mp4');
    fs.writeFileSync(filePath, 'temporary output');

    try {
        assert.deepEqual(await deleteFileWithRetry(filePath), { deleted: true });
        assert.equal(fs.existsSync(filePath), false);
        assert.deepEqual(await deleteFileWithRetry(filePath), { deleted: true });
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('temporary file deletion retries only transient filesystem errors', async () => {
    let transientCalls = 0;
    const waits = [];
    const transientResult = await deleteFileWithRetry('/tmp/transient.mp4', {
        attempts: 5,
        retryDelayMs: 10,
        unlink: async () => {
            transientCalls++;
            if (transientCalls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        },
        wait: async (milliseconds) => { waits.push(milliseconds); },
    });
    assert.equal(transientResult.deleted, true);
    assert.equal(transientCalls, 3);
    assert.deepEqual(waits, [10, 20]);

    let permanentCalls = 0;
    const permanentResult = await deleteFileWithRetry('/tmp/permanent.mp4', {
        attempts: 5,
        unlink: async () => {
            permanentCalls++;
            throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
        },
        wait: async () => { throw new Error('must not retry'); },
    });
    assert.equal(permanentResult.deleted, false);
    assert.equal(permanentCalls, 1);
});

test('shutdown waiting includes deletions already running in the background', async () => {
    const gate = deferred();
    const logic = loadPluginLogic({
        tempFileUtils: {
            cleanupOrphanedTempFiles,
            deleteFileWithRetry: () => gate.promise,
        },
    });
    const deletion = logic.deleteTempFile('/tmp/pending-delete.mp4');
    assert.equal(logic.getActiveTempCleanupCount(), 1);

    let finished = false;
    const waiting = logic.waitForActiveTempCleanup().then(() => { finished = true; });
    await Promise.resolve();
    assert.equal(finished, false);
    gate.resolve({ deleted: true });
    await Promise.all([deletion, waiting]);
    assert.equal(logic.getActiveTempCleanupCount(), 0);
});

test('startup cleanup removes only stale owned temp files', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-compress-test-'));
    const now = Date.now();
    const stalePath = path.join(tempDir, 'eagle-compress-old.mp4');
    const freshPath = path.join(tempDir, 'eagle-compress-fresh.mp4');
    const unrelatedPath = path.join(tempDir, 'other-app-file.tmp');
    fs.writeFileSync(stalePath, 'stale');
    fs.writeFileSync(freshPath, 'fresh');
    fs.writeFileSync(unrelatedPath, 'unrelated');
    fs.utimesSync(stalePath, new Date(now - 120_000), new Date(now - 120_000));
    fs.utimesSync(freshPath, new Date(now - 1_000), new Date(now - 1_000));

    try {
        const result = await cleanupOrphanedTempFiles({
            tempDir,
            olderThanMs: 60_000,
            now,
        });
        assert.equal(result.deleted, 1);
        assert.equal(result.failed.length, 0);
        assert.equal(fs.existsSync(stalePath), false);
        assert.equal(fs.existsSync(freshPath), true);
        assert.equal(fs.existsSync(unrelatedPath), true);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('startup cleanup bounds concurrent deletions', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-compress-test-'));
    const now = Date.now();
    for (let index = 0; index < 7; index++) {
        const filePath = path.join(tempDir, `eagle-compress-old-${index}.mp4`);
        fs.writeFileSync(filePath, 'stale');
        fs.utimesSync(filePath, new Date(now - 120_000), new Date(now - 120_000));
    }

    let active = 0;
    let maxActive = 0;
    try {
        const result = await cleanupOrphanedTempFiles({
            tempDir,
            olderThanMs: 60_000,
            now,
            concurrency: 2,
            deleteFile: async (filePath) => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise((resolve) => setTimeout(resolve, 2));
                await fs.promises.unlink(filePath);
                active--;
                return { deleted: true };
            },
        });
        assert.equal(result.deleted, 7);
        assert.equal(maxActive, 2);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('renderer scripts do not use a relative CommonJS require', () => {
    const context = {
        module: { exports: {} },
        setTimeout,
        window: {},
        require(specifier) {
            if (specifier.startsWith('.')) throw new Error(`unexpected relative require: ${specifier}`);
            return require(specifier);
        },
    };
    vm.createContext(context);
    const tempUtilsSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'temp-file-utils.js'), 'utf8');
    const ffmpegSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'ffmpeg-client.js'), 'utf8');
    vm.runInContext(tempUtilsSource, context);
    vm.runInContext(`${ffmpegSource}\n;globalThis.__ffmpegLoaded = typeof FFmpegClient === 'function';`, context);

    assert.equal(context.__ffmpegLoaded, true);
    assert.equal(typeof context.TempFileUtils?.deleteFileWithRetry, 'function');
});

function fakeVideo(overrides = {}) {
    return {
        currentTime: 0,
        duration: 0,
        muted: false,
        playbackRate: 1,
        style: {},
        ...overrides,
    };
}

class FakeMediaVideo extends EventTarget {
    HAVE_NOTHING = 0;
    HAVE_FUTURE_DATA = 3;
    readyState = 3;
    seeking = false;
    paused = true;
    ended = false;
    currentTime = 0;
    duration = 60;
    muted = false;
    playbackRate = 1;
    volume = 1;
    hidden = false;
    style = {};
    playCalls = 0;
    pauseCalls = 0;
    loadCalls = 0;

    constructor(overrides = {}) {
        super();
        Object.assign(this, overrides);
    }

    set src(value) {
        this._src = value;
        this.currentSrc = value;
    }

    get src() { return this._src || ''; }

    play() {
        this.playCalls++;
        this.paused = false;
        return Promise.resolve();
    }

    pause() {
        this.pauseCalls++;
        this.paused = true;
    }

    load() { this.loadCalls++; }

    removeAttribute(name) {
        if (name === 'src') {
            this._src = '';
            this.currentSrc = '';
        }
    }

    becomeReady() {
        this.readyState = this.HAVE_FUTURE_DATA;
        this.seeking = false;
        this.dispatchEvent(new Event('canplay'));
    }
}

test('preview starts both videos before either side can advance a frame', async () => {
    const controller = new PreviewController();
    let resultFrameCallback = null;
    const original = new FakeMediaVideo();
    const result = new FakeMediaVideo({
        requestVideoFrameCallback(callback) {
            resultFrameCallback = callback;
            return 1;
        },
        cancelVideoFrameCallback() {},
    });
    controller.setPairs([{ original, result }]);
    controller.setResultAvailable(true);

    const playing = controller.playInSync({});
    await new Promise(setImmediate);

    assert.equal(result.playCalls, 1);
    assert.equal(original.playCalls, 1, 'the original must start before the result presents its first frame');

    resultFrameCallback?.(0, { mediaTime: 1 / 30 });
    await playing;
});

test('preview timeline switches between full video and sample windows', () => {
    const { currentPreviewWindow, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo({ duration: 120 });
    const buffer = fakeVideo();
    const result = fakeVideo();
    setPreviewTestState({ primary, buffer, result });
    assert.deepEqual({ ...currentPreviewWindow() }, { start: 0, duration: 120 });

    setPreviewTestState({
        mode: 'sample',
        sample: { start: 30, duration: 6 },
        primary,
        buffer,
        result,
    });
    assert.deepEqual({ ...currentPreviewWindow() }, { start: 30, duration: 6 });
});

test('preview metadata includes dimensions, duration, codec, and actual file size', () => {
    const { metaLine } = loadPluginLogic();
    assert.equal(metaLine({
        width: 1920,
        height: 1080,
        durationSec: 3,
        videoCodec: 'h264',
        sizeBytes: 1536,
    }), '1920×1080　0:03　h264　1.5 KB');
});

test('preview primes a near-zero seek so Chromium paints the first frame', () => {
    const { primeFirstPreviewFrame } = loadPluginLogic();
    const video = fakeVideo({ duration: 60, currentTime: 0 });
    primeFirstPreviewFrame(video);
    assert.equal(video.currentTime, 0.01);

    const shortVideo = fakeVideo({ duration: 0.01, currentTime: 0 });
    primeFirstPreviewFrame(shortVideo);
    assert.equal(shortVideo.currentTime, 0.005);
});

test('preview restores its timeline position after leaving sample comparison', () => {
    const { restorePreviewTime } = loadPluginLogic();
    const video = fakeVideo({ duration: 60, currentTime: 0 });
    assert.equal(restorePreviewTime(video, 34.5), true);
    assert.equal(video.currentTime, 34.5);

    assert.equal(restorePreviewTime(video, 90), true);
    assert.equal(video.currentTime, 60);
    assert.equal(restorePreviewTime(video, null), false);
});

test('preview briefly plays muted until Chromium presents the first frame', async () => {
    const { context, presentFirstPreviewFrame, setPreviewTestState } = loadPluginLogic();
    const playButton = { dataset: {}, setAttribute() {}, title: '' };
    context.document = { getElementById: () => playButton };
    let playCalls = 0;
    const video = fakeVideo({
        muted: false,
        paused: true,
        play() {
            playCalls++;
            this.paused = false;
            return Promise.resolve();
        },
        pause() { this.paused = true; },
        requestVideoFrameCallback(callback) {
            setTimeout(callback, 0);
            return 1;
        },
        cancelVideoFrameCallback() {},
    });
    setPreviewTestState({ primary: video, buffer: fakeVideo(), result: fakeVideo() });
    await presentFirstPreviewFrame(video);
    assert.equal(playCalls, 1);
    assert.equal(video.paused, true);
    assert.equal(video.muted, false);
});

test('compression completion leaves the preview paused', () => {
    class TestResults {
        constructor() { this.result = null; }
        publish(result) { this.result = result; }
        getPending() { return this.result; }
        getResult() { return this.result; }
        getFailedTagUpdate() { return null; }
        hasActiveOperation() { return false; }
        pendingCount() { return this.result ? 1 : 0; }
        hasPending() { return !!this.result; }
    }

    const makeElement = () => ({
        classList: { remove() {}, toggle() {}, add() {} },
        dataset: {},
        disabled: false,
        hidden: false,
        querySelector: () => ({ hidden: false }),
        querySelectorAll: () => [],
        setAttribute() {},
        textContent: '',
        title: '',
        value: '0',
    });
    const elements = new Map();
    const documentMock = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, makeElement());
            return elements.get(id);
        },
        querySelectorAll: () => [],
    };
    const { showPreview, setPreviewSelectionForTest, setPreviewTestState } = loadPluginLogic({
        document: documentMock,
        ffmpegClientClass: class {
            probe() { return Promise.resolve({ durationSec: 4, sizeBytes: 100 }); }
        },
        processingResultLifecycleClass: TestResults,
    });
    const original = new FakeMediaVideo();
    setPreviewTestState({
        primary: original,
        buffer: new FakeMediaVideo(),
        result: new FakeMediaVideo(),
        resultBuffer: new FakeMediaVideo(),
    });
    const item = { id: 'completed-clip', name: 'clip', ext: 'mp4', filePath: '/videos/clip.mp4', size: 100 };
    setPreviewSelectionForTest([item], item.id);

    showPreview(item, '/tmp/completed-clip.mp4', {
        srcMeta: { sizeBytes: 100, durationSec: 4 },
        outMeta: { sizeBytes: 80, durationSec: 4 },
        tagRules: { remove: [], add: [] },
        resultLabel: '壓縮後',
        processingMode: 'compress',
        rotation: 0,
    });
    original.onloadeddata();

    assert.equal(original.playCalls, 0);
    assert.equal(original.paused, true);
});

test('preview timeline falls back to probed duration for WebM Infinity metadata', () => {
    const { currentPreviewWindow, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo({ duration: Infinity });
    setPreviewTestState({ primary, buffer: fakeVideo(), result: fakeVideo(), durationSec: 42.5 });
    assert.deepEqual({ ...currentPreviewWindow() }, { start: 0, duration: 42.5 });
});

test('sample seeking maps the original absolute time to result-relative time', () => {
    const { seekPreviewTo, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo({ currentTime: 30 });
    const buffer = fakeVideo();
    const result = fakeVideo();
    setPreviewTestState({
        mode: 'sample',
        sample: { start: 30, duration: 6 },
        resultAvailable: true,
        primary,
        buffer,
        result,
    });
    seekPreviewTo(34.5);
    assert.equal(primary.currentTime, 34.5);
    assert.equal(result.currentTime, 4.5);
});

test('paused sample comparison corrects the visible result frame below the playback drift threshold', () => {
    const {
        alignPausedPreviewFrames,
        setPresentedMediaTime,
        setPreviewTestState,
    } = loadPluginLogic();
    const primary = fakeVideo({ paused: true, seeking: false, currentTime: 3.038 });
    const result = fakeVideo({ paused: true, seeking: false, currentTime: 0.038, duration: 3 });
    setPreviewTestState({
        mode: 'sample',
        sample: { start: 3, duration: 3 },
        resultAvailable: true,
        primary,
        buffer: fakeVideo(),
        result,
    });
    setPresentedMediaTime(primary, 3);
    setPresentedMediaTime(result, 1 / 30);

    assert.equal(alignPausedPreviewFrames(), true);
    assert.equal(result.currentTime, 0);
});

test('paused timeline input seeks the result at most once after exact frame alignment', () => {
    const {
        alignPausedPreviewFrames,
        context,
        handlePreviewSeekInput,
        setPresentedMediaTime,
        setPreviewTestState,
    } = loadPluginLogic();
    let resultSeeks = 0;
    let resultTime = 0.5;
    const primary = fakeVideo({
        paused: true,
        seeking: false,
        currentTime: 3,
        duration: 6,
        requestVideoFrameCallback() {},
    });
    const result = {
        ...fakeVideo({ paused: true, seeking: false, duration: 3 }),
        get currentTime() { return resultTime; },
        set currentTime(value) { resultSeeks++; resultTime = value; },
    };
    setPreviewTestState({
        mode: 'sample',
        sample: { start: 3, duration: 3 },
        resultAvailable: true,
        primary,
        buffer: fakeVideo(),
        result,
    });
    context.document = {
        getElementById(id) {
            assert.equal(id, 'preview-seek');
            return { value: '13' };
        },
    };

    handlePreviewSeekInput();
    setPresentedMediaTime(primary, 3);
    setPresentedMediaTime(result, 1 / 30);
    alignPausedPreviewFrames();

    assert.equal(resultTime, 0);
    assert.equal(resultSeeks, 1);
});

test('comparison audio stays on the master clock while result playback speed is corrected', () => {
    const { setPreviewTestState, updatePreviewAudioSource } = loadPluginLogic();
    const primary = fakeVideo();
    const buffer = fakeVideo();
    const result = fakeVideo({ playbackRate: 1.03 });
    setPreviewTestState({ resultAvailable: true, primary, buffer, result });
    updatePreviewAudioSource();
    assert.equal(primary.muted, false);
    assert.equal(buffer.muted, false);
    assert.equal(result.muted, true);

    updatePreviewAudioSource();
    assert.equal(primary.muted, false);
    assert.equal(buffer.muted, false);
    assert.equal(result.muted, true);
});

test('preview media cleanup releases both active and buffered pairs', () => {
    const { context, releasePreviewMediaSources, setPreviewTestState } = loadPluginLogic();
    context.document = { getElementById: () => ({ dataset: {}, setAttribute() {}, title: '' }) };
    const videos = Array.from({ length: 4 }, () => fakeVideo({
        paused: false,
        removeCalls: 0,
        loadCalls: 0,
        pause() { this.paused = true; },
        removeAttribute(name) { if (name === 'src') this.removeCalls++; },
        load() { this.loadCalls++; },
    }));
    setPreviewTestState({
        primary: videos[0],
        buffer: videos[1],
        result: videos[2],
        resultBuffer: videos[3],
    });
    releasePreviewMediaSources();
    videos.forEach((video) => {
        assert.equal(video.paused, true);
        assert.equal(video.removeCalls, 1);
        assert.equal(video.loadCalls, 1);
    });
});

test('sample comparison loads the short source proxy into the original pane', () => {
    const { context, enterSamplePreview, setPreviewTestState } = loadPluginLogic();
    const elements = new Map();
    const element = (id) => {
        if (!elements.has(id)) elements.set(id, {
            classList: { toggle() {} },
            dataset: {},
            disabled: false,
            hidden: false,
            setAttribute() {},
            textContent: '',
            title: '',
            value: 'compress',
        });
        return elements.get(id);
    };
    context.document = { getElementById: element };
    const primary = new FakeMediaVideo({ currentTime: 30 });
    const buffer = new FakeMediaVideo();
    const result = new FakeMediaVideo();
    const resultBuffer = new FakeMediaVideo();
    setPreviewTestState({
        sample: {
            path: '/tmp/result-sample.mp4',
            sourcePreviewPath: '/tmp/source-preview.mp4',
            start: 30,
            duration: 3,
            sourceExt: 'mp4',
        },
        primary,
        buffer,
        result,
        resultBuffer,
    });

    enterSamplePreview();

    assert.match(primary.src, /source-preview\.mp4$/);
    assert.match(result.src, /result-sample\.mp4$/);
    assert.equal(primary.currentTime, 0);
    assert.equal(result.currentTime, 0);
});

test('discarding a sample cleans both comparison clips', async () => {
    const deleted = [];
    const { discardCurrentSample, setPreviewTestState } = loadPluginLogic({
        tempFileUtils: {
            cleanupOrphanedTempFiles,
            async deleteFileWithRetry(filePath) { deleted.push(filePath); },
        },
    });
    setPreviewTestState({
        sample: {
            path: '/tmp/result-sample.mp4',
            sourcePreviewPath: '/tmp/source-preview.mp4',
            start: 30,
            duration: 3,
        },
        primary: fakeVideo(),
        buffer: fakeVideo(),
        result: fakeVideo(),
    });

    await discardCurrentSample();

    assert.deepEqual(deleted.sort(), ['/tmp/result-sample.mp4', '/tmp/source-preview.mp4']);
});

test('preview pairs switch original and result buffers atomically', () => {
    const { activatePreviewPair, activePreviewPair, getPreviewPairs, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo({ hidden: false });
    const buffer = fakeVideo({ hidden: true });
    const result = fakeVideo({ hidden: false });
    const resultBuffer = fakeVideo({ hidden: true });
    setPreviewTestState({ primary, buffer, result, resultBuffer });
    activatePreviewPair(getPreviewPairs()[1]);
    assert.equal(activePreviewPair().original, buffer);
    assert.equal(activePreviewPair().result, resultBuffer);
    assert.equal(primary.hidden, true);
    assert.equal(result.hidden, true);
    assert.equal(buffer.hidden, false);
    assert.equal(resultBuffer.hidden, false);
});

test('sample preparation supports consecutive A-B-A pair swaps', async () => {
    const {
        activatePreviewPair,
        getPreviewPairs,
        getSampleLoopState,
        prepareSampleLoopPair,
        setPreviewTestState,
        takePreparedSamplePair,
    } = loadPluginLogic();
    const primary = new FakeMediaVideo({ currentSrc: 'file:///original.mp4', _src: 'file:///original.mp4' });
    const buffer = new FakeMediaVideo();
    const result = new FakeMediaVideo({ currentSrc: 'file:///sample.mp4', _src: 'file:///sample.mp4' });
    const resultBuffer = new FakeMediaVideo();
    const sample = { path: '/tmp/sample.mp4', start: 30, duration: 6, sourceExt: 'mp4' };
    setPreviewTestState({ mode: 'sample', sample, resultAvailable: true, primary, buffer, result, resultBuffer });

    assert.equal(await prepareSampleLoopPair(), true);
    const pairB = takePreparedSamplePair();
    assert.equal(pairB, getPreviewPairs()[1]);
    activatePreviewPair(pairB);
    assert.equal(getSampleLoopState().activePreviewPairIndex, 1);

    assert.equal(await prepareSampleLoopPair(), true);
    const pairA = takePreparedSamplePair();
    assert.equal(pairA, getPreviewPairs()[0]);
    activatePreviewPair(pairA);
    assert.equal(getSampleLoopState().activePreviewPairIndex, 0);
});

test('stale sample preparation cannot publish a prepared pair', async () => {
    const {
        getSampleLoopState,
        invalidateSamplePreparation,
        prepareSampleLoopPair,
        setPreviewTestState,
        takePreparedSamplePair,
    } = loadPluginLogic();
    const primary = new FakeMediaVideo({ currentSrc: 'file:///original.mp4', _src: 'file:///original.mp4' });
    const buffer = new FakeMediaVideo({ readyState: 0 });
    const result = new FakeMediaVideo();
    const resultBuffer = new FakeMediaVideo({ readyState: 0 });
    setPreviewTestState({
        mode: 'sample',
        sample: { path: '/tmp/sample.mp4', start: 30, duration: 6, sourceExt: 'mp4' },
        resultAvailable: true,
        primary,
        buffer,
        result,
        resultBuffer,
    });

    const pending = prepareSampleLoopPair();
    invalidateSamplePreparation();
    buffer.becomeReady();
    resultBuffer.becomeReady();
    assert.equal(await pending, false);
    assert.equal(getSampleLoopState().hasPreparedSamplePair, false);
    assert.equal(takePreparedSamplePair(), null);
});

test('sample loop fallback seeks in place and preserves playback', async () => {
    const {
        context,
        getSampleLoopState,
        loopSamplePreview,
        setPreviewTestState,
    } = loadPluginLogic();
    const playButton = { dataset: {}, setAttribute() {}, title: '' };
    context.document = { getElementById: () => playButton };

    const primary = new FakeMediaVideo({
        paused: false,
        currentTime: 36,
        currentSrc: 'file:///original.mp4',
        _src: 'file:///original.mp4',
    });
    const buffer = new FakeMediaVideo();
    const result = new FakeMediaVideo({ currentTime: 6, currentSrc: 'file:///sample.mp4', _src: 'file:///sample.mp4' });
    const resultBuffer = new FakeMediaVideo();
    setPreviewTestState({
        mode: 'sample',
        sample: { path: '/tmp/sample.mp4', start: 30, duration: 6, sourceExt: 'webm' },
        resultAvailable: true,
        primary,
        buffer,
        result,
        resultBuffer,
    });
    // WebM deliberately exercises the in-place fallback without background double-loading.
    await loopSamplePreview();
    assert.equal(getSampleLoopState().activePreviewPairIndex, 0);
    assert.equal(primary.currentTime, 30);
    assert.equal(result.currentTime, 0);
    assert.equal(primary.paused, false);
    assert.equal(result.paused, false);
});

test('sample loop resumes after Chromium marks a naturally ended source as paused', async () => {
    const controller = new PreviewController();
    const original = new FakeMediaVideo();
    const result = new FakeMediaVideo();
    controller.setPairs([{ original, result }]);
    controller.setSample({
        start: 30,
        duration: 3,
        sourcePreviewPath: '/tmp/source-preview.mp4',
    });
    controller.enterSampleMode();
    await controller.playInSync({});

    // The HTML media algorithm sets paused=true before dispatching ended.
    original.currentTime = 3;
    original.paused = true;
    original.ended = true;
    result.currentTime = 3;
    result.paused = true;
    result.ended = true;
    let resumeCalls = 0;

    await controller.loopSample({
        activeOriginal: original,
        pause: () => {
            controller.invalidatePlayRequest();
            controller.cancelReadyWaits('playback');
            controller.cancelReadyWaits('resync');
            controller.pause();
        },
        activatePair() {},
        seek: (seconds) => controller.seek(seconds),
        play: () => {
            resumeCalls++;
            return controller.playInSync({});
        },
        prepareNext() {},
    });

    assert.equal(resumeCalls, 1);
    assert.equal(original.paused, false);
    assert.equal(result.paused, false);
});

test('full preview loops from the beginning and keeps both videos playing', async () => {
    const { context, loopFullPreview, setPreviewTestState } = loadPluginLogic();
    context.document = { getElementById: () => ({ dataset: {}, setAttribute() {}, title: '' }) };
    const primary = new FakeMediaVideo({ paused: true, currentTime: 60 });
    const result = new FakeMediaVideo({ paused: true, currentTime: 60 });
    setPreviewTestState({
        resultAvailable: true,
        primary,
        buffer: new FakeMediaVideo(),
        result,
        resultBuffer: new FakeMediaVideo(),
    });

    await loopFullPreview();
    assert.equal(primary.currentTime, 0);
    assert.equal(result.currentTime, 0);
    assert.equal(primary.paused, false);
    assert.equal(result.paused, false);
});

test('sample loop activates a prepared pair and resumes both videos', async () => {
    const {
        context,
        getSampleLoopState,
        loopSamplePreview,
        prepareSampleLoopPair,
        setPreviewTestState,
    } = loadPluginLogic();
    context.document = { getElementById: () => ({ dataset: {}, setAttribute() {}, title: '' }) };
    const primary = new FakeMediaVideo({ currentSrc: 'file:///original.mp4', _src: 'file:///original.mp4' });
    const buffer = new FakeMediaVideo();
    const result = new FakeMediaVideo({ currentSrc: 'file:///sample.mp4', _src: 'file:///sample.mp4' });
    const resultBuffer = new FakeMediaVideo();
    setPreviewTestState({
        mode: 'sample',
        sample: { path: '/tmp/sample.mp4', start: 30, duration: 6, sourceExt: 'mp4' },
        resultAvailable: true,
        primary,
        buffer,
        result,
        resultBuffer,
    });
    assert.equal(await prepareSampleLoopPair(), true);
    primary.currentTime = 36;
    primary.paused = false;
    result.currentTime = 6;
    result.paused = false;

    await loopSamplePreview();
    assert.equal(getSampleLoopState().activePreviewPairIndex, 1);
    assert.equal(buffer.currentTime, 30);
    assert.equal(resultBuffer.currentTime, 0);
    assert.equal(buffer.paused, false);
    assert.equal(resultBuffer.paused, false);
});

test('preview drift correction ignores subframe jitter and closes one-frame drift within a short sample', () => {
    const { previewDriftPlaybackRate } = loadPluginLogic();
    assert.equal(previewDriftPlaybackRate(0.005), 1);
    assert.equal(previewDriftPlaybackRate(0.02), 1.02);
    assert.equal(previewDriftPlaybackRate(0.1), 1.05);
    assert.equal(previewDriftPlaybackRate(1), 1.05);
    assert.equal(previewDriftPlaybackRate(-1), 0.95);

    let drift = 1 / 30;
    for (let frame = 0; frame < 60; frame++) {
        drift -= (previewDriftPlaybackRate(drift) - 1) / 60;
    }
    assert.ok(Math.abs(drift) < 1 / 60, `one-frame drift remained ${drift}s after one second`);
});

test('preview rotation applies to both original and result video pairs', () => {
    const { setPreviewRotation, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo();
    const buffer = fakeVideo();
    const result = fakeVideo();
    const resultBuffer = fakeVideo();
    setPreviewTestState({ primary, buffer, result, resultBuffer });

    setPreviewRotation(90);
    for (const video of [primary, buffer, result, resultBuffer]) {
        assert.equal(video.style.transform, 'translate(0px, 0px) rotate(90deg) scale(1)');
    }
});

test('sample preview does not rotate an already rotated result a second time', () => {
    const { setPreviewRotation, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo();
    const buffer = fakeVideo();
    const result = fakeVideo();
    const resultBuffer = fakeVideo();
    setPreviewTestState({
        mode: 'sample',
        sample: { path: '/tmp/sample.mp4', rotation: 90 },
        resultAvailable: true,
        primary,
        buffer,
        result,
        resultBuffer,
    });

    setPreviewRotation(90);
    assert.match(primary.style.transform, /rotate\(90deg\)/);
    assert.match(result.style.transform, /rotate\(0deg\)/);
    assert.match(resultBuffer.style.transform, /rotate\(0deg\)/);
});

test('preview fit accounts for quarter-turn dimensions on both comparison sides', () => {
    const { setPreviewRotation, setPreviewTestState } = loadPluginLogic();
    const pane = { clientWidth: 400, clientHeight: 300 };
    const primary = fakeVideo({ videoWidth: 1920, videoHeight: 1080, parentElement: pane });
    const buffer = fakeVideo();
    const result = fakeVideo({ videoWidth: 1080, videoHeight: 1920, parentElement: pane });
    const resultBuffer = fakeVideo();
    setPreviewTestState({
        mode: 'sample',
        sample: { path: '/tmp/sample.mp4', rotation: 90 },
        resultAvailable: true,
        primary,
        buffer,
        result,
        resultBuffer,
    });

    setPreviewRotation(90);
    assert.equal(primary.style.width, '300px');
    assert.equal(primary.style.height, '168.75px');
    assert.equal(result.style.width, '168.75px');
    assert.equal(result.style.height, '300px');
});

test('a downscaled portrait result is displayed at the same size as its original', () => {
    const { setPreviewRotation, setPreviewTestState } = loadPluginLogic();
    const pane = { clientWidth: 600, clientHeight: 900 };
    const primary = fakeVideo({ videoWidth: 1080, videoHeight: 1920, parentElement: pane });
    const result = fakeVideo({ videoWidth: 404, videoHeight: 720, parentElement: pane });
    setPreviewTestState({ primary, buffer: fakeVideo(), result, resultAvailable: true });

    setPreviewRotation(0);
    assert.equal(primary.style.height, '900px');
    assert.equal(result.style.height, '900px');
});

test('preview zoom preserves a dragged focal point and recenters at minimum', () => {
    const { getPreviewZoom, setPreviewTestState, zoomPreviewBy } = loadPluginLogic();
    const primary = fakeVideo();
    const buffer = fakeVideo();
    const result = fakeVideo();
    setPreviewTestState({
        primary,
        buffer,
        result,
        zoom: { scale: 2, tx: 100, ty: -50 },
    });
    zoomPreviewBy(1.5);
    let zoom = getPreviewZoom();
    assert.equal(zoom.scale, 3);
    assert.equal(zoom.tx, 150);
    assert.equal(zoom.ty, -75);
    zoomPreviewBy(10);
    zoom = getPreviewZoom();
    assert.equal(zoom.scale, 12);
    zoomPreviewBy(0.01);
    zoom = getPreviewZoom();
    assert.equal(zoom.scale, 1);
    assert.equal(zoom.tx, 0);
    assert.equal(zoom.ty, 0);
});

test('preview wheel zoom follows the pointer within its pane', () => {
    const { handlePreviewWheel, getPreviewZoom, setPreviewTestState } = loadPluginLogic();
    const primary = fakeVideo();
    const buffer = fakeVideo();
    const result = fakeVideo();
    const pane = {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 300 }),
    };
    const viewport = {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
    setPreviewTestState({ primary, buffer, result });

    let prevented = false;
    handlePreviewWheel({
        clientX: 600,
        clientY: 100,
        currentTarget: viewport,
        deltaY: -1,
        preventDefault() { prevented = true; },
        target: { closest: () => pane },
    });

    const zoom = getPreviewZoom();
    assert.equal(prevented, true);
    assert.equal(zoom.scale, 1.35);
    assert.equal(zoom.tx, -70);
    assert.equal(zoom.ty, 17.5);
});

test('sample loop ignores stale ended events after seeking back to the start', () => {
    const { shouldLoopSampleResult } = loadPluginLogic();
    assert.equal(shouldLoopSampleResult({ duration: 6, currentTime: 0, ended: false }), false);
    assert.equal(shouldLoopSampleResult({ duration: 6, currentTime: 5.97, ended: false }), true);
    assert.equal(shouldLoopSampleResult({ duration: 6, currentTime: 6, ended: true }), true);
});

test('sample loop avoids double-loading WebM sources', () => {
    const { shouldUseSampleLoopBuffer } = loadPluginLogic();
    assert.equal(shouldUseSampleLoopBuffer({ sourceExt: 'webm' }), false);
    assert.equal(shouldUseSampleLoopBuffer({ sourceExt: 'WEBM' }), false);
    assert.equal(shouldUseSampleLoopBuffer({ sourceExt: 'mp4' }), true);
});
