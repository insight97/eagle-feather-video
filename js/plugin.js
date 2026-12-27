(() => {
const STORAGE_KEY_LEFT_WIDTH = 'video-compressor:leftWidth';
const STORAGE_KEY_RIGHT_WIDTH = 'video-compressor:rightWidth';
const STORAGE_KEY_SETTINGS = 'video-compressor:settings';
const STORAGE_KEY_PREVIEW_LAYOUT = 'video-compressor:previewLayout';
const TEMP_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BATCH_SHUTDOWN_TIMEOUT_MS = 5000;
const VIDEO_EXTENSIONS = new Set([
    '3g2', '3gp', 'asf', 'avi', 'divx', 'f4v', 'flv', 'm2ts', 'm2v', 'm4v',
    'mkv', 'mov', 'mp4', 'mpe', 'mpeg', 'mpg', 'mts', 'mxf', 'ogm', 'ogv',
    'qt', 'r3d', 'rm', 'rmvb', 'ts', 'vob', 'webm', 'wmv',
]);
const MPEG_TRANSPORT_STREAM_EXTENSIONS = new Set(['ts', 'mts', 'm2ts']);
const MPEG_TS_CHUNK_BYTES = 512 * 1024;
const MPEG_TS_MAX_BUFFER_AHEAD_SEC = 15;

// Keep receiver-sensitive browser host methods behind one local adapter.
// Some Eagle Chromium versions reject detached native methods with
// "Illegal invocation", even when modern standalone Chromium accepts them.
const BrowserScheduler = Object.freeze({
    requestFrame(callback) {
        return window.requestAnimationFrame(callback);
    },
    cancelFrame(frameId) {
        window.cancelAnimationFrame(frameId);
    },
});

const ffmpegClient = new FFmpegClient();
const video2xClient = FEATURES.video2xUpscale ? new Video2XClient() : null;
const ncnnClient = FEATURES.realEsrganNcnnUpscale ? new RealEsrganNcnnClient() : null;
const eagleSaveService = new EagleSaveService(eagle);
const activeTempCleanupPromises = new Set();

let ffmpegReady = false;
let video2xReady = false;
let video2xCapabilities = null;
let ncnnReady = false;
let ncnnCapabilities = null;
let ncnnInstalling = false;
let activeNcnnInstallPromise = null;
// Processing modes typically want different completion tags (e.g. "已壓縮"
// vs "已放大"), so the remove/add-tag inputs are kept per mode instead of
// one value shared across all modes.
let tagFieldsByMode = {};
let activeProcessingMode = 'compress';
let selectedItems = [];
let currentEstimateAbortController = null;
let activeEstimatePromise = null;
let bulkActionInProgress = false;
let probeCache = new Map(); // itemId -> Promise<srcMeta>, memoized ffprobe of the *original* file
let activeMpegTsPreview = null;
let estimateResults = new Map(); // itemId -> latest size-estimate status/result text
let itemRows = new Map(); // itemId -> <li> element, grown via appendItemRows() as new items are queued
let selectedForBulk = new Set(); // itemIds selected via click/ctrl+click/shift+click
let selectionAnchorId = null; // last non-shift click, range base for shift+click
let activeItemId = null;
const previewController = new PreviewController();
let previewVideoOriginal = null;
let previewVideoResult = null;
let previewSeeking = false; // true while the user is dragging the shared seek bar, so timeupdate doesn't fight the drag
let previewFramePriming = false;
let previewRotation = 0;
let previewOutputRotation = 0;
const compressionScheduler = new CompressionScheduler({
    runJob: ({ item, settings }, signal) => processOneItem(item, settings, signal),
    onJobQueued: ({ item }) => {
        setItemSizeChange(item.id);
        setItemStatus(item.id, '排隊中...');
    },
    onJobCancelled: ({ item }) => setItemStatus(item.id, '已取消，可調整參數後重新壓縮', 'error'),
    onStateChange: () => updateStartButtonState(),
    onSessionStart: () => {
        document.getElementById('total-savings-result').hidden = true;
        setBatchRunningUI(true);
    },
    onSessionFinish: ({ cancelled }) => {
        setBatchRunningUI(false);
        if (!cancelled) showTotalSavingsSummary();
    },
});

function fileUrlFor(localPath) {
    return require('url').pathToFileURL(localPath).href;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function isAiProcessingMode(mode) {
    return mode === 'video2x' || mode === 'realesrgan-ncnn';
}

function isMetadataRotationMode(mode) {
    return mode === 'rotate-metadata';
}

function trackTempCleanup(promise) {
    const tracked = Promise.resolve(promise).catch((error) => ({ deleted: false, error }));
    activeTempCleanupPromises.add(tracked);
    tracked.then(
        () => activeTempCleanupPromises.delete(tracked),
        () => activeTempCleanupPromises.delete(tracked),
    );
    return tracked;
}

async function waitForActiveTempCleanup() {
    while (activeTempCleanupPromises.size > 0) {
        await Promise.all(Array.from(activeTempCleanupPromises));
    }
}

function deleteTempFile(path) {
    const deleter = globalThis.TempFileUtils?.deleteFileWithRetry;
    return typeof deleter === 'function'
        ? trackTempCleanup(deleter(path))
        : Promise.resolve({ deleted: false, skipped: true });
}

const videoProcessing = new VideoProcessing({
    ffmpeg: ffmpegClient,
    video2x: video2xClient,
    ncnn: ncnnClient,
    tempFiles: { deleteFile: deleteTempFile },
});

const processingResults = new ProcessingResultLifecycle({
    saveAdapter: eagleSaveService,
    tempFiles: { deleteFile: deleteTempFile },
});

async function cleanupOrphanedTempFilesAtStartup() {
    const cleaner = globalThis.TempFileUtils?.cleanupOrphanedTempFiles;
    if (typeof cleaner !== 'function') return null;

    return trackTempCleanup((async () => {
        try {
            const result = await cleaner({ olderThanMs: TEMP_ORPHAN_MAX_AGE_MS });
            if (result.deleted > 0) log(`啟動時清理 ${result.deleted} 個舊暫存檔`);
            if (result.failed.length > 0) {
                log(`有 ${result.failed.length} 個舊暫存檔無法清理，將稍後重試`);
            }
            return result;
        } catch (err) {
            log(`舊暫存檔清理失敗: ${err.message}`);
            return null;
        }
    })());
}

function getItemRow(itemId) {
    return itemRows.get(itemId);
}

// Shared post-resolution cleanup for a row that just left the "pending
// review" state, whether the item was saved or discarded.
function clearItemReadyState(itemId) {
    getItemRow(itemId)?.classList.remove('ready');
    selectedForBulk.delete(itemId);
}

function toggleBulkSelection(itemId) {
    if (selectedForBulk.has(itemId)) selectedForBulk.delete(itemId);
    else selectedForBulk.add(itemId);
}

// Selects every row between anchorId and targetId (inclusive), in list order.
function selectRange(anchorId, targetId) {
    const ids = Array.from(itemRows.keys());
    const start = ids.indexOf(anchorId);
    const end = ids.indexOf(targetId);
    if (start === -1 || end === -1) return;
    const [lo, hi] = start <= end ? [start, end] : [end, start];
    selectedForBulk = new Set(ids.slice(lo, hi + 1));
}

// Shared "mousedown on startEl, track until mouseup" wiring used by panel
// resizing and marquee-select -- they only differ in what happens at each
// step, not in how the drag itself is tracked.
function trackDrag(startEl, { shouldStart, onStart, onMove, onEnd }) {
    let dragging = false;
    startEl.addEventListener('mousedown', (event) => {
        if (shouldStart && !shouldStart(event)) return;
        dragging = true;
        onStart?.(event);
        event.preventDefault();
    });
    window.addEventListener('mousemove', (event) => {
        if (dragging) onMove(event);
    });
    window.addEventListener('mouseup', (event) => {
        if (!dragging) return;
        dragging = false;
        onEnd?.(event);
    });
}

// Click-and-drag a rectangle over empty space in the panel to select every
// row it overlaps. Holding Ctrl/Cmd/Shift when the drag starts adds to the
// current selection instead of replacing it. A drag-free click on empty
// space clears the selection (dragThreshold distinguishes a real drag from a
// stray click).
function setupMarqueeSelect(panelEl, marqueeEl) {
    const dragThreshold = 3;
    let draggedEnough = false;
    let startX = 0;
    let startY = 0;
    let baseSelection = new Set();
    let rowRects = new Map(); // itemId -> DOMRect, snapshotted once per drag (rows don't move mid-drag)
    let suppressNextClick = false;

    const setMarqueeRect = (x1, y1, x2, y2) => {
        const left = Math.min(x1, x2);
        const top = Math.min(y1, y2);
        marqueeEl.style.left = `${left}px`;
        marqueeEl.style.top = `${top}px`;
        marqueeEl.style.width = `${Math.abs(x2 - x1)}px`;
        marqueeEl.style.height = `${Math.abs(y2 - y1)}px`;
        return { left, top, right: left + Math.abs(x2 - x1), bottom: top + Math.abs(y2 - y1) };
    };

    trackDrag(panelEl, {
        shouldStart: (event) => event.button === 0
            && !event.target.closest('li, button, input, summary, #selection-help-popover'),
        onStart: (event) => {
            document.getElementById('item-list').focus();
            draggedEnough = false;
            startX = event.clientX;
            startY = event.clientY;
            baseSelection = event.ctrlKey || event.metaKey || event.shiftKey ? new Set(selectedForBulk) : new Set();
            rowRects = new Map();
            itemRows.forEach((li, id) => rowRects.set(id, li.getBoundingClientRect()));
        },
        onMove: (event) => {
            if (!draggedEnough) {
                if (Math.abs(event.clientX - startX) < dragThreshold && Math.abs(event.clientY - startY) < dragThreshold) return;
                draggedEnough = true;
                marqueeEl.hidden = false;
            }

            const rect = setMarqueeRect(startX, startY, event.clientX, event.clientY);
            const next = new Set(baseSelection);
            rowRects.forEach((r, id) => {
                const overlaps = r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top;
                if (overlaps) next.add(id);
            });
            selectedForBulk = next;
            updateBatchActionsVisibility();
        },
        onEnd: () => {
            marqueeEl.hidden = true;
            suppressNextClick = draggedEnough;
            if (!draggedEnough) {
                selectedForBulk = new Set(); // plain click on empty list space clears the selection
                updateBatchActionsVisibility();
            }
        },
    });

    // A drag can still emit a click on mouseup. Swallow that synthetic click
    // so the rectangle selection is not replaced by a single-item selection.
    panelEl.addEventListener('click', (event) => {
        if (!suppressNextClick) return;
        suppressNextClick = false;
        event.preventDefault();
        event.stopPropagation();
    }, true);
}

async function clearAllTempPreviews() {
    await processingResults.clearResults();
    updateBatchActionsVisibility();
}

function setBatchButtonsDisabled(disabled) {
    document.getElementById('batch-new').disabled = disabled;
    document.getElementById('batch-replace').disabled = disabled;
    document.getElementById('batch-discard').disabled = disabled;
}

function updateBatchActionsVisibility() {
    const bar = document.getElementById('batch-actions');
    const pendingCount = processingResults.pendingCount();
    bar.hidden = pendingCount === 0;
    document.getElementById('pending-count').textContent = pendingCount;

    itemRows.forEach((li, id) => li.classList.toggle('bulk-selected', selectedForBulk.has(id)));

    const actionableCount = Array.from(selectedForBulk)
        .filter((id) => processingResults.hasPending(id) && !processingResults.hasActiveOperation(id)).length;
    document.getElementById('selected-count').textContent = actionableCount;
    setBatchButtonsDisabled(bulkActionInProgress || actionableCount === 0);

    const totalRows = itemRows.size;
    const allSelected = totalRows > 0 && selectedForBulk.size === totalRows;
    document.getElementById('select-all-button').textContent = allSelected ? '取消全選' : '全選';
    updateStartButtonState();
}

// Applies mode ('new' | 'replace' | 'discard') to whichever selected rows
// currently have a pending result -- unselected or already-resolved rows
// are simply skipped. Eagle serializes library writes and thumbnail work
// internally; issuing many replaceFile calls at once can leave some promises
// waiting on thumbnail generation after their files were already replaced.
// Save one item at a time so Eagle's queue can settle between operations.
async function applyBulkAction(mode) {
    if (bulkActionInProgress) return;
    const itemIds = Array.from(selectedForBulk)
        .filter((id) => processingResults.hasPending(id) && !processingResults.hasActiveOperation(id));
    bulkActionInProgress = true;
    updateBatchActionsVisibility();
    try {
        if (mode === 'discard') itemIds.forEach(handleDiscardClick);
        else {
            for (const itemId of itemIds) await confirmSave(itemId, mode);
        }
    } finally {
        bulkActionInProgress = false;
        updateBatchActionsVisibility(); // re-derives disabled state from what's left
    }
}

function log(message) {
    const el = document.getElementById('log');
    const time = new Date().toLocaleTimeString();
    el.textContent += `[${time}] ${message}\n`;
    el.scrollTop = el.scrollHeight;
}

function setFfmpegStatus(ok, message) {
    const dot = document.getElementById('status-dot');
    dot.classList.remove('status-ok', 'status-bad', 'status-unknown');
    dot.classList.add(ok === true ? 'status-ok' : ok === false ? 'status-bad' : 'status-unknown');
    document.getElementById('ffmpeg-message').textContent = message || '';
}

function setItemStatus(itemId, text, kind) {
    const row = getItemRow(itemId)?.querySelector('.item-status');
    if (!row) return;
    const statusText = row.querySelector('.item-status-text') || row;
    statusText.textContent = text;
    row.className = `item-status ${kind || ''}`.trim();
}

function itemSizeChangeLabel(before, after) {
    const originalSize = Number(before);
    const outputSize = Number(after);
    const sizeChange = calculateSizeChange(originalSize, outputSize);
    if (!sizeChange || sizeChange.difference === 0) return null;
    return {
        text: `${sizeChange.isLarger ? '+' : '−'}${sizeChange.percent.toFixed(1)}%`,
        className: sizeChange.isLarger ? 'larger' : 'smaller',
        title: `${sizeChange.isLarger ? '增加' : '減少'} ${sizeChange.percent.toFixed(1)}%`,
    };
}

function setItemSizeChange(itemId, before, after) {
    const badge = getItemRow(itemId)?.querySelector('.item-size-change');
    if (!badge) return;
    const label = itemSizeChangeLabel(before, after);
    badge.hidden = !label;
    badge.classList.remove('larger', 'smaller');
    badge.textContent = label?.text || '';
    if (label) {
        badge.classList.add(label.className);
        badge.title = label.title;
    } else {
        badge.removeAttribute('title');
    }
}

function video2xProgressText(prefix, { percent, fps, remaining, phase }) {
    if (phase === 'software-decode-retry') return 'CUDA 解碼不可用，改用軟體解碼重試...';
    let text = `${prefix} ${percent.toFixed(0)}%`;
    if (Number.isFinite(fps)) text += ` · ${fps.toFixed(2)} FPS`;
    if (remaining) text += ` · 剩餘 ${remaining}`;
    return text;
}

async function checkFfmpeg() {
    setFfmpegStatus(null, '檢查 FFmpeg 中...');
    const installButton = document.getElementById('install-ffmpeg');
    try {
        ffmpegReady = await ffmpegClient.isInstalled();
    } catch (err) {
        ffmpegReady = false;
    }

    if (ffmpegReady) {
        setFfmpegStatus(true, 'FFmpeg 已安裝');
        installButton.hidden = true;
    } else {
        setFfmpegStatus(false, '尚未安裝 FFmpeg，需要安裝才能壓縮影片');
        installButton.hidden = false;
    }
    updateStartButtonState();
}

async function checkVideo2X() {
    if (!FEATURES.video2xUpscale || !video2xClient) return;
    const status = document.getElementById('video2x-status');
    status.textContent = '檢查 Video2X、模型與 Vulkan GPU 中...';
    video2xCapabilities = await video2xClient.probeCapabilities();
    video2xReady = video2xCapabilities.ready;
    if (video2xReady) {
        const installedModelCount = Object.values(video2xCapabilities.models)
            .filter((scales) => scales.length > 0).length;
        const device = video2xCapabilities.devices[0];
        const decodeStatus = /nvidia/i.test(device.name) ? ' · CUDA 解碼' : '';
        status.textContent = `✓ Video2X ${video2xCapabilities.version} · ${device.name}${decodeStatus} · ${installedModelCount} 個模型可用`;
        status.title = '';
    } else {
        status.textContent = `✕ ${video2xCapabilities.errors.join('；')}`;
        status.title = '一般 FFmpeg 壓縮仍可使用';
    }
    status.classList.toggle('unavailable', !video2xReady);
    updateVideo2XModelOptions();
    updateStartButtonState();
}

async function checkNcnn() {
    if (!FEATURES.realEsrganNcnnUpscale || !ncnnClient) return;
    const status = document.getElementById('ncnn-status');
    status.textContent = '檢查 Real-ESRGAN NCNN 與模型中...';
    ncnnCapabilities = await ncnnClient.probeCapabilities();
    ncnnReady = ncnnCapabilities.ready;
    if (ncnnReady) {
        status.textContent = '✓ Real-ESRGAN NCNN · Photo-Small-W2xEX 2× 可用';
        status.title = '';
    } else {
        status.textContent = `✕ ${ncnnCapabilities.errors.join('；')}`;
        status.title = '請安裝至 %LOCALAPPDATA%\\Programs\\realesrgan-ncnn-vulkan，並將模型放入 models 資料夾';
    }
    status.classList.toggle('unavailable', !ncnnReady);
    const installButton = document.getElementById('install-ncnn');
    const ncnnMode = document.getElementById('processing-mode-select')?.value === 'realesrgan-ncnn';
    installButton.hidden = ncnnReady || !ncnnMode || !ncnnClient.executablePath;
    installButton.disabled = ncnnInstalling;
    if (!ncnnInstalling) installButton.textContent = '下載並安裝 NCNN';
    if (ncnnMode) updateNcnnScaleOptions();
    updateStartButtonState();
}

async function installNcnn() {
    if (!ncnnClient || ncnnInstalling) return;
    const status = document.getElementById('ncnn-status');
    const installButton = document.getElementById('install-ncnn');
    ncnnInstalling = true;
    ncnnReady = false;
    installButton.disabled = true;
    status.classList.remove('unavailable');
    updateStartButtonState();
    let installError = null;
    try {
        await ncnnClient.install({
            onProgress: ({ phase, percent }) => {
                const rounded = Math.round(percent || 0);
                status.textContent = `${phase} ${rounded}%`;
                installButton.textContent = `安裝中 ${rounded}%`;
            },
        });
        status.textContent = '安裝完成，重新檢查中...';
    } catch (error) {
        installError = error;
    } finally {
        ncnnInstalling = false;
        await checkNcnn();
        if (installError) {
            status.textContent = `✕ 安裝失敗：${installError.message}`;
            status.classList.add('unavailable');
            status.title = '請檢查網路連線後重試；既有 Video2X 與 FFmpeg 不受影響';
        }
        updateConditionalFieldVisibility();
    }
}

function updateVideo2XModelOptions() {
    const modelSelect = document.getElementById('video2x-model-select');
    const models = video2xCapabilities?.models || {};
    for (const option of modelSelect.options) {
        option.disabled = !models[option.value]?.length;
    }
    if (modelSelect.selectedOptions[0]?.disabled) {
        const fallback = Array.from(modelSelect.options).find((option) => !option.disabled);
        if (fallback) modelSelect.value = fallback.value;
    }
    // Capability probes finish asynchronously during startup. Do not let a
    // background Video2X probe overwrite the locked NCNN scale after settings
    // have already restored the UI to NCNN mode.
    if (document.getElementById('processing-mode-select').value === 'video2x') {
        updateVideo2XScaleOptions();
    }
}

function updateVideo2XScaleOptions() {
    const model = document.getElementById('video2x-model-select').value;
    const scales = video2xCapabilities?.models?.[model] || [];
    updateUpscaleFactorOptions(scales);
}

function chooseSupportedUpscaleFactor(requestedScale, supportedScales) {
    const scales = supportedScales.map(Number).filter((scale) => scale > 0);
    const requested = Number(requestedScale);
    return scales.includes(requested) ? requested : (scales[0] ?? null);
}

function updateUpscaleFactorOptions(scales, { locked = false } = {}) {
    const scaleSelect = document.getElementById('upscale-factor-select');
    const supportedScales = scales.map(Number).filter((scale) => scale > 0);
    for (const option of scaleSelect.options) {
        option.disabled = !supportedScales.includes(Number(option.value));
    }
    const selectedScale = chooseSupportedUpscaleFactor(scaleSelect.value, supportedScales);
    if (selectedScale != null) scaleSelect.value = String(selectedScale);
    scaleSelect.disabled = locked;
}

function updateNcnnScaleOptions() {
    const model = document.getElementById('ncnn-model-select').value;
    const supportedScale = ncnnCapabilities?.models?.[model] || NCNN_MODELS?.[model]?.scale || 2;
    updateUpscaleFactorOptions([supportedScale], { locked: true });
}

function syncUpscaleFactorOptionsForCurrentMode() {
    const processingMode = document.getElementById('processing-mode-select').value;
    if (processingMode === 'video2x') updateVideo2XScaleOptions();
    else if (processingMode === 'realesrgan-ncnn') updateNcnnScaleOptions();
}

function syncProcessingModeTabs() {
    const mode = document.getElementById('processing-mode-select').value;
    document.querySelectorAll('[data-processing-mode]').forEach((tab) => {
        const selected = tab.dataset.processingMode === mode;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
    });
}

function selectProcessingMode(mode) {
    const select = document.getElementById('processing-mode-select');
    if (select.value === mode) return;
    select.value = mode;
    select.dispatchEvent(new Event('change', { bubbles: true }));
}

// Runs the real (throwaway) NVENC test encode and reflects the result on the
// checkbox -- disables + force-unchecks it when hardware encoding isn't
// actually usable this session, rather than letting the user hit a
// per-item ffmpeg failure only once they click start.
async function detectAndApplyNvenc() {
    const checkbox = document.getElementById('hwaccel-checkbox');
    const status = document.getElementById('hwaccel-status');
    status.hidden = true;

    const available = await ffmpegClient.detectNvenc();
    checkbox.disabled = !available;
    status.textContent = available ? '' : 'NVENC 不可用';
    status.classList.toggle('unavailable', !available);
    status.title = available ? 'NVENC 可用' : 'NVENC 不可用';
    status.setAttribute('aria-label', status.title);
    if (!available) {
        checkbox.checked = false;
        const reason = ffmpegClient.getNvencError();
        if (reason) log(`NVENC 偵測失敗: ${reason}`);
    }
    status.hidden = available;
}

// Shared readiness gate for both compression scopes. Item-specific pending
// and saving state is handled separately by canCompressItem().
function canStart() {
    const processingMode = document.getElementById('processing-mode-select')?.value;
    const engineReady = processingMode === 'video2x'
        ? video2xReady
        : processingMode === 'realesrgan-ncnn' ? ncnnReady : true;
    return ffmpegReady && engineReady
        && !currentEstimateAbortController && !compressionScheduler.cancelling;
}

function canCompressItem(item) {
    return !!item
        && !processingResults.hasPending(item.id)
        && !processingResults.hasActiveOperation(item.id)
        && !compressionScheduler.isQueued(item.id)
        && !compressionScheduler.isRunning(item.id);
}

function selectedItemIdsForAction() {
    return selectedForBulk.size > 0
        ? new Set(selectedForBulk)
        : new Set(activeItemId ? [activeItemId] : []);
}

function updateCancelButtonsState() {
    const selectedIds = selectedItemIdsForAction();
    const hasSelectedTask = Array.from(selectedIds).some((id) => (
        compressionScheduler.isQueued(id) || compressionScheduler.isRunningAndActive(id)
    ));
    document.getElementById('cancel-selected-button').disabled = !hasSelectedTask || compressionScheduler.cancelling;
    document.getElementById('cancel-button').disabled = !compressionScheduler.active || compressionScheduler.cancelling;
}

function updateStartButtonState() {
    const idleAndReady = canStart();
    const selectedIds = selectedItemIdsForAction();
    const hasCompressibleSelection = selectedItems.some((item) => selectedIds.has(item.id) && canCompressItem(item));
    document.getElementById('start-selected-button').disabled = !idleAndReady || !hasCompressibleSelection;
    document.getElementById('start-button').disabled = !idleAndReady || !selectedItems.some(canCompressItem);
    updateCancelButtonsState();
}

function buildItemRow(item) {
    const li = document.createElement('li');
    li.dataset.id = item.id;
    li.tabIndex = 0;

    const thumbnail = document.createElement('img');
    thumbnail.className = 'thumb';
    thumbnail.src = item.thumbnailURL;
    thumbnail.alt = '';

    const info = document.createElement('div');
    info.className = 'item-info';
    const name = document.createElement('div');
    name.className = 'item-name';
    name.textContent = `${item.name}.${item.ext}`;
    const status = document.createElement('div');
    status.className = 'item-status';
    const sizeChange = document.createElement('span');
    sizeChange.className = 'item-size-change';
    sizeChange.hidden = true;
    const statusText = document.createElement('span');
    statusText.className = 'item-status-text';
    statusText.textContent = '等待中';
    status.append(sizeChange, statusText);
    info.append(name, status);
    li.append(thumbnail, info);
    return li;
}

function previewTitleText(item) {
    const rating = Math.round(Math.max(0, Math.min(5, Number(item.star) || 0)));
    const stars = '★'.repeat(rating) + '☆'.repeat(5 - rating);
    return `${item.name}.${item.ext}${rating > 0 ? ` ｜ ${stars}` : ''}`;
}

// Appends rows for newly-queued items only -- never rebuilds existing rows,
// which would otherwise wipe their live status text ("壓縮中 45%") and
// 'ready' class for anything already in progress or awaiting confirmation.
function appendItemRows(items) {
    const fragment = document.createDocumentFragment();
    for (const item of items) {
        const li = buildItemRow(item);
        fragment.appendChild(li);
        itemRows.set(item.id, li);
    }
    document.getElementById('item-list').appendChild(fragment);
    document.getElementById('item-count').textContent = selectedItems.length;
}

function isVideoItem(item) {
    const extension = String(item?.ext || require('path').extname(item?.filePath || ''))
        .replace(/^\./, '')
        .toLowerCase();
    if (extension) return VIDEO_EXTENSIONS.has(extension);
    const type = String(item?.type || item?.mimeType || '').toLowerCase();
    return type === 'video' || type.startsWith('video/');
}

function isMpegTransportStreamItem(item) {
    const extension = String(item?.ext || require('path').extname(item?.filePath || ''))
        .replace(/^\./, '')
        .toLowerCase();
    return MPEG_TRANSPORT_STREAM_EXTENSIONS.has(extension);
}

function mpegTsMimeType(sourceMeta) {
    if (String(sourceMeta?.videoCodec || '').toLowerCase() !== 'h264') return null;
    const videoCodec = h264CodecString(sourceMeta.videoProfile, sourceMeta.videoLevel);
    if (!videoCodec) return null;

    const codecs = [videoCodec];
    if (sourceMeta.audioCodec) {
        if (String(sourceMeta.audioCodec).toLowerCase() !== 'aac') return null;
        codecs.push('mp4a.40.2');
    }
    return `video/mp2t; codecs="${codecs.join(', ')}"`;
}

// Called on the initial open (selectedItems starts empty, so this simply
// loads the current selection) and every time the user selects different
// videos in Eagle and re-runs the plugin while it's already open (Eagle
// fires onPluginRun again without recreating the window). Merges the fresh
// selection into the existing queue instead of replacing it, so items
// still compressing or awaiting a save/discard decision are never wiped out
// from under the user -- this also makes the redundant onPluginCreate +
// onPluginRun call on first open a harmless no-op the second time, since by
// then every item is already present.
async function loadSelectedItems() {
    const freshlySelected = await eagle.item.getSelected();
    const existingIds = new Set(selectedItems.map((it) => it.id));
    const newIds = new Set();
    const newItems = freshlySelected.filter((item) => {
        if (!isVideoItem(item) || existingIds.has(item.id) || newIds.has(item.id)) return false;
        newIds.add(item.id);
        return true;
    });
    const skippedCount = freshlySelected.filter((item) => !isVideoItem(item)).length;
    if (skippedCount > 0) log(`已略過 ${skippedCount} 個非影片項目`);
    if (newItems.length === 0) return;

    const hadItemsBefore = selectedItems.length > 0;
    selectedItems.push(...newItems);
    appendItemRows(newItems);
    if (!activeItemId) selectSingle(newItems[0].id);
    updateStartButtonState();

    log(hadItemsBefore
        ? `已加入 ${newItems.length} 支影片到清單（共 ${selectedItems.length} 支）`
        : `已載入 ${newItems.length} 支影片`);
}

// Lazily probes (and memoizes) the *original* file's media stats -- called
// whenever an item becomes the active preview target, not up front for the
// whole selection (probing is one ffprobe process per file).
function probeOriginal(item) {
    if (!probeCache.has(item.id)) {
        probeCache.set(item.id, ffmpegClient.probe(item.filePath).catch((err) => {
            probeCache.delete(item.id); // allow retrying later instead of caching a permanent failure
            throw err;
        }));
    }
    return probeCache.get(item.id);
}

function stopMpegTsPreview(state = activeMpegTsPreview) {
    if (!state || state.cancelled) return;
    state.cancelled = true;
    if (activeMpegTsPreview === state) activeMpegTsPreview = null;

    state.video.removeEventListener('timeupdate', state.onTimeUpdate);
    state.mediaSource.removeEventListener('sourceopen', state.onSourceOpen);
    if (state.sourceBuffer) {
        state.sourceBuffer.removeEventListener('updateend', state.onUpdateEnd);
        state.sourceBuffer.removeEventListener('error', state.onSourceBufferError);
        try {
            if (state.sourceBuffer.updating) state.sourceBuffer.abort();
        } catch (_) {}
    }
    if (state.readStream) {
        state.readStream.removeAllListeners();
        state.readStream.destroy();
    }
    state.video.removeAttribute('src');
    state.video.load();
    URL.revokeObjectURL(state.objectUrl);
}

function failMpegTsPreview(state, error) {
    if (state.cancelled) return;
    const onError = state.onError;
    stopMpegTsPreview(state);
    onError(error);
}

function bufferedAhead(video, sourceBuffer) {
    if (!sourceBuffer.buffered.length) return 0;
    return Math.max(0, sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1) - video.currentTime);
}

function pumpMpegTsPreview(state) {
    const { mediaSource, sourceBuffer } = state;
    if (state.cancelled || !sourceBuffer || sourceBuffer.updating || mediaSource.readyState !== 'open') return;
    if (bufferedAhead(state.video, sourceBuffer) >= MPEG_TS_MAX_BUFFER_AHEAD_SEC) return;

    if (state.pendingChunk) {
        const chunk = state.pendingChunk;
        state.pendingChunk = null;
        try {
            sourceBuffer.appendBuffer(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
        } catch (error) {
            failMpegTsPreview(state, error);
        }
        return;
    }
    if (state.streamEnded) {
        try {
            mediaSource.endOfStream();
        } catch (error) {
            failMpegTsPreview(state, error);
        }
        return;
    }
    state.readStream?.resume();
}

function startMpegTsPreview(item, video, sourceMeta, onError) {
    stopMpegTsPreview();
    const mimeType = mpegTsMimeType(sourceMeta);
    if (!mimeType) throw new Error('此 TS 編碼無法直接預覽（僅支援 H.264 / AAC）');
    if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mimeType)) {
        throw new Error('此版本 Chromium 不支援 MPEG-TS 串流預覽');
    }

    const mediaSource = new MediaSource();
    const state = {
        cancelled: false,
        itemId: item.id,
        mediaSource,
        objectUrl: URL.createObjectURL(mediaSource),
        onError,
        pendingChunk: null,
        readStream: null,
        sourceBuffer: null,
        streamEnded: false,
        video,
    };
    state.onTimeUpdate = () => pumpMpegTsPreview(state);
    state.onUpdateEnd = () => pumpMpegTsPreview(state);
    state.onSourceBufferError = () => failMpegTsPreview(state, new Error('MPEG-TS 資料無法解析'));
    state.onSourceOpen = () => {
        if (state.cancelled) return;
        try {
            state.sourceBuffer = mediaSource.addSourceBuffer(mimeType);
            state.sourceBuffer.addEventListener('updateend', state.onUpdateEnd);
            state.sourceBuffer.addEventListener('error', state.onSourceBufferError);
            if (sourceMeta.durationSec > 0) mediaSource.duration = sourceMeta.durationSec;
            state.readStream = require('fs').createReadStream(item.filePath, {
                highWaterMark: MPEG_TS_CHUNK_BYTES,
            });
            state.readStream.on('data', (chunk) => {
                state.readStream.pause();
                state.pendingChunk = chunk;
                pumpMpegTsPreview(state);
            });
            state.readStream.on('end', () => {
                state.streamEnded = true;
                pumpMpegTsPreview(state);
            });
            state.readStream.on('error', (error) => failMpegTsPreview(state, error));
        } catch (error) {
            failMpegTsPreview(state, error);
        }
    };

    activeMpegTsPreview = state;
    video.addEventListener('timeupdate', state.onTimeUpdate);
    mediaSource.addEventListener('sourceopen', state.onSourceOpen, { once: true });
    video.src = state.objectUrl;
    return state;
}

// ---- middle panel: synced dual video preview (original + result) ----

function selectItem(itemId) {
    activeItemId = itemId;
    itemRows.forEach((li, id) => li.classList.toggle('active', id === itemId));
    renderActivePreview();
    updateStartButtonState();
}

// Selects only itemId (clearing any other selection) and makes it the
// preview target -- what a plain, no-modifier click does.
function selectSingle(itemId) {
    selectedForBulk = new Set([itemId]);
    selectionAnchorId = itemId;
    selectItem(itemId);
    updateBatchActionsVisibility();
}

// Left/Right arrow keys: move the active-item cursor to the previous/next
// row (direction -1/+1), same single-selection semantics as a plain click.
function stepActiveItem(direction) {
    const index = selectedItems.findIndex((it) => it.id === activeItemId);
    const nextIndex = index + direction;
    if (index === -1 || nextIndex < 0 || nextIndex >= selectedItems.length) return;

    const nextId = selectedItems[nextIndex].id;
    selectSingle(nextId);
    getItemRow(nextId)?.scrollIntoView({ block: 'nearest' });
}

// Floor (not round) so a ticking playback clock doesn't flicker back a
// second on float jitter; '0:00' fallback covers both "not loaded yet" (0)
// and invalid input, so callers don't need their own guard for either.
function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
}

function metaLine(meta) {
    if (!meta) return '';
    const parts = [];
    if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
    if (meta.durationSec) parts.push(formatDuration(meta.durationSec));
    if (meta.videoCodec) parts.push(meta.videoCodec);
    if (Number.isFinite(meta.sizeBytes)) parts.push(formatBytes(meta.sizeBytes));
    return parts.join('　');
}

// ---- comparison layout (stacked top/bottom, or side by side) ----

function applyPreviewLayout(layout) {
    const viewport = document.getElementById('preview-viewport');
    viewport.classList.toggle('layout-row', layout === 'row');
    document.getElementById('preview-layout-toggle').textContent = layout === 'row' ? '⬍ 上下比較' : '⬌ 左右比較';
    localStorage.setItem(STORAGE_KEY_PREVIEW_LAYOUT, layout);
    applyPreviewZoom();
}

function togglePreviewLayout() {
    const isRow = document.getElementById('preview-viewport').classList.contains('layout-row');
    applyPreviewLayout(isRow ? 'column' : 'row');
}

// ---- zoom / pan (one shared state, applied to both panes) ----

const PREVIEW_ZOOM_FACTOR = 1.35; // multiplicative step per wheel tick
const PREVIEW_KEYBOARD_PAN_STEP = 120;

function normalizePreviewRotation(rotation) {
    const value = Number(rotation);
    return [0, 90, 180, 270].includes(value) ? value : 0;
}

function setPreviewRotation(rotation) {
    previewRotation = normalizePreviewRotation(rotation);
    applyPreviewZoom();
}

function syncPreviewRotation() {
    const rotationSelect = typeof document !== 'undefined'
        ? document.getElementById('rotation-select')
        : null;
    const processingMode = typeof document !== 'undefined'
        ? document.getElementById('processing-mode-select')?.value
        : null;
    setPreviewRotation(processingMode === 'video2x' ? 0 : rotationSelect?.value);
}

function previewVideoFitSize(video, rotation) {
    const videoWidth = Number(video.videoWidth);
    const videoHeight = Number(video.videoHeight);
    const pane = video.parentElement;
    const paneWidth = Number(pane?.clientWidth);
    const paneHeight = Number(pane?.clientHeight);
    if (!(videoWidth > 0) || !(videoHeight > 0) || !(paneWidth > 0) || !(paneHeight > 0)) return null;

    const quarterTurn = [90, 270].includes(rotation);
    const displayedWidth = quarterTurn ? videoHeight : videoWidth;
    const displayedHeight = quarterTurn ? videoWidth : videoHeight;
    // Upscaling is intentional: a resolution-capped encode must fill the same
    // box as its higher-resolution original to be comparable.
    const fitScale = Math.min(paneWidth / displayedWidth, paneHeight / displayedHeight);
    return { width: videoWidth * fitScale, height: videoHeight * fitScale };
}

function applyPreviewZoom() {
    const { scale, tx, ty } = previewController.getZoom();
    const resultVideos = new Set(resultPreviewVideos());
    const outputRotation = previewController.isSampleMode()
        ? normalizePreviewRotation(previewController.getSample()?.rotation)
        : previewOutputRotation;
    allPreviewVideos().forEach((video) => {
        // The result already contains the rotation encoded by FFmpeg. Apply
        // only the delta needed to show it at the currently selected angle.
        const rotation = resultVideos.has(video)
            ? (previewRotation - outputRotation + 360) % 360
            : previewRotation;
        const fitSize = previewVideoFitSize(video, rotation);
        video.style.width = fitSize ? `${fitSize.width}px` : '';
        video.style.height = fitSize ? `${fitSize.height}px` : '';
        video.style.maxWidth = fitSize ? 'none' : '';
        video.style.maxHeight = fitSize ? 'none' : '';
        video.style.transform = `translate(${tx}px, ${ty}px) rotate(${rotation}deg) scale(${scale})`;
    });
}

function resetPreviewZoom() {
    previewController.resetZoom();
    applyPreviewZoom();
}

function zoomPreviewBy(factor, focalPoint) {
    previewController.zoomBy(factor, focalPoint);
    applyPreviewZoom();
}

function previewZoomFocalPoint(event, viewport) {
    const pane = event.target?.closest?.('.preview-pane');
    const reference = pane || viewport;
    const rect = reference?.getBoundingClientRect?.();
    if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) {
        return { x: 0, y: 0 };
    }
    const clientX = Number.isFinite(event.clientX) ? event.clientX : rect.left + rect.width / 2;
    const clientY = Number.isFinite(event.clientY) ? event.clientY : rect.top + rect.height / 2;
    return {
        x: clientX - rect.left - rect.width / 2,
        y: clientY - rect.top - rect.height / 2,
    };
}

function panPreviewVertically(deltaY) {
    previewController.panBy(0, deltaY);
    applyPreviewZoom();
}

function handlePreviewWheel(event) {
    event.preventDefault();
    const viewport = event.currentTarget || document.getElementById('preview-viewport');
    const focalPoint = previewZoomFocalPoint(event, viewport);
    zoomPreviewBy(event.deltaY < 0 ? PREVIEW_ZOOM_FACTOR : 1 / PREVIEW_ZOOM_FACTOR, focalPoint);
}

// Dragging anywhere in the viewport (spanning both panes) pans both at once
// since they share one transform -- there's nothing pane-specific to track.
function setupPreviewDrag(viewport) {
    let startX = 0;
    let startY = 0;
    let originTx = 0;
    let originTy = 0;

    trackDrag(viewport, {
        shouldStart: (event) => event.button === 0,
        onStart: (event) => {
            startX = event.clientX;
            startY = event.clientY;
            ({ tx: originTx, ty: originTy } = previewController.getZoom());
            viewport.classList.add('dragging');
        },
        onMove: (event) => {
            previewController.setZoomTranslation(
                originTx + (event.clientX - startX),
                originTy + (event.clientY - startY),
            );
            applyPreviewZoom();
        },
        onEnd: () => viewport.classList.remove('dragging'),
    });
}

// ---- synced playback controls (one control bar drives both videos) ----

function updatePreviewPlayPauseIcon() {
    const button = document.getElementById('preview-play-pause');
    const state = previewVideoOriginal.paused && !previewController.isPlayPending() ? 'play' : 'pause';
    const label = state === 'play' ? '播放' : '暫停';
    button.dataset.state = state;
    button.setAttribute('aria-label', label);
    button.title = label;
}

function updatePreviewAudioSource() {
    previewController.updateAudioSource();
}

// A readyState check alone is insufficient after assigning currentTime:
// Chromium can retain HAVE_FUTURE_DATA while an asynchronous seek is still
// in progress. Starting then is what lets one side resume at the old time.
function waitForPreviewVideoReady(video, scope = 'playback') {
    return previewController.waitForReady(video, scope);
}

function cancelPendingVideoReadyWaits(scope = 'playback') {
    previewController.cancelReadyWaits(scope);
}

// play() resolves when the media element enters the playing state, which can
// still be before Chromium submits the first decoded frame to the compositor.
// The single-video preview priming path waits for that presented frame before
// pausing again, so Chromium leaves a real frame visible instead of a blank.
function waitForPresentedVideoFrame(video) {
    return previewController.waitForPresentedFrame(video);
}

function trackPresentedVideoFrames(video) {
    previewController.trackPresentedFrames(video, () => {
        if (video === previewVideoOriginal || video === previewVideoResult) alignPausedPreviewFrames();
    });
}

function presentedVideoTime(video) {
    return previewController.presentedVideoTime(video);
}

function originalPreviewTimelineTime(mediaTime) {
    return previewController.originalTimelineTime(mediaTime);
}

function originalPreviewVideos() {
    return previewController.originalVideos();
}

function resultPreviewVideos() {
    return previewController.resultVideos();
}

function allPreviewVideos() {
    return previewController.allVideos();
}

function activePreviewPair() {
    return previewController.activePair();
}

function inactivePreviewPair() {
    return previewController.inactivePair();
}

function activatePreviewPair(pair) {
    if (!previewController.activatePair(pair)) throw new Error('未知的預覽影片組');
    previewVideoOriginal = pair.original;
    previewVideoResult = pair.result;
    originalPreviewVideos().forEach((video) => { video.hidden = video !== pair.original; });
    resultPreviewVideos().forEach((video) => { video.hidden = video !== pair.result; });
    applyPreviewZoom();
}

function activateOriginalPreviewVideo(video) {
    const pair = previewController.findPairByOriginal(video);
    if (pair) activatePreviewPair(pair);
}

function setVideoTime(video, seconds, tolerance = 0.001) {
    if (Math.abs(video.currentTime - seconds) > tolerance) video.currentTime = seconds;
}

function alignPausedPreviewFrames() {
    const resultTime = previewController.pausedAlignmentTarget(previewVideoOriginal, previewVideoResult);
    if (resultTime === null) return false;
    setVideoTime(previewVideoResult, resultTime, 0.0005);
    return true;
}

function restorePreviewTime(video, seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return false;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : seconds;
    setVideoTime(video, clamp(seconds, 0, duration));
    return true;
}

function primeFirstPreviewFrame(video) {
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0.02;
    const firstFrameTime = Math.min(0.01, duration / 2);
    try {
        if (video.currentTime < firstFrameTime) video.currentTime = firstFrameTime;
    } catch (_) {
        // Some unindexed WebM files reject seeking until more data is loaded.
    }
}

async function presentFirstPreviewFrame(video) {
    if (!video.paused || previewFramePriming) return;
    const wasMuted = video.muted;
    previewFramePriming = true;
    video.muted = true;
    try {
        await video.play();
        await waitForPresentedVideoFrame(video);
        video.pause();
    } finally {
        video.muted = wasMuted;
        previewFramePriming = false;
        updatePreviewPlayPauseIcon();
    }
}

function primeSampleOriginal(video) {
    const sample = previewController.getSample();
    if (!video || !sample) return;
    video.pause();
    video.playbackRate = 1;
    const seekToSampleStart = () => {
        if (previewController.getSample() === sample) {
            setVideoTime(video, previewController.originalMediaTime(sample.start), 0.01);
        }
    };
    if (video.readyState === video.HAVE_NOTHING) {
        video.addEventListener('loadedmetadata', seekToSampleStart, { once: true });
    } else {
        seekToSampleStart();
    }
}

async function prepareSampleLoopPair() {
    const sample = previewController.getSample();
    if (!sample) return false;
    return previewController.prepareSamplePair({
        activeOriginal: previewVideoOriginal,
        originalSrc: sample.sourcePreviewPath
            ? fileUrlFor(sample.sourcePreviewPath)
            : previewVideoOriginal.currentSrc || previewVideoOriginal.src,
        resultSrc: fileUrlFor(sample.path),
        primeOriginal: primeSampleOriginal,
    });
}

function shouldUseSampleLoopBuffer(sample) {
    return previewController.shouldUseSampleBuffer(sample);
}

function takePreparedSamplePair() {
    return previewController.takePreparedSamplePair(previewVideoOriginal);
}

function pausePreviewPlayback() {
    previewController.invalidatePlayRequest();
    cancelPendingVideoReadyWaits('playback');
    cancelPendingVideoReadyWaits('resync');
    previewController.cancelPresentedFrameWait();
    previewController.pause();
    updatePreviewPlayPauseIcon();
}

function releasePreviewMediaSources() {
    pausePreviewPlayback();
    cancelPendingVideoReadyWaits('preparation');
    stopMpegTsPreview();
    previewController.releaseSources();
}

async function playPreviewInSync() {
    return previewController.playInSync({
        onTimeout: () => log('預覽載入逾時，請確認影片格式是否受支援'),
        onStateChange: updatePreviewPlayPauseIcon,
    });
}

function togglePreviewPlayPause() {
    if (previewController.isPlayPending() || !previewVideoOriginal.paused) {
        pausePreviewPlayback();
    } else {
        playPreviewInSync();
    }
}

// The seek bar/time display operate over this window of the *original*
// video's timeline -- the whole thing in normal mode, or just the sampled
// slice while comparing a size-estimate sample (see enterSamplePreview()).
function currentPreviewWindow() {
    const mediaDuration = previewVideoOriginal.duration;
    return previewController.currentWindow(mediaDuration);
}

function seekPreviewTo(seconds, options) {
    previewController.seek(seconds, options);
}

function previewDriftPlaybackRate(drift) {
    return previewController.playbackRateForDrift(drift);
}

async function resyncPreviewPair(originalTime, resultTime) {
    return previewController.resync({
        originalTime,
        resultTime,
        activeOriginal: previewVideoOriginal,
        play: playPreviewInSync,
    });
}

function handlePreviewSeekInput() {
    const { start, duration } = currentPreviewWindow();
    if (duration <= 0) return;
    const fraction = parseInt(document.getElementById('preview-seek').value, 10) / 1000;
    seekPreviewTo(start + fraction * duration, { deferPausedResult: true });
}

// Sample mode keeps both panes inside the same short timeline window. Jumps
// both back to its start and keeps playing if they were. Both possible end
// signals share this guarded path, so adjacent ended events cannot start a
// second overlapping seek/play cycle.
async function loopSamplePreview() {
    return previewController.loopSample({
        activeOriginal: previewVideoOriginal,
        // Pause before seeking so the rAF drift loop cannot race the source
        // seek and repeatedly pull the result back to the old end position.
        pause: pausePreviewPlayback,
        activatePair: activatePreviewPair,
        seek: seekPreviewTo,
        play: playPreviewInSync,
        prepareNext: () => {
            if (previewController.isSampleMode() && previewController.getSample()) prepareSampleLoopPair();
        },
    });
}

// Normal mode loops the complete timeline. Use the shared seek/play path
// instead of the video element's native `loop` attribute so an available
// result preview restarts on the same frame as the original.
async function loopFullPreview() {
    if (previewController.isSampleMode()) return;
    pausePreviewPlayback();
    seekPreviewTo(0);
    await playPreviewInSync();
}

// Drives the seek bar/time text from the original's natural playback (the
// "primary" video), and nudges the result back in line if it's drifted --
// different codecs decode at slightly different real-world speeds, so even
// starting perfectly in sync they walk apart over a long clip.
function handlePreviewTimeUpdate() {
    const { start, duration } = currentPreviewWindow();
    const originalTimelineTime = originalPreviewTimelineTime(previewVideoOriginal.currentTime);
    const relativeTime = clamp(originalTimelineTime - start, 0, duration || 0);

    // The original is the master clock. Its sample boundary is the primary
    // loop signal; the result's ended event below remains a fallback for
    // small container-duration differences.
    if (previewController.isSampleMode() && duration > 0 && relativeTime >= duration) {
        loopSamplePreview();
        return;
    }

    if (!previewSeeking && duration > 0) {
        document.getElementById('preview-seek').value = String(Math.round((relativeTime / duration) * 1000));
    }
    document.getElementById('preview-time').textContent = `${formatDuration(relativeTime)} / ${formatDuration(duration)}`;

    if (previewController.hasResult()) {
        const originalPresentedTime = originalPreviewTimelineTime(presentedVideoTime(previewVideoOriginal));
        const targetResultTime = previewController.isSampleMode()
            ? clamp(originalPresentedTime - start, 0, duration || 0)
            : originalPresentedTime;
        const drift = targetResultTime - presentedVideoTime(previewVideoResult);
        if (!previewVideoResult.seeking && Math.abs(drift) > 0.15) {
            resyncPreviewPair(previewVideoOriginal.currentTime, targetResultTime);
        } else if (!previewVideoResult.paused && !previewVideoResult.ended) {
            previewVideoResult.playbackRate = previewDriftPlaybackRate(drift);
        }
    }
}

// 'timeupdate' only fires "at least" every 250ms per spec -- browsers often
// space it out more than that in practice -- which leaves enough of a gap
// for drift to become visible before handlePreviewTimeUpdate() gets to
// correct it. While actually playing, this re-runs the same correction every
// animation frame instead, so drift gets caught within a frame or two. The
// 'timeupdate' listener stays wired too, since it's the only thing that
// still fires (and needs to, for the seek bar/time text) while paused.
function startPreviewSyncLoop() {
    previewController.startSyncLoop({
        requestFrame: BrowserScheduler.requestFrame,
        cancelFrame: BrowserScheduler.cancelFrame,
        onTick: handlePreviewTimeUpdate,
    });
}

function stopPreviewSyncLoop() {
    previewController.stopSyncLoop();
}

function shouldLoopSampleResult(video) {
    const remaining = video.duration - video.currentTime;
    return video.ended || (Number.isFinite(remaining) && remaining <= 0.05);
}

// ---- sample-estimate comparison mode ----

function discardCurrentSample() {
    const sample = previewController.clearSample();
    if (!sample) return Promise.resolve();
    const paths = new Set([sample.path, sample.sourcePreviewPath].filter(Boolean));
    return Promise.all(Array.from(paths, (filePath) => deleteTempFile(filePath)));
}

function updateSampleButtonState() {
    const button = document.getElementById('estimate-size-button');
    const processingMode = document.getElementById('processing-mode-select')?.value;
    const aiMode = isAiProcessingMode(processingMode);
    const metadataMode = isMetadataRotationMode(processingMode);
    if (currentEstimateAbortController) {
        button.textContent = aiMode ? '取消 AI 測試' : metadataMode ? '取消旋轉測試' : '取消測試壓縮';
    } else {
        button.textContent = previewController.isSampleMode()
            ? '結束測試比對'
            : aiMode ? '測試 AI 放大' : metadataMode ? '測試旋轉' : '測試壓縮';
    }
    button.disabled = false;
}

function setEstimateResult(itemId, text) {
    if (text) estimateResults.set(itemId, text);
    else estimateResults.delete(itemId);
    if (activeItemId === itemId) {
        const result = document.getElementById('estimate-size-result');
        result.textContent = text;
        result.classList.toggle('larger', text.includes('（增加'));
    }
}

// Swaps the result pane to show the just-encoded sample clip instead of a
// real compression result, and constrains the seek bar to just that slice
// (see currentPreviewWindow()). Not a "pending result" -- there's nothing
// real to save, so the save/discard row stays hidden the whole time.
function enterSamplePreview() {
    const sample = previewController.getSample();
    if (!previewController.enterSampleMode()) return;

    const item = selectedItems.find((it) => it.id === activeItemId);
    document.getElementById('preview-title').textContent = item ? `${previewTitleText(item)}（試壓片段比對中）` : '';
    updateSampleButtonState();
    document.getElementById('preview-actions').hidden = true;
    document.getElementById('preview-compare').hidden = true;
    document.getElementById('preview-tag-result').textContent = '試壓片段';
    document.getElementById('preview-meta-result').textContent = metaLine(sample.meta)
        || formatDuration(sample.duration);

    document.getElementById('preview-result-placeholder').hidden = true;
    previewVideoResult.hidden = false;
    if (sample.sourcePreviewPath) {
        previewVideoOriginal.src = fileUrlFor(sample.sourcePreviewPath);
        primeSampleOriginal(previewVideoOriginal);
    }
    previewVideoResult.src = fileUrlFor(sample.path);
    updatePreviewAudioSource();

    applyPreviewZoom();
    pausePreviewPlayback();
    seekPreviewTo(sample.start);
    previewController.invalidateSamplePreparation();
    prepareSampleLoopPair();
    updatePreviewPlayPauseIcon();
}

function resetSampleMode() {
    previewController.invalidateSamplePreparation();
    cancelPendingVideoReadyWaits('preparation');
    previewController.exitSampleMode();
    updateSampleButtonState();
    discardCurrentSample();
}

// Returns to whatever the item's real state actually is (a pending/saved
// result, or original-only) -- renderActivePreview() derives that fresh
// rather than trying to restore a snapshot of "what it looked like before".
function exitSamplePreview() {
    if (!previewController.isSampleMode()) return;
    const resumeTime = originalPreviewTimelineTime(previewVideoOriginal.currentTime);
    resetSampleMode();
    renderActivePreview(resumeTime, true);
}

function renderActivePreview(resumeTime = null, preserveZoom = false, { primeFirstFrame = true } = {}) {
    // Any other reason to re-render (item switch, a real result arriving,
    // save/discard, etc.) invalidates whatever sample was being compared.
    if (previewController.isSampleMode()) resetSampleMode();

    const title = document.getElementById('preview-title');
    const emptyPlaceholder = document.getElementById('preview-empty-placeholder');
    const originalPane = document.getElementById('preview-pane-original');
    const resultPane = document.getElementById('preview-pane-result');
    const originalPlaceholder = document.getElementById('preview-original-placeholder');
    const resultPlaceholder = document.getElementById('preview-result-placeholder');
    const controls = document.getElementById('preview-controls');
    const compare = document.getElementById('preview-compare');
    const actions = document.getElementById('preview-actions');
    const metaOriginal = document.getElementById('preview-meta-original');
    const metaResult = document.getElementById('preview-meta-result');

    const primaryPair = previewController.pairAt(0);
    const bufferPair = previewController.pairAt(1);
    activatePreviewPair(primaryPair);
    if (preserveZoom) applyPreviewZoom();
    else resetPreviewZoom();
    pausePreviewPlayback();
    stopMpegTsPreview();

    const item = selectedItems.find((it) => it.id === activeItemId);
    if (!item) {
        previewOutputRotation = 0;
        previewController.setDuration(0);
        document.getElementById('estimate-size-result').textContent = '';
        document.getElementById('estimate-size-result').classList.remove('larger');
        title.textContent = '選擇左側影片以預覽';
        emptyPlaceholder.hidden = false;
        originalPane.hidden = true;
        originalPlaceholder.hidden = true;
        resultPane.hidden = true;
        controls.hidden = true;
        compare.hidden = true;
        actions.hidden = true;
        releasePreviewMediaSources();
        previewController.setResultAvailable(false);
        updatePreviewAudioSource();
        return;
    }

    const estimateText = estimateResults.get(item.id) || '';
    document.getElementById('estimate-size-result').textContent = estimateText;
    document.getElementById('estimate-size-result').classList.toggle('larger', estimateText.includes('（增加'));

    const pending = processingResults.getPending(item.id);
    const result = processingResults.getResult(item.id);
    previewOutputRotation = normalizePreviewRotation(result?.rotation);
    const failedTagUpdate = !!processingResults.getFailedTagUpdate(item.id);
    const requestedItemId = item.id;

    emptyPlaceholder.hidden = true;
    originalPane.hidden = false;
    resultPane.hidden = false; // stays visible even with no result yet, showing the "尚未壓縮" placeholder -- keeps the two-row layout stable
    controls.hidden = false;
    actions.hidden = !pending && !failedTagUpdate;
    actions.querySelectorAll('[data-action="new"], [data-action="replace"], [data-action="discard"]')
        .forEach((button) => { button.hidden = !pending; });
    actions.querySelector('[data-action="retry-tags"]').hidden = !failedTagUpdate;
    setPreviewActionsDisabled(processingResults.hasActiveOperation(item.id));
    document.getElementById('preview-tag-result').textContent = result?.resultLabel || '壓縮後'; // undo enterSamplePreview()'s relabel, if any

    title.textContent = previewTitleText(item);
    previewController.setDuration(0);
    document.getElementById('preview-seek').value = '0';
    document.getElementById('preview-time').textContent = '0:00 / 0:00';
    updatePreviewPlayPauseIcon();

    originalPlaceholder.hidden = true;
    primaryPair.original.hidden = false;
    const isTransportStream = isMpegTransportStreamItem(item);
    document.getElementById('preview-play-pause').disabled = isTransportStream;
    document.getElementById('preview-seek').disabled = isTransportStream;
    const showUnsupportedOriginal = (message = '瀏覽器不支援此影片格式') => {
        if (activeItemId !== requestedItemId) return;
        stopMpegTsPreview();
        pausePreviewPlayback();
        primaryPair.original.hidden = true;
        originalPlaceholder.hidden = false;
        document.getElementById('preview-play-pause').disabled = true;
        document.getElementById('preview-seek').disabled = true;
        metaOriginal.textContent = message;
    };
    let mpegTsFailureHandled = false;
    const handleMpegTsFailure = (error) => {
        if (mpegTsFailureHandled || activeItemId !== requestedItemId) return;
        mpegTsFailureHandled = true;
        log(`MPEG-TS 串流預覽失敗: ${item.name} - ${error.message}`);
        showUnsupportedOriginal(error.message || 'MPEG-TS 串流預覽失敗');
    };
    primaryPair.original.onerror = () => {
        if (activeItemId !== requestedItemId) return;
        if (isTransportStream) handleMpegTsFailure(new Error('MPEG-TS 串流預覽失敗'));
        else showUnsupportedOriginal();
    };
    primaryPair.original.onloadedmetadata = () => {
        if (activeItemId !== requestedItemId) return;
        applyPreviewZoom();
        if (!restorePreviewTime(primaryPair.original, resumeTime)) {
            primeFirstPreviewFrame(primaryPair.original);
        }
    };
    primaryPair.original.onloadeddata = () => {
        if (activeItemId !== requestedItemId) return;
        originalPlaceholder.hidden = true;
        document.getElementById('preview-play-pause').disabled = false;
        document.getElementById('preview-seek').disabled = false;
        if (primeFirstFrame) presentFirstPreviewFrame(primaryPair.original).catch(() => {});
    };
    if (!isTransportStream) primaryPair.original.src = fileUrlFor(item.filePath);
    bufferPair.original.removeAttribute('src');
    metaOriginal.textContent = isTransportStream ? '準備串流預覽...' : '讀取中...';
    probeOriginal(item).then((srcMeta) => {
        if (activeItemId !== requestedItemId) return; // selection moved on before this resolved
        previewController.setDuration(srcMeta.durationSec || 0);
        metaOriginal.textContent = metaLine({ ...srcMeta, sizeBytes: item.size });
        handlePreviewTimeUpdate();
        if (isTransportStream) {
            try {
                startMpegTsPreview(item, primaryPair.original, srcMeta, handleMpegTsFailure);
            } catch (error) {
                handleMpegTsFailure(error);
            }
        }
    }).catch((error) => {
        if (activeItemId !== requestedItemId) return;
        if (isTransportStream) handleMpegTsFailure(new Error(`讀取影片資訊失敗: ${error.message}`));
        else metaOriginal.textContent = '讀取影片資訊失敗';
    });

    previewController.setResultAvailable(!!result);
    updatePreviewAudioSource();
    if (result) {
        resultPlaceholder.hidden = true;
        previewVideoResult.hidden = false;
        previewVideoResult.onloadedmetadata = () => {
            if (activeItemId !== requestedItemId) return;
            applyPreviewZoom();
            restorePreviewTime(previewVideoResult, resumeTime);
        };
        previewVideoResult.src = fileUrlFor(result.path);
        metaResult.textContent = metaLine(result.outMeta);
    } else {
        resultPlaceholder.hidden = false;
        previewVideoResult.hidden = true;
        previewVideoResult.onloadedmetadata = null;
        previewVideoResult.removeAttribute('src');
        metaResult.textContent = '';
    }
    applyPreviewZoom();
    bufferPair.result.removeAttribute('src');
    bufferPair.result.load();

    if (result && result.srcMeta && result.outMeta) {
        const before = result.srcMeta.sizeBytes ?? item.size;
        const after = result.outMeta.sizeBytes;
        const sizeChange = calculateSizeChange(before, after);
        compare.hidden = false;
        compare.classList.toggle('larger', !!sizeChange?.isLarger);
        compare.textContent = sizeChange
            ? `${formatBytes(before)} → ${formatBytes(after)}（${sizeChange.isLarger ? '增加' : '省下'} ${sizeChange.percent.toFixed(1)}%）`
            : `${formatBytes(before)} → ${formatBytes(after)}`;
    } else {
        compare.hidden = true;
        compare.classList.remove('larger');
    }
}

// ---- resizable columns ----

function setupResizer(resizerEl, panelEl, { min, max, invert, storageKey }) {
    let startX = 0;
    let startWidth = 0;

    trackDrag(resizerEl, {
        onStart: (event) => {
            startX = event.clientX;
            startWidth = panelEl.getBoundingClientRect().width;
            resizerEl.classList.add('active');
        },
        onMove: (event) => {
            const delta = event.clientX - startX;
            const width = clamp(startWidth + (invert ? -delta : delta), min, max);
            panelEl.style.flex = `0 0 ${width}px`;
            applyPreviewZoom();
        },
        onEnd: () => {
            resizerEl.classList.remove('active');
            localStorage.setItem(storageKey, String(panelEl.getBoundingClientRect().width));
        },
    });
}

function restorePanelWidths() {
    const leftWidth = localStorage.getItem(STORAGE_KEY_LEFT_WIDTH);
    if (leftWidth) document.getElementById('left-panel').style.flex = `0 0 ${leftWidth}px`;

    const rightWidth = localStorage.getItem(STORAGE_KEY_RIGHT_WIDTH);
    if (rightWidth) document.getElementById('right-panel').style.flex = `0 0 ${rightWidth}px`;
}

function setupSelectionHelp() {
    const button = document.getElementById('selection-help-toggle');
    const popover = document.getElementById('selection-help-popover');
    const setOpen = (open) => {
        popover.hidden = !open;
        button.setAttribute('aria-expanded', String(open));
    };

    button.addEventListener('click', () => setOpen(popover.hidden));
    document.addEventListener('click', (event) => {
        if (popover.hidden || button.contains(event.target) || popover.contains(event.target)) return;
        setOpen(false);
    });
    document.addEventListener('keydown', (event) => {
        if (event.code === 'Escape' && !popover.hidden) setOpen(false);
    });
}

// ---- keyboard shortcuts ----

const PREVIEW_KEYBOARD_SEEK_STEP = 5;
const PREVIEW_KEYBOARD_VOLUME_STEP = 0.1;

function isInteractiveShortcutTarget(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    return !!el.closest?.('button, input, select, textarea, summary, a[href], [contenteditable="true"], [role="button"], [role="tab"]');
}

function isItemListFocusTarget(el) {
    return !!el.closest?.('#item-list');
}

function seekPreviewBy(deltaSeconds) {
    const { start, duration } = currentPreviewWindow();
    if (duration <= 0) return;
    const currentTime = originalPreviewTimelineTime(previewVideoOriginal.currentTime);
    seekPreviewTo(clamp(currentTime + deltaSeconds, start, start + duration));
    handlePreviewTimeUpdate();
}

function adjustPreviewVolume(delta) {
    const volume = clamp(previewVideoResult.volume + delta, 0, 1);
    allPreviewVideos().forEach((video) => { video.volume = volume; });
    document.getElementById('preview-volume').textContent = `音量 ${Math.round(volume * 100)}%`;
}

function removeSelectedItemsFromList() {
    const requestedIds = selectedForBulk.size > 0
        ? new Set(selectedForBulk)
        : new Set(activeItemId ? [activeItemId] : []);
    if (requestedIds.size === 0) return;

    const blockedIds = new Set(Array.from(requestedIds).filter((id) => (
        compressionScheduler.isRunning(id) || processingResults.hasActiveOperation(id)
    )));
    const removableIds = new Set(Array.from(requestedIds).filter((id) => !blockedIds.has(id) && itemRows.has(id)));
    if (removableIds.size === 0) {
        log('選取的影片正在壓縮或存檔，請先取消壓縮或等待存檔完成');
        return;
    }

    const activeIndex = selectedItems.findIndex((item) => item.id === activeItemId);
    const removesActiveItem = removableIds.has(activeItemId);
    if (removesActiveItem) {
        currentEstimateAbortController?.abort();
        if (previewController.isSampleMode()) resetSampleMode();
        releasePreviewMediaSources();
    }

    compressionScheduler.removeQueued(removableIds);
    for (const itemId of removableIds) {
        void processingResults.remove(itemId);
        probeCache.delete(itemId);
        estimateResults.delete(itemId);
        selectedForBulk.delete(itemId);
        getItemRow(itemId)?.remove();
        itemRows.delete(itemId);
    }
    selectedItems = selectedItems.filter((item) => !removableIds.has(item.id));
    if (selectionAnchorId && removableIds.has(selectionAnchorId)) selectionAnchorId = null;
    document.getElementById('item-count').textContent = selectedItems.length;

    if (removesActiveItem) {
        activeItemId = null;
        const nextItem = selectedItems[Math.min(Math.max(activeIndex, 0), selectedItems.length - 1)];
        if (nextItem) selectItem(nextItem.id);
        else renderActivePreview();
    }

    updateBatchActionsVisibility();
    log(`已從清單移除 ${removableIds.size} 支影片（不會刪除 Eagle 原始檔）`);
    if (blockedIds.size > 0) log(`另有 ${blockedIds.size} 支正在壓縮或存檔，未移除`);
}

function handleKeyboardShortcut(event) {
    if (isInteractiveShortcutTarget(event.target)) return;
    const primaryModifier = event.ctrlKey || event.metaKey;

    if (event.code === 'Space' || (event.code === 'Enter' && !primaryModifier && !event.altKey && !event.shiftKey)) {
        if (!event.repeat) togglePreviewPlayPause();
    } else if (primaryModifier && event.code === 'ArrowLeft') {
        seekPreviewBy(-PREVIEW_KEYBOARD_SEEK_STEP);
    } else if (primaryModifier && event.code === 'ArrowRight') {
        seekPreviewBy(PREVIEW_KEYBOARD_SEEK_STEP);
    } else if (primaryModifier && event.code === 'ArrowUp') {
        adjustPreviewVolume(PREVIEW_KEYBOARD_VOLUME_STEP);
    } else if (primaryModifier && event.code === 'ArrowDown') {
        adjustPreviewVolume(-PREVIEW_KEYBOARD_VOLUME_STEP);
    } else if (primaryModifier && event.code === 'Backslash') {
        document.getElementById('estimate-size-button').click();
    } else if (primaryModifier && event.code === 'Enter') {
        document.getElementById('start-selected-button').click();
    } else if (primaryModifier && event.code === 'Delete') {
        if (activeItemId) handleDiscardClick(activeItemId);
    } else if (event.code === 'Delete' && isItemListFocusTarget(event.target)) {
        removeSelectedItemsFromList();
    } else if (primaryModifier && event.code === 'End') {
        if (activeItemId) confirmSave(activeItemId, 'replace');
    } else if (primaryModifier && event.code === 'Insert') {
        if (activeItemId) confirmSave(activeItemId, 'new');
    } else if (primaryModifier && event.code === 'PageUp') {
        zoomPreviewBy(PREVIEW_ZOOM_FACTOR);
    } else if (primaryModifier && event.code === 'PageDown') {
        zoomPreviewBy(1 / PREVIEW_ZOOM_FACTOR);
    } else if (event.code === 'ArrowUp') {
        panPreviewVertically(PREVIEW_KEYBOARD_PAN_STEP);
    } else if (event.code === 'ArrowDown') {
        panPreviewVertically(-PREVIEW_KEYBOARD_PAN_STEP);
    } else if (event.code === 'ArrowLeft') {
        stepActiveItem(-1);
    } else if (event.code === 'ArrowRight') {
        stepActiveItem(1);
    } else {
        return; // not a shortcut we handle -- don't preventDefault it
    }

    event.preventDefault();
}

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', handleKeyboardShortcut);
}

// ---- save / discard ----

function showPreview(item, outputPath, { srcMeta, outMeta, tagRules, resultLabel, processingMode, rotation }) {
    processingResults.publish({
        item, path: outputPath, srcMeta, outMeta, tagRules, resultLabel, processingMode, rotation,
    });

    getItemRow(item.id)?.classList.add('ready');

    setItemSizeChange(item.id, srcMeta?.sizeBytes ?? item.size, outMeta?.sizeBytes);
    setItemStatus(item.id, '請選擇存檔', 'preview');
    updateBatchActionsVisibility();

    // A full encode may finish while the user is comparing a sample in a
    // separate FFmpeg process. Keep the sample visible; exiting sample mode
    // will render the newly completed pending result.
    if (item.id === activeItemId && !previewController.isSampleMode()) {
        renderActivePreview(null, false, { primeFirstFrame: false });
    }
}

function setPreviewActionsDisabled(disabled) {
    document.querySelectorAll('#preview-actions button').forEach((button) => { button.disabled = disabled; });
}

function confirmSave(itemId, mode) {
    const existing = processingResults.getActiveOperation(itemId);
    if (existing) return existing;

    const pending = processingResults.getPending(itemId);
    if (!pending) return Promise.resolve();
    const { item } = pending;
    setItemStatus(itemId, '存回 Eagle 中...');
    const beforeReplace = mode === 'replace' && itemId === activeItemId
        ? async () => {
            releasePreviewMediaSources();
            // Let Chromium release Windows file handles before Eagle replaces the original file.
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        : undefined;
    let savePromise;
    savePromise = processingResults.save(itemId, mode, {
        beforeReplace,
        onTimeout: () => setItemStatus(itemId, '確認 Eagle 覆蓋結果中...'),
    }).then((outcome) => {
        if (!outcome) return outcome;
        if (outcome.reconciled) log(`Eagle 未回傳覆蓋結果，但已確認檔案完成: ${item.name}`);
        clearItemReadyState(itemId);
        if (outcome.status === 'saved-tag-failed') {
            setItemStatus(itemId, '影片完成，標籤更新失敗', 'error');
            log(`影片已存檔，但標籤更新失敗: ${item.name} - ${outcome.error.message}`);
        } else {
            setItemStatus(itemId, '完成', 'done');
            log(`完成: ${item.name}`);
        }
        return outcome;
    }).catch((error) => {
        setItemStatus(itemId, '存檔失敗', 'error');
        log(`存檔失敗: ${item.name} - ${error.message}`);
        return null;
    }).finally(() => {
        updateBatchActionsVisibility();
        if (itemId === activeItemId) renderActivePreview();
    });
    updateBatchActionsVisibility();
    if (itemId === activeItemId) setPreviewActionsDisabled(true);
    return savePromise;
}

function retryTagUpdate(itemId) {
    const existing = processingResults.getActiveOperation(itemId);
    if (existing) return existing;
    const failedUpdate = processingResults.getFailedTagUpdate(itemId);
    if (!failedUpdate) return Promise.resolve();

    const { item } = failedUpdate;
    setItemStatus(itemId, '重試標籤更新中...');

    const retryPromise = processingResults.retryTagUpdate(itemId)
        .then((outcome) => {
            setItemStatus(itemId, '完成', 'done');
            log(`標籤更新完成: ${item.name}`);
            return outcome;
        })
        .catch((error) => {
            setItemStatus(itemId, '影片完成，標籤更新失敗', 'error');
            log(`標籤更新失敗: ${item.name} - ${error.message}`);
            return null;
        })
        .finally(() => {
            updateBatchActionsVisibility();
            if (itemId === activeItemId) renderActivePreview();
        });

    updateBatchActionsVisibility();
    if (itemId === activeItemId) setPreviewActionsDisabled(true);
    return retryPromise;
}

function handleDiscardClick(itemId) {
    if (processingResults.hasActiveOperation(itemId)) return;
    const pending = processingResults.getPending(itemId);
    if (!pending) return;
    void processingResults.discard(itemId);
    clearItemReadyState(itemId);
    setItemStatus(itemId, '已捨棄', 'error');
    log(`已捨棄: ${pending.item.name}`);
    updateBatchActionsVisibility();
    if (itemId === activeItemId) renderActivePreview();
}

// ---- settings ----

// Single source of truth for the settings-key <-> DOM-id contract, shared by
// read and restore below (the sizeMode radio group is the one exception,
// handled separately since it has no single element to read a .value from).
const SETTINGS_FIELDS = [
    ['processingMode', 'processing-mode-select'],
    ['video2xModel', 'video2x-model-select'],
    ['ncnnModel', 'ncnn-model-select'],
    ['upscaleFactor', 'upscale-factor-select'],
    ['format', 'format-select'],
    ['rotation', 'rotation-select'],
    ['crf', 'crf-range'],
    ['resolution', 'resolution-select'],
    ['audioMode', 'audio-select'],
    ['preset', 'preset-select'],
    ['concurrency', 'concurrency-input'],
    ['targetSizeMB', 'target-size-input'],
    ['customLongEdge', 'custom-long-edge-input'],
    ['audioBitrateKbps', 'audio-bitrate-input'],
    ['customArgs', 'custom-args-input'],
    ['removeTags', 'remove-tags-input'],
    ['addTags', 'add-tags-input'],
];
const NUMERIC_SETTINGS_FIELDS = new Set(['upscaleFactor', 'crf', 'targetSizeMB', 'customLongEdge', 'audioBitrateKbps', 'concurrency']);

function readSettingsSnapshot() {
    const settings = {};
    for (const [key, id] of SETTINGS_FIELDS) {
        const raw = document.getElementById(id).value;
        settings[key] = NUMERIC_SETTINGS_FIELDS.has(key) ? (parseFloat(raw) || null) : raw;
    }
    settings.audioBitrateKbps = settings.audioBitrateKbps || 128;
    if (settings.processingMode === 'video2x' && !FEATURES.video2xUpscale) settings.processingMode = 'compress';
    if (settings.processingMode === 'realesrgan-ncnn' && !FEATURES.realEsrganNcnnUpscale) settings.processingMode = 'compress';
    if (settings.processingMode === 'video2x') settings.rotation = '0';
    settings.concurrency = clamp(Math.round(settings.concurrency || 1), 1, 8);
    settings.sizeMode = document.querySelector('input[name="size-mode"]:checked').value;
    settings.hwAccel = document.getElementById('hwaccel-checkbox').checked ? 'nvenc' : 'none';
    settings.video2xHardwareDecode = settings.processingMode === 'video2x'
        && /nvidia/i.test(video2xCapabilities?.devices?.[0]?.name || '');
    settings.tagRules = {
        remove: parseTagList(settings.removeTags),
        add: parseTagList(settings.addTags),
    };
    return settings;
}

function saveTagFieldsForMode(mode) {
    tagFieldsByMode[mode] = {
        removeTags: document.getElementById('remove-tags-input').value,
        addTags: document.getElementById('add-tags-input').value,
    };
}

function loadTagFieldsForMode(mode) {
    const fields = tagFieldsByMode[mode] || {};
    document.getElementById('remove-tags-input').value = fields.removeTags || '';
    document.getElementById('add-tags-input').value = fields.addTags || '';
    activeProcessingMode = mode;
}

function persistSettings() {
    saveTagFieldsForMode(activeProcessingMode);
    const snapshot = readSettingsSnapshot();
    snapshot.tagFieldsByMode = tagFieldsByMode;
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(snapshot));
}

function restoreSettings() {
    const raw = localStorage.getItem(STORAGE_KEY_SETTINGS);
    if (!raw) return;
    let saved;
    try { saved = JSON.parse(raw); } catch (_) { return; }

    // Migrate the old custom-height setting into the new orientation-neutral
    // long-edge field so an existing saved value is not silently discarded.
    if (saved.customLongEdge == null && saved.customHeight != null) {
        saved.customLongEdge = saved.customHeight;
    }

    for (const [key, id] of SETTINGS_FIELDS) {
        if (saved[key] != null) document.getElementById(id).value = saved[key];
    }
    const restoredMode = document.getElementById('processing-mode-select');
    if ((restoredMode.value === 'video2x' && !FEATURES.video2xUpscale)
        || (restoredMode.value === 'realesrgan-ncnn' && !FEATURES.realEsrganNcnnUpscale)) {
        restoredMode.value = 'compress';
    }
    if (saved.sizeMode) {
        const radio = document.querySelector(`input[name="size-mode"][value="${saved.sizeMode}"]`);
        if (radio) radio.checked = true;
    }
    // Best-effort restore -- detectAndApplyNvenc() (called after this,
    // during startup) forces this back off if NVENC isn't actually usable
    // on this machine/session, regardless of what was saved last time.
    if (saved.hwAccel === 'nvenc') document.getElementById('hwaccel-checkbox').checked = true;

    // Pre-per-mode saves only had one flat removeTags/addTags pair; seed the
    // restored mode's slot from it so that data isn't silently dropped.
    tagFieldsByMode[document.getElementById('processing-mode-select').value] = {
        removeTags: saved.removeTags || '',
        addTags: saved.addTags || '',
    };
    if (saved.tagFieldsByMode) Object.assign(tagFieldsByMode, saved.tagFieldsByMode);
    loadTagFieldsForMode(document.getElementById('processing-mode-select').value);
}

function updateConditionalFieldVisibility() {
    syncProcessingModeTabs();
    const video2xMode = FEATURES.video2xUpscale
        && document.getElementById('processing-mode-select').value === 'video2x';
    const ncnnMode = FEATURES.realEsrganNcnnUpscale
        && document.getElementById('processing-mode-select').value === 'realesrgan-ncnn';
    const metadataMode = isMetadataRotationMode(document.getElementById('processing-mode-select').value);
    const aiMode = video2xMode || ncnnMode;
    document.getElementById('upscale-factor-field').hidden = !video2xMode;
    document.getElementById('ncnn-model-field').hidden = !ncnnMode;
    document.getElementById('upscale-scale-field').hidden = !aiMode;
    if (ncnnMode) updateNcnnScaleOptions();
    document.getElementById('video2x-settings-title').hidden = !aiMode;
    document.getElementById('compression-settings-title').hidden = aiMode || metadataMode;
    document.getElementById('rotation-field').hidden = video2xMode;
    syncPreviewRotation();
    document.getElementById('video2x-status').hidden = !video2xMode;
    document.getElementById('ncnn-status').hidden = !ncnnMode;
    const installNcnnButton = document.getElementById('install-ncnn');
    installNcnnButton.hidden = !ncnnMode || ncnnReady || !ncnnClient?.executablePath;
    installNcnnButton.disabled = ncnnInstalling;
    const sizeMode = document.querySelector('input[name="size-mode"]:checked').value;
    document.getElementById('target-size-field').hidden = aiMode || metadataMode || sizeMode !== 'target-size';

    const resolution = document.getElementById('resolution-select').value;
    document.getElementById('resolution-field').hidden = metadataMode;
    document.getElementById('custom-resolution-field').hidden = resolution !== 'custom';
    document.getElementById('resolution-label').textContent = aiMode ? '輸出大小上限' : '解析度上限';
    document.getElementById('resolution-original-option').textContent = aiMode ? '沒有上限' : '保持原始';
    document.getElementById('resolution-hint').textContent = aiMode
        ? 'AI 會先依模型倍率放大；若結果超過此上限，再等比例縮小。'
        : metadataMode ? '只修改旋轉 metadata，保留原始影格尺寸。'
            : '';

    const audioMode = document.getElementById('audio-select').value;
    document.getElementById('audio-field').hidden = aiMode || metadataMode;
    document.getElementById('audio-bitrate-field').hidden = aiMode || metadataMode || audioMode !== 'bitrate';
    document.getElementById('size-mode-field').hidden = aiMode || metadataMode;
    document.getElementById('concurrency-field').hidden = aiMode || metadataMode;
    document.getElementById('custom-args-field').hidden = aiMode || metadataMode;

    // NVENC doesn't encode VP9 -- hide the option rather than let it silently
    // no-op (buildArgs() already ignores it defensively for this format too).
    const format = document.getElementById('format-select').value;
    document.getElementById('format-field').hidden = metadataMode;
    document.getElementById('hwaccel-field').hidden = metadataMode || format === 'webm-vp9';
    document.getElementById('quality-field').hidden = metadataMode || (!aiMode && sizeMode === 'target-size');
    document.getElementById('quality-label').textContent = '輸出畫質';
    document.getElementById('hwaccel-label').textContent = 'NVIDIA 編碼';
    document.getElementById('sample-test-hint').textContent = aiMode
        ? '從目前播放位置擷取 3 秒片段進行 AI 放大；可查看進度並隨時取消。'
        : metadataMode
            ? '從目前播放位置建立 3 秒串流複製片段，確認旋轉 metadata 的預覽效果。'
            : '從目前播放位置擷取 3 秒片段，測試壓縮畫質並預估輸出大小。結果可能因影片內容而有差異。';

    document.getElementById('rotation-hint').textContent = metadataMode
        ? '只修改旋轉 metadata，不重新編碼影片或音訊；輸出保留原始容器與 codec。'
        : '預覽會同步旋轉原始影片與結果影片。';

    document.getElementById('format-select').disabled = metadataMode;
    document.getElementById('resolution-select').disabled = metadataMode;
    document.querySelectorAll('input[name="size-mode"]').forEach((el) => { el.disabled = aiMode || metadataMode; });
    document.getElementById('audio-select').disabled = aiMode || metadataMode;
    document.getElementById('concurrency-input').disabled = aiMode || metadataMode;
    document.getElementById('start-button').textContent = aiMode ? 'AI 放大全部' : metadataMode ? '旋轉全部' : '壓縮全部';
    document.getElementById('start-selected-button').textContent = aiMode ? 'AI 放大選取影片' : metadataMode ? '旋轉選取影片' : '壓縮選取影片';
    document.getElementById('estimate-size-button').hidden = false;
    updateCrfValueLabel();
    updateSampleButtonState();
}

function updateCrfValueLabel() {
    const format = document.getElementById('format-select').value;
    const nvencOutput = document.getElementById('hwaccel-checkbox').checked && format !== 'webm-vp9';
    const metric = nvencOutput ? 'CQ' : 'CRF';
    document.getElementById('crf-value').textContent = `${metric} ${document.getElementById('crf-range').value}`;
}

// ---- batch run ----

function setBatchRunningUI(running) {
    const startAllButton = document.getElementById('start-button');
    const startSelectedButton = document.getElementById('start-selected-button');
    startAllButton.hidden = false;
    startSelectedButton.hidden = false;
    updateStartButtonState();
    const cancelButton = document.getElementById('cancel-button');
    const cancelSelectedButton = document.getElementById('cancel-selected-button');
    cancelButton.hidden = !running;
    cancelSelectedButton.hidden = !running;
    updateCancelButtonsState();
    updateSampleButtonState();
}

// Shared by startBatch and estimateActiveItemSize -- both need the same
// "did the user fill in the fields their mode/resolution choice requires"
// check before touching ffmpeg, just report the failure differently (log
// panel vs. the estimate result line).
function validateSettingsOrGetError(settings) {
    if (isMetadataRotationMode(settings.processingMode)) return null;
    if (settings.resolution === 'custom'
        && (!Number.isInteger(settings.customLongEdge) || settings.customLongEdge < 2 || settings.customLongEdge % 2 !== 0)) {
        return '自訂長邊必須是至少 2 的偶數整數';
    }
    if (settings.processingMode === 'video2x') {
        if (!FEATURES.video2xUpscale) return 'Video2X 功能目前未啟用';
        if (!video2xReady) return '找不到 Video2X CLI，請先安裝後重新開啟外掛';
        const availableScales = video2xCapabilities?.models?.[settings.video2xModel] || [];
        if (!availableScales.includes(settings.upscaleFactor)) return '所選 AI 模型不支援這個放大倍率';
        return null;
    }
    if (settings.processingMode === 'realesrgan-ncnn') {
        if (!FEATURES.realEsrganNcnnUpscale) return 'Real-ESRGAN NCNN 功能目前未啟用';
        if (!ncnnReady) return '找不到 Real-ESRGAN NCNN CLI 或 Photo-Small-W2xEX 模型';
        const scale = ncnnCapabilities?.models?.[settings.ncnnModel];
        if (scale !== settings.upscaleFactor) return '所選 NCNN 模型不支援這個放大倍率';
        return null;
    }
    if (settings.sizeMode === 'target-size' && !(settings.targetSizeMB > 0)) return '請填寫大於 0 的目標檔案大小';
    if (settings.audioMode === 'bitrate' && !(settings.audioBitrateKbps >= 32)) return '音訊位元率至少需要 32 kbps';
    return null;
}

function startBatch(items, scopeLabel) {
    if (currentEstimateAbortController || compressionScheduler.cancelling) return;
    const itemsToCompress = items.filter(canCompressItem);
    if (itemsToCompress.length === 0) {
        log('沒有可壓縮的影片；待確認或正在存檔的項目會先略過');
        updateStartButtonState();
        return;
    }
    const settings = readSettingsSnapshot();
    const settingsError = validateSettingsOrGetError(settings);
    if (settingsError) {
        log(settingsError);
        return;
    }
    persistSettings();

    const wasRunning = compressionScheduler.active;
    const metadataMode = isMetadataRotationMode(settings.processingMode);
    const jobs = itemsToCompress.map((item) => ({
        item,
        settings: { ...settings },
        exclusive: isAiProcessingMode(settings.processingMode),
    }));
    const concurrency = isAiProcessingMode(settings.processingMode) ? 1 : settings.concurrency;

    log(wasRunning
        ? `已加入壓縮佇列：${itemsToCompress.length} 支影片（等待 ${compressionScheduler.pendingCount + jobs.length} 支）`
        : isAiProcessingMode(settings.processingMode)
            ? `開始 AI 放大${scopeLabel}：${itemsToCompress.length} 支影片`
            : metadataMode
                ? `開始 metadata 旋轉${scopeLabel}：${itemsToCompress.length} 支影片`
            : concurrency > 1
                ? `開始壓縮${scopeLabel}：${itemsToCompress.length} 支影片（同時處理 ${concurrency} 支）`
                : `開始壓縮${scopeLabel}：${itemsToCompress.length} 支影片`);
    compressionScheduler.enqueue(jobs, { concurrency });
}

// Tests the currently active item using the selected processing mode. Encoded
// modes estimate full output size from a short sample; metadata rotation only
// creates a stream-copy sample because there is no encoded size to estimate.
async function estimateActiveItemSize() {
    const resultEl = document.getElementById('estimate-size-result');
    const item = selectedItems.find((it) => it.id === activeItemId);

    if (!item) {
        resultEl.textContent = '請先在左側選擇一支影片';
        return;
    }
    if (!ffmpegReady) {
        setEstimateResult(item.id, 'FFmpeg 尚未安裝');
        return;
    }
    const settings = readSettingsSnapshot();
    const settingsError = validateSettingsOrGetError(settings);
    if (settingsError) {
        setEstimateResult(item.id, settingsError);
        return;
    }

    const video2xMode = settings.processingMode === 'video2x';
    const ncnnMode = settings.processingMode === 'realesrgan-ncnn';
    const metadataMode = isMetadataRotationMode(settings.processingMode);
    const aiMode = video2xMode || ncnnMode;
    setEstimateResult(item.id, aiMode
        ? '擷取 3 秒片段並進行 AI 放大...'
        : metadataMode ? '建立旋轉 metadata 測試片段...' : '取樣預估中...（擷取片段試壓）');
    currentEstimateAbortController = new AbortController();
    updateSampleButtonState();
    updateStartButtonState();
    // Sample from wherever the user currently has the original scrubbed to
    // in the preview -- lets them pick the region to test, not just a fixed
    // percentage into the file.
    const sampleStartSelection = previewController.sampleStartSelection(previewVideoOriginal);
    try {
        const srcMeta = await probeOriginal(item);
        const sharedOptions = {
            inputPath: item.filePath,
            settings,
            sourceMeta: srcMeta,
            sourceExtension: item.ext,
            sampleStart: sampleStartSelection.time,
            sampleStartIsFrameTime: sampleStartSelection.isFrameTime,
            signal: currentEstimateAbortController.signal,
            onProgress: aiMode
                ? (progress) => setEstimateResult(item.id, video2xProgressText('AI 測試放大中', progress))
                : metadataMode
                    ? (progress) => setEstimateResult(item.id, `建立旋轉測試片段 ${progress.percent.toFixed(0)}%`)
                : undefined,
            onResizeProgress: video2xMode
                ? (progress) => setEstimateResult(item.id, `調整測試輸出大小中 ${progress.percent.toFixed(0)}%`)
                : undefined,
        };
        const result = await videoProcessing.estimate(sharedOptions);

        // The size estimate describes the extrapolated full video. Probe the
        // actual sample separately so its caption can show its own dimensions,
        // duration, codec, and file size without conflating the two values.
        let sampleMeta = null;
        try {
            sampleMeta = await ffmpegClient.probe(result.samplePath);
        } catch (_) {
            // The sample itself may still be playable even if metadata probing
            // fails; enterSamplePreview() retains a duration-only fallback.
        }

        if (activeItemId !== item.id) {
            // Selection moved on while this was running -- the sample no
            // longer corresponds to what's on screen, so just discard it.
            void deleteTempFile(result.samplePath);
            void deleteTempFile(result.sourcePreviewPath);
            setEstimateResult(item.id, '');
            return;
        }

        void discardCurrentSample(); // replace whatever sample (if any) was already loaded
        previewController.setSample({
            itemId: item.id,
            path: result.samplePath,
            sourcePreviewPath: result.sourcePreviewPath,
            start: result.sampleStart,
            duration: result.sampleDurationSec,
            hasAudio: result.hasAudio ?? (settings.audioMode !== 'remove' && !!srcMeta.audioCodec),
            sourceExt: item.ext,
            rotation: settings.rotation,
            meta: sampleMeta,
        });

        if (result.metadataOnly) {
            setEstimateResult(item.id, '測試完成：只修改旋轉 metadata，未重新編碼');
        } else {
            const originalBytes = item.size;
            const sizeChange = calculateSizeChange(originalBytes, result.estimatedBytes);
            setEstimateResult(item.id, sizeChange
                ? `預估輸出：約 ${formatBytes(result.estimatedBytes)}（${sizeChange.isLarger ? '增加' : '省下'} ${sizeChange.percent.toFixed(1)}%）`
                : `預估輸出：約 ${formatBytes(result.estimatedBytes)}`);
        }

        enterSamplePreview();
    } catch (err) {
        setEstimateResult(item.id, err.cancelled ? '已取消' : `預估失敗：${err.message}`);
    } finally {
        currentEstimateAbortController = null;
        updateSampleButtonState();
        updateStartButtonState();
    }
}

async function processOneItem(item, settings, signal) {
    if (signal.aborted) {
        setItemStatus(item.id, '已取消，可調整參數後重新壓縮', 'error');
        return;
    }
    if (processingResults.hasActiveOperation(item.id)) {
        setItemStatus(item.id, '正在存檔，略過重新壓縮');
        return;
    }

    try {
        const aiMode = isAiProcessingMode(settings.processingMode);
        const metadataMode = isMetadataRotationMode(settings.processingMode);
        const operationLabel = aiMode ? 'AI 放大' : metadataMode ? 'metadata 旋轉' : '壓縮';
        log(`開始 ${operationLabel}: ${item.name}`);
        setItemStatus(item.id, '分析中...');
        const srcMeta = await probeOriginal(item);
        setItemStatus(item.id, aiMode ? 'AI 放大中...' : metadataMode ? '旋轉 metadata 中 0%' : '壓縮中 0%');

        const result = await videoProcessing.process({
            item,
            settings,
            sourceMeta: srcMeta,
            sourceExtension: item.ext,
            signal,
            onProgress: (progress) => setItemStatus(item.id, aiMode
                ? video2xProgressText('AI 放大中', progress)
                : `${metadataMode ? '旋轉 metadata' : '壓縮'}中 ${progress.percent.toFixed(0)}%`),
            onResizeProgress: (progress) => setItemStatus(item.id, `調整輸出大小中 ${progress.percent.toFixed(0)}%`),
        });
        showPreview(item, result.path, {
            srcMeta: result.srcMeta,
            outMeta: result.outMeta,
            tagRules: settings.tagRules,
            resultLabel: aiMode ? 'AI 放大後' : metadataMode ? '旋轉後' : '壓縮後',
            processingMode: result.processingMode,
            rotation: settings.rotation,
        });
        log(`${operationLabel}完成，等待確認存檔: ${item.name}`);
    } catch (err) {
        if (err.cancelled) {
            setItemStatus(item.id, '已取消，可調整參數後重新壓縮', 'error');
            log(`已取消: ${item.name}`);
        } else {
            setItemStatus(item.id, '失敗', 'error');
            log(`失敗: ${item.name} - ${err.message}`);
        }
    }
}

function showTotalSavingsSummary() {
    const results = processingResults.resultEntries();

    let originalBytes = 0;
    let outputBytes = 0;
    let count = 0;
    for (const [, result] of results) {
        const before = Number(result.srcMeta?.sizeBytes);
        const after = Number(result.outMeta?.sizeBytes);
        if (!(before > 0) || !(after >= 0)) continue;
        originalBytes += before;
        outputBytes += after;
        count++;
    }

    const summary = document.getElementById('total-savings-result');
    if (count === 0 || originalBytes <= 0) {
        summary.hidden = true;
        return;
    }

    const sizeChange = calculateSizeChange(originalBytes, outputBytes);
    summary.textContent = `${count} 支影片預計${sizeChange.isLarger ? '增加' : '省下'} ${formatBytes(sizeChange.difference)}（${sizeChange.percent.toFixed(1)}%）`;
    summary.classList.toggle('larger', sizeChange.isLarger);
    summary.hidden = false;
}

function cancelSelectedCompression() {
    if (!compressionScheduler.active || compressionScheduler.cancelling) return;
    const targetIds = selectedItemIdsForAction();
    const cancelledCount = compressionScheduler.cancel(targetIds);

    if (cancelledCount > 0) log(`已取消選取的 ${cancelledCount} 支壓縮任務`);
    else log('選取的影片目前沒有排隊或執行中的壓縮任務');
}

function cancelBatch() {
    if (!compressionScheduler.active) return;
    document.getElementById('cancel-button').disabled = true;
    log('使用者已取消，正在清空佇列並中斷目前的 ffmpeg 工作...');
    compressionScheduler.cancelAll();
}

// Aborts any in-flight job and waits for it to actually stop, so nothing
// keeps running after the window closes.
function waitAtMost(promise, timeoutMs) {
    if (!promise) return Promise.resolve();
    return Promise.race([
        promise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
}

async function forceStopAllWork() {
    const batchPromise = compressionScheduler.session?.promise;
    compressionScheduler.cancelAll();
    if (currentEstimateAbortController && !currentEstimateAbortController.signal.aborted) {
        currentEstimateAbortController.abort();
    }
    await Promise.all([
        waitAtMost(batchPromise, BATCH_SHUTDOWN_TIMEOUT_MS),
        waitAtMost(activeEstimatePromise, 1500),
        waitAtMost(activeNcnnInstallPromise, BATCH_SHUTDOWN_TIMEOUT_MS),
    ]);
    await processingResults.waitForOperations();

    releasePreviewMediaSources();
    await clearAllTempPreviews();
    await discardCurrentSample();
    await waitForActiveTempCleanup();
}

function setupCompressionEvents() {
    document.getElementById('hwaccel-checkbox').addEventListener('change', () => {
        updateConditionalFieldVisibility();
    });
    document.getElementById('install-ffmpeg').addEventListener('click', async () => {
        document.getElementById('install-ffmpeg').disabled = true;
        try {
            await ffmpegClient.install();
        } finally {
            document.getElementById('install-ffmpeg').disabled = false;
            await checkFfmpeg();
            if (ffmpegReady) await detectAndApplyNvenc();
        }
    });
    document.getElementById('install-ncnn').addEventListener('click', () => {
        activeNcnnInstallPromise = installNcnn().finally(() => { activeNcnnInstallPromise = null; });
    });
    document.getElementById('start-selected-button').addEventListener('click', () => {
        const selectedIds = selectedItemIdsForAction();
        startBatch(selectedItems.filter((item) => selectedIds.has(item.id)), '選取影片');
    });
    document.getElementById('start-button').addEventListener('click', () => startBatch([...selectedItems], '全部影片'));
    document.getElementById('cancel-button').addEventListener('click', cancelBatch);
    document.getElementById('cancel-selected-button').addEventListener('click', cancelSelectedCompression);
    document.getElementById('estimate-size-button').addEventListener('click', () => {
        if (currentEstimateAbortController) {
            currentEstimateAbortController.abort();
            const button = document.getElementById('estimate-size-button');
            button.textContent = '取消中...';
            button.disabled = true;
            return;
        }
        if (previewController.isSampleMode()) {
            exitSamplePreview();
            return;
        }
        activeEstimatePromise = estimateActiveItemSize().finally(() => { activeEstimatePromise = null; });
    });
    document.getElementById('crf-range').addEventListener('input', updateCrfValueLabel);
    document.querySelectorAll('[data-processing-mode]').forEach((tab) => {
        tab.addEventListener('click', () => selectProcessingMode(tab.dataset.processingMode));
        tab.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            const tabs = Array.from(document.querySelectorAll('[data-processing-mode]:not([hidden])'));
            const current = tabs.indexOf(event.currentTarget);
            const nextIndex = event.key === 'Home'
                ? 0
                : event.key === 'End'
                    ? tabs.length - 1
                    : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            event.preventDefault();
            tabs[nextIndex].focus();
            tabs[nextIndex].click();
        });
    });
    document.getElementById('processing-mode-select').addEventListener('change', () => {
        saveTagFieldsForMode(activeProcessingMode);
        loadTagFieldsForMode(document.getElementById('processing-mode-select').value);
        syncUpscaleFactorOptionsForCurrentMode();
        updateConditionalFieldVisibility();
        updateStartButtonState();
    });
    document.getElementById('video2x-model-select').addEventListener('change', updateVideo2XScaleOptions);
    document.getElementById('ncnn-model-select').addEventListener('change', updateNcnnScaleOptions);
    document.querySelectorAll('input[name="size-mode"]').forEach((el) => el.addEventListener('change', updateConditionalFieldVisibility));
    ['resolution-select', 'audio-select', 'format-select', 'rotation-select'].forEach((id) => {
        document.getElementById(id).addEventListener('change', updateConditionalFieldVisibility);
    });
}

function setupSelectionEvents() {
    document.getElementById('item-list').addEventListener('click', (event) => {
        const li = event.target.closest('li');
        if (!li) return;
        li.focus();
        const itemId = li.dataset.id;
        if (event.shiftKey && selectionAnchorId) {
            selectRange(selectionAnchorId, itemId);
            selectItem(itemId);
            updateBatchActionsVisibility();
        } else if (event.ctrlKey || event.metaKey) {
            toggleBulkSelection(itemId);
            selectionAnchorId = itemId;
            selectItem(itemId);
            updateBatchActionsVisibility();
        } else {
            selectSingle(itemId);
        }
    });
    document.getElementById('select-all-button').addEventListener('click', () => {
        const allSelected = itemRows.size > 0 && selectedForBulk.size === itemRows.size;
        selectedForBulk = allSelected ? new Set() : new Set(itemRows.keys());
        updateBatchActionsVisibility();
        document.getElementById('item-list').focus();
    });
    document.getElementById('batch-new').addEventListener('click', () => applyBulkAction('new'));
    document.getElementById('batch-replace').addEventListener('click', () => applyBulkAction('replace'));
    document.getElementById('batch-discard').addEventListener('click', () => applyBulkAction('discard'));
    setupMarqueeSelect(document.getElementById('left-panel'), document.getElementById('marquee-select'));
    setupSelectionHelp();
    setupKeyboardShortcuts();
}

eagle.onPluginCreate(async (plugin) => {
    log(`外掛已載入 (${plugin.manifest.name} v${plugin.manifest.version})`);

    previewController.setPairs([
        {
            original: document.getElementById('preview-video-original'),
            result: document.getElementById('preview-video-result'),
        },
        {
            original: document.getElementById('preview-video-original-buffer'),
            result: document.getElementById('preview-video-result-buffer'),
        },
    ]);
    activatePreviewPair(previewController.pairAt(0));
    allPreviewVideos().forEach(trackPresentedVideoFrames);
    document.querySelector('[data-processing-mode="video2x"]').hidden = !FEATURES.video2xUpscale;
    document.querySelector('[data-processing-mode="realesrgan-ncnn"]').hidden = !FEATURES.realEsrganNcnnUpscale;
    restorePanelWidths();
    restoreSettings();
    updateCrfValueLabel();
    updateConditionalFieldVisibility();
    applyPreviewLayout(localStorage.getItem(STORAGE_KEY_PREVIEW_LAYOUT) || 'column');
    document.getElementById('preview-layout-toggle').addEventListener('click', togglePreviewLayout);

    setupCompressionEvents();
    setupSelectionEvents();

    document.getElementById('preview-actions').addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button || !activeItemId) return;
        const action = button.dataset.action;
        if (action === 'discard') handleDiscardClick(activeItemId);
        else if (action === 'retry-tags') retryTagUpdate(activeItemId);
        else confirmSave(activeItemId, action);
    });

    document.getElementById('preview-play-pause').addEventListener('click', togglePreviewPlayPause);
    originalPreviewVideos().forEach((video) => {
        video.addEventListener('play', () => {
            if (video !== previewVideoOriginal) return;
            if (previewFramePriming) return;
            updatePreviewPlayPauseIcon();
            startPreviewSyncLoop();
        });
        video.addEventListener('pause', () => {
            if (video !== previewVideoOriginal) return;
            if (previewFramePriming) return;
            updatePreviewPlayPauseIcon();
            stopPreviewSyncLoop();
        });
        video.addEventListener('ended', () => {
            if (video !== previewVideoOriginal) return;
            if (previewController.isSampleMode() && previewController.getSample()) {
                loopSamplePreview();
                return;
            }
            loopFullPreview();
        });
        // The rAF sync loop owns updates during playback. timeupdate still
        // handles paused scrubbing for whichever original buffer is visible.
        video.addEventListener('timeupdate', () => {
            if (video === previewVideoOriginal && !previewController.isSyncLoopRunning()) handlePreviewTimeUpdate();
        });
        video.addEventListener('durationchange', () => {
            if (video === previewVideoOriginal && !previewController.isSampleMode()) handlePreviewTimeUpdate();
        });
    });
    // Fallback loop signal when the encoded clip is fractionally shorter
    // than the requested sample window. Chromium can deliver an ended event
    // queued by the previous loop after the video has already sought back to
    // zero; re-check the current media state so that stale event cannot start
    // another loop and make the opening frames repeat.
    resultPreviewVideos().forEach((video) => {
        video.addEventListener('ended', () => {
            if (video !== previewVideoResult || !previewController.isSampleMode() || !previewController.getSample()) return;
            if (shouldLoopSampleResult(video)) loopSamplePreview();
        });
    });

    const seekEl = document.getElementById('preview-seek');
    seekEl.addEventListener('mousedown', () => { previewSeeking = true; });
    seekEl.addEventListener('input', handlePreviewSeekInput);
    seekEl.addEventListener('change', () => { previewSeeking = false; });
    window.addEventListener('mouseup', () => { previewSeeking = false; }); // safety net if the drag ends outside the slider

    const previewViewport = document.getElementById('preview-viewport');
    previewViewport.addEventListener('wheel', handlePreviewWheel, { passive: false });
    window.addEventListener('resize', applyPreviewZoom);
    // videoWidth/videoHeight reset on every source change, so refit once known.
    allPreviewVideos().forEach((video) => video.addEventListener('loadedmetadata', applyPreviewZoom));
    setupPreviewDrag(previewViewport);

    setupResizer(document.querySelector('.resizer[data-resizer="left"]'), document.getElementById('left-panel'), {
        min: 180,
        max: 480,
        invert: false,
        storageKey: STORAGE_KEY_LEFT_WIDTH,
    });
    setupResizer(document.querySelector('.resizer[data-resizer="right"]'), document.getElementById('right-panel'), {
        min: 240,
        max: 480,
        invert: true,
        storageKey: STORAGE_KEY_RIGHT_WIDTH,
    });

    // Force-stop any running ffmpeg job when the window is closed, instead of
    // leaving it running in the background with no way to see/cancel it, and
    // clean up any unsaved preview temp files either way.
    let readyToClose = false;
    let closeCleanupPromise = null;
    const closeDialog = document.getElementById('close-confirm-dialog');
    const closeMessage = document.getElementById('close-confirm-message');
    const closeCancelButton = document.getElementById('close-confirm-cancel');
    const closeDiscardButton = document.getElementById('close-confirm-discard');
    const beginCloseCleanup = () => {
        if (!closeCleanupPromise) {
            closeCleanupPromise = forceStopAllWork().finally(() => {
                closeCleanupPromise = null;
            });
        }
        return closeCleanupPromise;
    };

    const finishCloseAfterCleanup = () => {
        closeDiscardButton.disabled = true;
        closeCancelButton.disabled = true;
        closeMessage.textContent = '正在清理暫存檔並關閉...';
        beginCloseCleanup().finally(() => {
            readyToClose = true;
            window.onbeforeunload = null;
            closeDialog.close();
            window.close();
        });
    };

    closeCancelButton.addEventListener('click', () => closeDialog.close());
    closeDiscardButton.addEventListener('click', finishCloseAfterCleanup);
    closeDialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeDialog.close();
    });

    // Eagle exposes a plugin-specific exit hook. Keep beforeunload below for
    // the confirmation dialog, but use this hook as an additional cleanup
    // trigger whenever there are no pending results that need confirmation.
    if (typeof eagle.onPluginBeforeExit === 'function') {
        eagle.onPluginBeforeExit(() => {
            if (processingResults.pendingCount() === 0) void beginCloseCleanup();
        });
    }

    window.onbeforeunload = (event) => {
        if (readyToClose) return; // second pass, after cleanup: let it close
        if (!compressionScheduler.active && !currentEstimateAbortController && !previewController.getSample()
            && !activeNcnnInstallPromise
            && !processingResults.hasResults() && !processingResults.hasActiveOperations()
            && activeTempCleanupPromises.size === 0) return; // nothing to clean up

        event.preventDefault();
        event.returnValue = false;

        const pendingCount = processingResults.pendingCount();
        if (pendingCount > 0) {
            closeMessage.textContent = `尚有 ${pendingCount} 支已完成的輸出尚未儲存。關閉後會刪除這些結果，原始影片不受影響。`;
            closeDiscardButton.disabled = false;
            closeCancelButton.disabled = false;
            if (!closeDialog.open) closeDialog.showModal();
            return false;
        }

        finishCloseAfterCleanup();
        return false;
    };

    // Independent: one reads the current Eagle selection, the other checks
    // the FFmpeg dependency plugin -- no reason to pay their latency serially.
    await Promise.all([loadSelectedItems(), checkFfmpeg(), checkVideo2X(), checkNcnn()]);
    // NVENC detection needs a working ffmpeg binary to test against.
    if (ffmpegReady) await detectAndApplyNvenc();
    globalThis.__EAGLE_COMPRESS_BOOTED__ = true;
    // Orphan cleanup is maintenance work; never make initial selection or
    // FFmpeg readiness wait for a large/locked Windows temp directory.
    void cleanupOrphanedTempFilesAtStartup();
});

eagle.onPluginRun(async () => {
    await loadSelectedItems();
});
})();
