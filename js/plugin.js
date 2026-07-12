const STORAGE_KEY_LEFT_WIDTH = 'video-compressor:leftWidth';
const STORAGE_KEY_RIGHT_WIDTH = 'video-compressor:rightWidth';
const STORAGE_KEY_SETTINGS = 'video-compressor:settings';
const STORAGE_KEY_PREVIEW_LAYOUT = 'video-compressor:previewLayout';

const ffmpegClient = new FFmpegClient();
const eagleSaveService = new EagleSaveService(eagle);
const itemStateStore = new ItemStateStore();

let ffmpegReady = false;
let selectedItems = [];
let currentAbortController = null;
let activeBatchPromise = null;
let resolveActiveBatch = null;
let compressionQueue = []; // [{ item, settings }], settings are snapshotted when enqueued
let queuedCompressionItemIds = new Set();
let runningCompressionTasks = new Map(); // itemId -> { promise, controller }
let schedulerConcurrency = 1;
let compressionCancelling = false;
let currentEstimateAbortController = null;
let activeEstimatePromise = null;
let activeSavePromises = new Map(); // itemId -> in-flight Eagle add/replace promise
let bulkActionInProgress = false;
let probeCache = new Map(); // itemId -> Promise<srcMeta>, memoized ffprobe of the *original* file
let estimateResults = new Map(); // itemId -> latest size-estimate status/result text
let itemRows = new Map(); // itemId -> <li> element, grown via appendItemRows() as new items are queued
let selectedForBulk = new Set(); // itemIds selected via click/ctrl+click/shift+click
let selectionAnchorId = null; // last non-shift click, range base for shift+click
let activeItemId = null;
let previewVideoOriginal = null; // cached in onPluginCreate; static element, never recreated
let previewVideoOriginalPrimary = null;
let previewVideoOriginalBuffer = null; // pre-seeked sample-loop buffer; alternates with primary
let previewVideoResult = null;
let previewVideoResultPrimary = null;
let previewVideoResultBuffer = null; // paired with the original buffer for gapless sample loops
let previewZoom = { scale: 1, tx: 0, ty: 0 }; // shared by both panes -- one zoom/pan state, not per-video
let previewSeeking = false; // true while the user is dragging the shared seek bar, so timeupdate doesn't fight the drag
let previewMode = 'normal'; // 'normal' | 'sample' -- see enterSamplePreview()/exitSamplePreview()
let currentSample = null; // sample path/timeline/audio plus source format used by the loop strategy
let previewPlayRequestId = 0; // invalidates async ready/seek waits when playback is paused or reloaded
let previewPlayPending = false;
let sampleLoopInProgress = false;
let sampleLoopGeneration = 0;
let preparedSamplePair = null;
let previewResyncInProgress = false;
const previewPresentedMediaTimes = new WeakMap();
let cancelPendingFrameWait = null;
let pendingVideoReadyCancels = new Set();
let previewFramePriming = false;

function fileUrlFor(localPath) {
    return require('url').pathToFileURL(localPath).href;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function deleteTempFile(path, attemptsLeft = 3) {
    if (!path) return;
    require('fs').unlink(path, (err) => {
        if (!err || err.code === 'ENOENT' || attemptsLeft <= 1) return;
        // Chromium can briefly retain a handle after a video src changes.
        // Retry instead of permanently leaking a potentially large output.
        setTimeout(() => deleteTempFile(path, attemptsLeft - 1), 250);
    });
}

function getItemRow(itemId) {
    return itemRows.get(itemId);
}

function discardPendingResult(itemId) {
    const pending = itemStateStore.discardPending(itemId);
    if (!pending) return;
    deleteTempFile(pending.path);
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
        shouldStart: (event) => event.button === 0 && !event.target.closest('li, button, input, summary'),
        onStart: (event) => {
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
            if (!draggedEnough) {
                selectedForBulk = new Set(); // plain click on empty list space clears the selection
                updateBatchActionsVisibility();
            }
        },
    });
}

function clearAllTempPreviews() {
    for (const result of itemStateStore.clearResults()) deleteTempFile(result.path);
    updateBatchActionsVisibility();
}

function setBatchButtonsDisabled(disabled) {
    document.getElementById('batch-new').disabled = disabled;
    document.getElementById('batch-replace').disabled = disabled;
    document.getElementById('batch-discard').disabled = disabled;
}

function updateBatchActionsVisibility() {
    const bar = document.getElementById('batch-actions');
    const pendingCount = itemStateStore.pendingCount();
    bar.hidden = pendingCount === 0;
    document.getElementById('pending-count').textContent = pendingCount;

    itemRows.forEach((li, id) => li.classList.toggle('bulk-selected', selectedForBulk.has(id)));

    const actionableCount = Array.from(selectedForBulk)
        .filter((id) => itemStateStore.hasPending(id) && !activeSavePromises.has(id)).length;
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
        .filter((id) => itemStateStore.hasPending(id) && !activeSavePromises.has(id));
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
    row.textContent = text;
    row.className = `item-status ${kind || ''}`.trim();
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

// Runs the real (throwaway) NVENC test encode and reflects the result on the
// checkbox -- disables + force-unchecks it when hardware encoding isn't
// actually usable this session, rather than letting the user hit a
// per-item ffmpeg failure only once they click start.
async function detectAndApplyNvenc() {
    const checkbox = document.getElementById('hwaccel-checkbox');
    const status = document.getElementById('hwaccel-status');
    status.textContent = '偵測 NVIDIA 顯卡加速中...';

    const available = await ffmpegClient.detectNvenc();
    checkbox.disabled = !available;
    status.textContent = available
        ? '偵測到可用的 NVENC 硬體編碼'
        : '未偵測到可用的 NVENC，將使用 CPU 軟體編碼';
    if (!available) {
        checkbox.checked = false;
        const reason = ffmpegClient.getNvencError();
        if (reason) log(`NVENC 偵測失敗: ${reason}`);
    }
}

// Shared readiness gate for both compression scopes. Item-specific pending
// and saving state is handled separately by canCompressItem().
function canStart() {
    return ffmpegReady && !currentEstimateAbortController && !compressionCancelling;
}

function canCompressItem(item) {
    return !!item
        && !itemStateStore.hasPending(item.id)
        && !activeSavePromises.has(item.id)
        && !queuedCompressionItemIds.has(item.id)
        && !runningCompressionTasks.has(item.id);
}

function selectedItemIdsForAction() {
    return selectedForBulk.size > 0
        ? new Set(selectedForBulk)
        : new Set(activeItemId ? [activeItemId] : []);
}

function updateCancelButtonsState() {
    const selectedIds = selectedItemIdsForAction();
    const hasSelectedTask = Array.from(selectedIds).some((id) => (
        queuedCompressionItemIds.has(id) || (
            runningCompressionTasks.has(id) && !runningCompressionTasks.get(id).controller.signal.aborted
        )
    ));
    document.getElementById('cancel-selected-button').disabled = !hasSelectedTask || compressionCancelling;
    document.getElementById('cancel-button').disabled = !activeBatchPromise || compressionCancelling;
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
    status.textContent = '等待中';
    info.append(name, status);
    li.append(thumbnail, info);
    return li;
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
    const newItems = freshlySelected.filter((it) => !existingIds.has(it.id));
    if (newItems.length === 0) return;

    const hadItemsBefore = selectedItems.length > 0;
    selectedItems.push(...newItems);
    appendItemRows(newItems);
    if (!activeItemId) selectItem(newItems[0].id);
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

// ---- middle panel: synced dual video preview (original + result) ----

let previewResultAvailable = false; // whether the currently active item has a compressed result to show/sync
let previewDurationSec = 0; // ffprobe fallback when Chromium reports 0/Infinity (common while WebM metadata loads)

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
}

function togglePreviewLayout() {
    const isRow = document.getElementById('preview-viewport').classList.contains('layout-row');
    applyPreviewLayout(isRow ? 'column' : 'row');
}

// ---- zoom / pan (one shared state, applied identically to both panes) ----

const PREVIEW_ZOOM_MIN = 1;
const PREVIEW_ZOOM_MAX = 12;
const PREVIEW_ZOOM_FACTOR = 1.35; // multiplicative step per wheel tick
const PREVIEW_KEYBOARD_PAN_STEP = 120;

function applyPreviewZoom() {
    const transform = `translate(${previewZoom.tx}px, ${previewZoom.ty}px) scale(${previewZoom.scale})`;
    previewVideoOriginalPrimary.style.transform = transform;
    previewVideoOriginalBuffer.style.transform = transform;
    resultPreviewVideos().forEach((video) => { video.style.transform = transform; });
}

function resetPreviewZoom() {
    previewZoom = { scale: 1, tx: 0, ty: 0 };
    applyPreviewZoom();
}

function zoomPreviewBy(factor) {
    const previousScale = previewZoom.scale;
    const nextScale = clamp(previousScale * factor, PREVIEW_ZOOM_MIN, PREVIEW_ZOOM_MAX);
    if (nextScale === PREVIEW_ZOOM_MIN) {
        previewZoom.tx = 0;
        previewZoom.ty = 0;
    } else {
        const panRatio = nextScale / previousScale;
        previewZoom.tx *= panRatio;
        previewZoom.ty *= panRatio;
    }
    previewZoom.scale = nextScale;
    applyPreviewZoom();
}

function panPreviewVertically(deltaY) {
    previewZoom.ty += deltaY;
    applyPreviewZoom();
}

function handlePreviewWheel(event) {
    event.preventDefault();
    zoomPreviewBy(event.deltaY < 0 ? PREVIEW_ZOOM_FACTOR : 1 / PREVIEW_ZOOM_FACTOR);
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
            originTx = previewZoom.tx;
            originTy = previewZoom.ty;
            viewport.classList.add('dragging');
        },
        onMove: (event) => {
            previewZoom.tx = originTx + (event.clientX - startX);
            previewZoom.ty = originTy + (event.clientY - startY);
            applyPreviewZoom();
        },
        onEnd: () => viewport.classList.remove('dragging'),
    });
}

// ---- synced playback controls (one control bar drives both videos) ----

function updatePreviewPlayPauseIcon() {
    const button = document.getElementById('preview-play-pause');
    const state = previewVideoOriginal.paused && !previewPlayPending ? 'play' : 'pause';
    const label = state === 'play' ? '播放' : '暫停';
    button.dataset.state = state;
    button.setAttribute('aria-label', label);
    button.title = label;
}

function updatePreviewAudioSource(resultHasAudio) {
    const useResultAudio = previewResultAvailable && resultHasAudio;
    originalPreviewVideos().forEach((video) => { video.muted = useResultAudio; });
    resultPreviewVideos().forEach((video) => { video.muted = !useResultAudio; });
}

// A readyState check alone is insufficient after assigning currentTime:
// Chromium can retain HAVE_FUTURE_DATA while an asynchronous seek is still
// in progress. Starting then is what lets one side resume at the old time.
function waitForPreviewVideoReady(video) {
    if (!video.seeking && video.readyState >= video.HAVE_FUTURE_DATA) return Promise.resolve();

    return new Promise((resolve, reject) => {
        let timer;
        const cleanup = () => {
            clearTimeout(timer);
            video.removeEventListener('canplay', checkReady);
            video.removeEventListener('seeked', checkReady);
            video.removeEventListener('error', onError);
            pendingVideoReadyCancels.delete(cancel);
        };
        const checkReady = () => {
            if (video.seeking || video.readyState < video.HAVE_FUTURE_DATA) return;
            cleanup();
            resolve();
        };
        const onError = () => {
            cleanup();
            reject(video.error || new Error('影片無法播放'));
        };
        const cancel = () => {
            cleanup();
            const error = new Error('預覽載入已取消');
            error.code = 'MEDIA_CANCELLED';
            reject(error);
        };
        video.addEventListener('canplay', checkReady);
        video.addEventListener('seeked', checkReady);
        video.addEventListener('error', onError, { once: true });
        pendingVideoReadyCancels.add(cancel);
        timer = setTimeout(() => {
            cleanup();
            const error = new Error('影片載入逾時');
            error.code = 'MEDIA_TIMEOUT';
            reject(error);
        }, 10000);
    });
}

function cancelPendingVideoReadyWaits() {
    for (const cancel of Array.from(pendingVideoReadyCancels)) cancel();
}

// play() resolves when the media element enters the playing state, which can
// still be before Chromium submits the first decoded frame to the compositor.
// Waiting for the video-frame callback prevents the freshly encoded side from
// visibly starting behind an original whose paused frame is already rendered.
function waitForPresentedVideoFrame(video) {
    if (typeof video.requestVideoFrameCallback !== 'function') return Promise.resolve();

    return new Promise((resolve) => {
        let frameCallbackId;
        const finish = () => {
            if (frameCallbackId !== undefined && typeof video.cancelVideoFrameCallback === 'function') {
                video.cancelVideoFrameCallback(frameCallbackId);
            }
            if (cancelPendingFrameWait === finish) cancelPendingFrameWait = null;
            resolve();
        };
        cancelPendingFrameWait?.();
        cancelPendingFrameWait = finish;
        frameCallbackId = video.requestVideoFrameCallback(finish);
    });
}

function trackPresentedVideoFrames(video) {
    if (typeof video.requestVideoFrameCallback !== 'function') return;
    const track = (_now, metadata) => {
        previewPresentedMediaTimes.set(video, metadata.mediaTime);
        video.requestVideoFrameCallback(track);
    };
    video.requestVideoFrameCallback(track);
}

function presentedVideoTime(video) {
    if (video.paused || video.seeking) return video.currentTime;
    return previewPresentedMediaTimes.get(video) ?? video.currentTime;
}

function originalPreviewVideos() {
    return [previewVideoOriginalPrimary, previewVideoOriginalBuffer].filter(Boolean);
}

function resultPreviewVideos() {
    return [previewVideoResultPrimary, previewVideoResultBuffer].filter(Boolean);
}

function activePreviewPair() {
    const usesPrimary = previewVideoOriginal === previewVideoOriginalPrimary;
    return {
        original: previewVideoOriginal,
        result: usesPrimary ? previewVideoResultPrimary : previewVideoResultBuffer,
    };
}

function inactivePreviewPair() {
    const usesPrimary = previewVideoOriginal === previewVideoOriginalPrimary;
    return usesPrimary
        ? { original: previewVideoOriginalBuffer, result: previewVideoResultBuffer }
        : { original: previewVideoOriginalPrimary, result: previewVideoResultPrimary };
}

function activatePreviewPair(pair) {
    previewVideoOriginal = pair.original;
    previewVideoResult = pair.result;
    originalPreviewVideos().forEach((video) => { video.hidden = video !== pair.original; });
    resultPreviewVideos().forEach((video) => { video.hidden = video !== pair.result; });
    applyPreviewZoom();
}

function activateOriginalPreviewVideo(video) {
    const result = video === previewVideoOriginalPrimary ? previewVideoResultPrimary : previewVideoResultBuffer;
    activatePreviewPair({ original: video, result });
}

function setVideoTime(video, seconds, tolerance = 0.001) {
    if (Math.abs(video.currentTime - seconds) > tolerance) video.currentTime = seconds;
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
    if (!video || !currentSample) return;
    const sample = currentSample;
    video.pause();
    video.playbackRate = 1;
    const seekToSampleStart = () => {
        if (currentSample === sample) setVideoTime(video, sample.start, 0.01);
    };
    if (video.readyState === video.HAVE_NOTHING) {
        video.addEventListener('loadedmetadata', seekToSampleStart, { once: true });
    } else {
        seekToSampleStart();
    }
}

async function prepareSampleLoopPair() {
    const generation = sampleLoopGeneration;
    const sample = currentSample;
    const pair = inactivePreviewPair();
    preparedSamplePair = null;
    if (!shouldUseSampleLoopBuffer(currentSample)) {
        pair.original.removeAttribute('src');
        pair.original.load();
        pair.result.removeAttribute('src');
        pair.result.load();
        return false;
    }
    pair.original.src = previewVideoOriginal.currentSrc || previewVideoOriginal.src;
    pair.result.src = fileUrlFor(sample.path);
    primeSampleOriginal(pair.original);
    const seekResultToStart = () => setVideoTime(pair.result, 0, 0.01);
    if (pair.result.readyState === pair.result.HAVE_NOTHING) {
        pair.result.addEventListener('loadedmetadata', seekResultToStart, { once: true });
    } else {
        seekResultToStart();
    }
    try {
        await Promise.all([pair.original, pair.result].map(waitForPreviewVideoReady));
        if (generation !== sampleLoopGeneration || sample !== currentSample || pair.original === previewVideoOriginal) return false;
        preparedSamplePair = pair;
        return true;
    } catch (_) {
        return false;
    }
}

function shouldUseSampleLoopBuffer(sample) {
    return !!sample && String(sample.sourceExt || '').toLowerCase() !== 'webm';
}

function takePreparedSamplePair() {
    const pair = preparedSamplePair;
    if (!pair || pair.original === previewVideoOriginal) return null;
    const ready = [pair.original, pair.result].every((video) => (
        video.readyState >= video.HAVE_FUTURE_DATA && !video.seeking
    ));
    if (!ready || Math.abs(pair.original.currentTime - currentSample.start) > 0.1 || pair.result.currentTime > 0.1) return null;
    preparedSamplePair = null;
    return pair;
}

function pausePreviewPlayback() {
    previewPlayRequestId++;
    previewPlayPending = false;
    cancelPendingVideoReadyWaits();
    cancelPendingFrameWait?.();
    originalPreviewVideos().forEach((video) => video.pause());
    resultPreviewVideos().forEach((video) => video.pause());
    originalPreviewVideos().forEach((video) => { video.playbackRate = 1; });
    resultPreviewVideos().forEach((video) => { video.playbackRate = 1; });
    updatePreviewPlayPauseIcon();
}

function releasePreviewMediaSources() {
    pausePreviewPlayback();
    originalPreviewVideos().forEach((video) => {
        video.removeAttribute('src');
        video.load();
    });
    resultPreviewVideos().forEach((video) => {
        video.removeAttribute('src');
        video.load();
    });
}

async function playPreviewInSync() {
    const videos = previewResultAvailable ? [previewVideoOriginal, previewVideoResult] : [previewVideoOriginal];
    const requestId = ++previewPlayRequestId;
    previewPlayPending = true;
    updatePreviewPlayPauseIcon();

    try {
        await Promise.all(videos.map(waitForPreviewVideoReady));
        if (requestId !== previewPlayRequestId) return;

        // Start the result first and wait for its first frame to reach the
        // compositor. play() alone can resolve one or more frames earlier.
        if (previewResultAvailable) {
            await previewVideoResult.play();
            await waitForPresentedVideoFrame(previewVideoResult);
            if (requestId !== previewPlayRequestId) {
                previewVideoResult.pause();
                return;
            }
        }
        await previewVideoOriginal.play();
    } catch (err) {
        cancelPendingVideoReadyWaits();
        // A newer pause/play request or a source reload commonly rejects the
        // old play promise. The next request owns the visible state.
        if (requestId === previewPlayRequestId) {
            previewVideoOriginal.pause();
            previewVideoResult.pause();
            if (err.code === 'MEDIA_TIMEOUT') log('預覽載入逾時，請確認影片格式是否受支援');
        }
    } finally {
        if (requestId === previewPlayRequestId) {
            previewPlayPending = false;
            updatePreviewPlayPauseIcon();
        }
    }
}

function togglePreviewPlayPause() {
    if (previewPlayPending || !previewVideoOriginal.paused) {
        pausePreviewPlayback();
    } else {
        playPreviewInSync();
    }
}

// The seek bar/time display operate over this window of the *original*
// video's timeline -- the whole thing in normal mode, or just the sampled
// slice while comparing a size-estimate sample (see enterSamplePreview()).
function currentPreviewWindow() {
    if (previewMode === 'sample' && currentSample) {
        return { start: currentSample.start, duration: currentSample.duration };
    }
    const mediaDuration = previewVideoOriginal.duration;
    return {
        start: 0,
        duration: Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : previewDurationSec,
    };
}

function seekPreviewTo(seconds) {
    previewVideoOriginal.playbackRate = 1;
    previewVideoResult.playbackRate = 1;
    setVideoTime(previewVideoOriginal, seconds);
    if (previewResultAvailable) {
        // In sample mode the result is a short clip of just that slice, on
        // its own 0-based timeline -- offset by the window's start instead
        // of mirroring the original's absolute time.
        setVideoTime(previewVideoResult, previewMode === 'sample' ? seconds - currentSample.start : seconds);
    }
}

function previewDriftPlaybackRate(drift) {
    if (Math.abs(drift) < 0.03) return 1;
    return clamp(1 + drift * 0.2, 0.95, 1.05);
}

async function resyncPreviewPair(originalTime, resultTime) {
    if (previewResyncInProgress || sampleLoopInProgress) return;
    previewResyncInProgress = true;
    const pair = activePreviewPair();
    const wasPlaying = previewPlayPending || !pair.original.paused;
    pair.original.pause();
    pair.result.pause();
    setVideoTime(pair.original, originalTime);
    setVideoTime(pair.result, resultTime);
    try {
        await Promise.all([pair.original, pair.result].map(waitForPreviewVideoReady));
        if (wasPlaying && pair.original === previewVideoOriginal) await playPreviewInSync();
    } catch (_) {
        // A newer seek, pause, or source change owns the visible state.
    } finally {
        previewResyncInProgress = false;
    }
}

function handlePreviewSeekInput() {
    const { start, duration } = currentPreviewWindow();
    if (duration <= 0) return;
    const fraction = parseInt(document.getElementById('preview-seek').value, 10) / 1000;
    seekPreviewTo(start + fraction * duration);
}

// Sample mode only: previewVideoOriginal is still the *full* original file
// (never clipped), so left alone it would keep playing straight past the
// sampled slice while previewVideoResult -- the short sample clip -- hits
// its own end and stops. Jumps both back to the start of the window and
// keeps playing if they were. Both possible end signals share this guarded
// path, so a result 'ended' event arriving beside the original's boundary
// check cannot start a second overlapping seek/play cycle.
async function loopSamplePreview() {
    if (sampleLoopInProgress || previewMode !== 'sample' || !currentSample) return;
    sampleLoopInProgress = true;
    const wasPlaying = previewPlayPending || !previewVideoOriginal.paused;
    // Pause *before* seeking, not while still playing: the original's own
    // seek can be slow (its GOP is whatever the source file already has),
    // and seeking a still-playing video races with the drift-correction rAF
    // loop above -- it keeps reading previewVideoOriginal.currentTime every
    // frame and, while that seek is still settling, was yanking the
    // just-reset previewVideoResult back toward the *old* (near-the-end)
    // position, hitting its 'ended' event again immediately and re-entering
    // this function -- an infinite stutter loop, with the original never
    // visibly landing back at the start because its seek kept getting
    // raced. Pausing first also stops the rAF loop outright (see the 'pause'
    // listener below), so nothing reads currentTime again until both videos
    // are deliberately restarted together via playPreviewInSync().
    pausePreviewPlayback();
    const nextPair = takePreparedSamplePair();
    if (nextPair) activatePreviewPair(nextPair);
    seekPreviewTo(currentSample.start);
    try {
        if (wasPlaying) await playPreviewInSync();
        if (previewMode === 'sample' && shouldUseSampleLoopBuffer(currentSample)) prepareSampleLoopPair();
    } finally {
        sampleLoopInProgress = false;
    }
}

// Drives the seek bar/time text from the original's natural playback (the
// "primary" video), and nudges the result back in line if it's drifted --
// different codecs decode at slightly different real-world speeds, so even
// starting perfectly in sync they walk apart over a long clip.
function handlePreviewTimeUpdate() {
    const { start, duration } = currentPreviewWindow();
    const relativeTime = clamp(previewVideoOriginal.currentTime - start, 0, duration || 0);

    // The original is the master clock. Its sample boundary is the primary
    // loop signal; the result's ended event below remains a fallback for
    // small container-duration differences.
    if (previewMode === 'sample' && duration > 0 && relativeTime >= duration) {
        loopSamplePreview();
        return;
    }

    if (!previewSeeking && duration > 0) {
        document.getElementById('preview-seek').value = String(Math.round((relativeTime / duration) * 1000));
    }
    document.getElementById('preview-time').textContent = `${formatDuration(relativeTime)} / ${formatDuration(duration)}`;

    if (previewResultAvailable) {
        const originalPresentedTime = presentedVideoTime(previewVideoOriginal);
        const targetResultTime = previewMode === 'sample'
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
let previewSyncFrameId = null;

function previewSyncTick() {
    if (previewSyncFrameId === null) return;
    handlePreviewTimeUpdate();
    // handlePreviewTimeUpdate() can pause for a sample loop. Do not revive
    // the animation loop after stopPreviewSyncLoop() cleared its id.
    if (previewSyncFrameId === null) return;
    previewSyncFrameId = requestAnimationFrame(previewSyncTick);
}

function startPreviewSyncLoop() {
    if (previewSyncFrameId !== null) return;
    previewSyncFrameId = requestAnimationFrame(previewSyncTick);
}

function stopPreviewSyncLoop() {
    if (previewSyncFrameId !== null) cancelAnimationFrame(previewSyncFrameId);
    previewSyncFrameId = null;
}

function shouldLoopSampleResult(video) {
    const remaining = video.duration - video.currentTime;
    return video.ended || (Number.isFinite(remaining) && remaining <= 0.05);
}

// ---- sample-estimate comparison mode ----

function discardCurrentSample() {
    if (!currentSample) return;
    deleteTempFile(currentSample.path);
    currentSample = null;
}

function updateSampleButtonState() {
    const button = document.getElementById('estimate-size-button');
    button.textContent = previewMode === 'sample' ? '結束測試比對' : '測試壓縮';
    button.disabled = !!currentEstimateAbortController;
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
    if (!currentSample) return;
    previewMode = 'sample';

    const item = selectedItems.find((it) => it.id === activeItemId);
    document.getElementById('preview-title').textContent = item ? `${item.name}.${item.ext}（試壓片段比對中）` : '';
    updateSampleButtonState();
    document.getElementById('preview-actions').hidden = true;
    document.getElementById('preview-compare').hidden = true;
    document.getElementById('preview-tag-result').textContent = '試壓片段';
    document.getElementById('preview-meta-result').textContent = `試壓片段　${formatDuration(currentSample.duration)}`;

    document.getElementById('preview-result-placeholder').hidden = true;
    previewVideoResult.hidden = false;
    previewVideoResult.src = fileUrlFor(currentSample.path);
    previewResultAvailable = true;
    updatePreviewAudioSource(currentSample.hasAudio);

    applyPreviewZoom();
    pausePreviewPlayback();
    seekPreviewTo(currentSample.start);
    sampleLoopGeneration++;
    prepareSampleLoopPair();
    updatePreviewPlayPauseIcon();
}

function resetSampleMode() {
    sampleLoopGeneration++;
    preparedSamplePair = null;
    previewMode = 'normal';
    updateSampleButtonState();
    discardCurrentSample();
}

// Returns to whatever the item's real state actually is (a pending/saved
// result, or original-only) -- renderActivePreview() derives that fresh
// rather than trying to restore a snapshot of "what it looked like before".
function exitSamplePreview() {
    if (previewMode !== 'sample') return;
    const resumeTime = previewVideoOriginal.currentTime;
    resetSampleMode();
    renderActivePreview(resumeTime, true);
}

function renderActivePreview(resumeTime = null, preserveZoom = false) {
    // Any other reason to re-render (item switch, a real result arriving,
    // save/discard, etc.) invalidates whatever sample was being compared.
    if (previewMode === 'sample') resetSampleMode();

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

    activateOriginalPreviewVideo(previewVideoOriginalPrimary);
    if (preserveZoom) applyPreviewZoom();
    else resetPreviewZoom();
    pausePreviewPlayback();

    const item = selectedItems.find((it) => it.id === activeItemId);
    if (!item) {
        previewDurationSec = 0;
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
        originalPreviewVideos().forEach((video) => video.removeAttribute('src'));
        previewVideoResult.removeAttribute('src');
        previewResultAvailable = false;
        updatePreviewAudioSource(false);
        return;
    }

    const estimateText = estimateResults.get(item.id) || '';
    document.getElementById('estimate-size-result').textContent = estimateText;
    document.getElementById('estimate-size-result').classList.toggle('larger', estimateText.includes('（增加'));

    const pending = itemStateStore.getPending(item.id);
    const result = itemStateStore.getResult(item.id);
    const failedTagUpdate = !!itemStateStore.getFailedTagUpdate(item.id);
    const requestedItemId = item.id;

    emptyPlaceholder.hidden = true;
    originalPane.hidden = false;
    resultPane.hidden = false; // stays visible even with no result yet, showing the "尚未壓縮" placeholder -- keeps the two-row layout stable
    controls.hidden = false;
    actions.hidden = !pending && !failedTagUpdate;
    actions.querySelectorAll('[data-action="new"], [data-action="replace"], [data-action="discard"]')
        .forEach((button) => { button.hidden = !pending; });
    actions.querySelector('[data-action="retry-tags"]').hidden = !failedTagUpdate;
    setPreviewActionsDisabled(activeSavePromises.has(item.id));
    document.getElementById('preview-tag-result').textContent = '壓縮後'; // undo enterSamplePreview()'s relabel, if any

    title.textContent = `${item.name}.${item.ext}`;
    previewDurationSec = 0;
    document.getElementById('preview-seek').value = '0';
    document.getElementById('preview-time').textContent = '0:00 / 0:00';
    updatePreviewPlayPauseIcon();

    originalPlaceholder.hidden = true;
    previewVideoOriginalPrimary.hidden = false;
    document.getElementById('preview-play-pause').disabled = false;
    document.getElementById('preview-seek').disabled = false;
    previewVideoOriginalPrimary.onerror = () => {
        if (activeItemId !== requestedItemId) return;
        pausePreviewPlayback();
        previewVideoOriginalPrimary.hidden = true;
        originalPlaceholder.hidden = false;
        document.getElementById('preview-play-pause').disabled = true;
        document.getElementById('preview-seek').disabled = true;
        metaOriginal.textContent = '瀏覽器不支援此影片格式';
    };
    previewVideoOriginalPrimary.onloadedmetadata = () => {
        if (activeItemId !== requestedItemId) return;
        if (!restorePreviewTime(previewVideoOriginalPrimary, resumeTime)) {
            primeFirstPreviewFrame(previewVideoOriginalPrimary);
        }
    };
    previewVideoOriginalPrimary.onloadeddata = () => {
        if (activeItemId !== requestedItemId) return;
        originalPlaceholder.hidden = true;
        presentFirstPreviewFrame(previewVideoOriginalPrimary).catch(() => {});
    };
    previewVideoOriginalPrimary.src = fileUrlFor(item.filePath);
    previewVideoOriginalBuffer.removeAttribute('src');
    metaOriginal.textContent = '讀取中...';
    probeOriginal(item).then((srcMeta) => {
        if (activeItemId !== requestedItemId) return; // selection moved on before this resolved
        previewDurationSec = srcMeta.durationSec || 0;
        metaOriginal.textContent = metaLine({ ...srcMeta, sizeBytes: item.size });
        handlePreviewTimeUpdate();
    }).catch(() => {
        if (activeItemId !== requestedItemId) return;
        metaOriginal.textContent = '讀取影片資訊失敗';
    });

    previewResultAvailable = !!result;
    updatePreviewAudioSource(!!result?.outMeta?.audioCodec);
    if (result) {
        resultPlaceholder.hidden = true;
        previewVideoResult.hidden = false;
        previewVideoResult.onloadedmetadata = () => {
            if (activeItemId !== requestedItemId) return;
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
    previewVideoResultBuffer.removeAttribute('src');
    previewVideoResultBuffer.load();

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

function isTypingTarget(el) {
    return el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA';
}

function seekPreviewBy(deltaSeconds) {
    const { start, duration } = currentPreviewWindow();
    if (duration <= 0) return;
    seekPreviewTo(clamp(previewVideoOriginal.currentTime + deltaSeconds, start, start + duration));
    handlePreviewTimeUpdate();
}

function adjustPreviewVolume(delta) {
    const volume = clamp(previewVideoResult.volume + delta, 0, 1);
    [...originalPreviewVideos(), ...resultPreviewVideos()].forEach((video) => { video.volume = volume; });
    document.getElementById('preview-volume').textContent = `音量 ${Math.round(volume * 100)}%`;
}

function removeSelectedItemsFromList() {
    const requestedIds = selectedForBulk.size > 0
        ? new Set(selectedForBulk)
        : new Set(activeItemId ? [activeItemId] : []);
    if (requestedIds.size === 0) return;

    const blockedIds = new Set(Array.from(requestedIds).filter((id) => (
        runningCompressionTasks.has(id) || activeSavePromises.has(id)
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
        if (previewMode === 'sample') resetSampleMode();
        releasePreviewMediaSources();
    }

    compressionQueue = compressionQueue.filter(({ item }) => !removableIds.has(item.id));
    for (const itemId of removableIds) {
        queuedCompressionItemIds.delete(itemId);
        discardPendingResult(itemId);
        const state = itemStateStore.remove(itemId);
        if (state?.saved) deleteTempFile(state.saved.path);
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

    pumpCompressionQueue();
    updateBatchActionsVisibility();
    log(`已從清單移除 ${removableIds.size} 支影片（不會刪除 Eagle 原始檔）`);
    if (blockedIds.size > 0) log(`另有 ${blockedIds.size} 支正在壓縮或存檔，未移除`);
}

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (event) => {
        if (isTypingTarget(event.target)) return;

        if (event.code === 'Space' || (event.code === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey)) {
            if (!event.repeat) togglePreviewPlayPause();
        } else if (event.ctrlKey && event.code === 'ArrowLeft') {
            seekPreviewBy(-PREVIEW_KEYBOARD_SEEK_STEP);
        } else if (event.ctrlKey && event.code === 'ArrowRight') {
            seekPreviewBy(PREVIEW_KEYBOARD_SEEK_STEP);
        } else if (event.ctrlKey && event.code === 'ArrowUp') {
            adjustPreviewVolume(PREVIEW_KEYBOARD_VOLUME_STEP);
        } else if (event.ctrlKey && event.code === 'ArrowDown') {
            adjustPreviewVolume(-PREVIEW_KEYBOARD_VOLUME_STEP);
        } else if (event.ctrlKey && event.code === 'Backslash') {
            document.getElementById('estimate-size-button').click();
        } else if (event.ctrlKey && event.code === 'Enter') {
            document.getElementById('start-selected-button').click();
        } else if (event.ctrlKey && event.code === 'Delete') {
            if (activeItemId) handleDiscardClick(activeItemId);
        } else if (event.code === 'Delete') {
            removeSelectedItemsFromList();
        } else if (event.ctrlKey && event.code === 'End') {
            if (activeItemId) confirmSave(activeItemId, 'replace');
        } else if (event.ctrlKey && event.code === 'Insert') {
            if (activeItemId) confirmSave(activeItemId, 'new');
        } else if (event.ctrlKey && event.code === 'PageUp') {
            zoomPreviewBy(PREVIEW_ZOOM_FACTOR);
        } else if (event.ctrlKey && event.code === 'PageDown') {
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
    });
}

// ---- save / discard ----

function showPreview(item, outputPath, { srcMeta, outMeta, tagRules }) {
    // Re-running compression on an item that already has an unsaved or
    // already-saved result would otherwise leak the previous temp file when
    // this overwrites it.
    const previousPending = itemStateStore.getPending(item.id);
    if (previousPending) deleteTempFile(previousPending.path);
    const previousSaved = itemStateStore.getSaved(item.id);
    if (previousSaved) {
        deleteTempFile(previousSaved.path);
    }
    itemStateStore.setPending(item.id, { item, path: outputPath, srcMeta, outMeta, tagRules });

    getItemRow(item.id)?.classList.add('ready');

    setItemStatus(item.id, '預覽完成，請選擇存檔方式', 'preview');
    updateBatchActionsVisibility();

    // A full encode may finish while the user is comparing a sample in a
    // separate FFmpeg process. Keep the sample visible; exiting sample mode
    // will render the newly completed pending result.
    if (item.id === activeItemId && previewMode !== 'sample') renderActivePreview();
}

function setPreviewActionsDisabled(disabled) {
    document.querySelectorAll('#preview-actions button').forEach((button) => { button.disabled = disabled; });
}

function confirmSave(itemId, mode) {
    const existing = activeSavePromises.get(itemId);
    if (existing) return existing;

    const pending = itemStateStore.getPending(itemId);
    if (!pending) return Promise.resolve();
    const { item, path: outputPath, srcMeta, outMeta, tagRules } = pending;

    const operationPromise = Promise.resolve().then(async () => {
        try {
            setItemStatus(itemId, '存回 Eagle 中...');
            const updatedTags = applyTagRules(item.tags, tagRules);
            let tagUpdateError = null;
            if (mode === 'replace') {
                if (itemId === activeItemId) {
                    releasePreviewMediaSources();
                    // Let Chromium release Windows file handles before Eagle
                    // replaces the original file.
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                const replacement = await eagleSaveService.replaceFile(
                    item,
                    outputPath,
                    outMeta.sizeBytes,
                    { onTimeout: () => setItemStatus(itemId, '確認 Eagle 覆蓋結果中...') },
                );
                const tagTarget = replacement.item;
                if (replacement.reconciled) {
                    log(`Eagle 未回傳覆蓋結果，但已確認檔案完成: ${item.name}`);
                }
                const originalTags = tagTarget.tags || [];
                if (!tagsEqual(originalTags, updatedTags)) {
                    if (replacement.reconciled) {
                        tagUpdateError = new Error('Eagle 剛完成覆蓋，請稍後重試標籤');
                        itemStateStore.setFailedTagUpdate(itemId, { item: tagTarget, tags: updatedTags });
                    } else {
                        tagTarget.tags = updatedTags;
                        try {
                            await eagleSaveService.saveTags(tagTarget);
                        } catch (err) {
                            tagTarget.tags = originalTags;
                            tagUpdateError = err;
                            itemStateStore.setFailedTagUpdate(itemId, { item: tagTarget, tags: updatedTags });
                        }
                    }
                }
            } else {
                await eagleSaveService.addFromPath(outputPath, {
                    name: `${item.name} (compressed)`,
                    tags: updatedTags,
                    folders: item.folders || [],
                    annotation: item.annotation || '',
                });
            }

            // A newer compression result must never be removed by an older
            // save operation completing late.
            if (!itemStateStore.resolvePending(
                itemId,
                pending,
                { path: outputPath, srcMeta, outMeta },
            )) throw new Error('待存檔結果已變更');
            // Keep the temp file around so the post-save preview remains
            // available; forceStopAllWork() deletes it when the plugin closes.
            clearItemReadyState(itemId);
            if (tagUpdateError) {
                setItemStatus(itemId, '影片完成，標籤更新失敗', 'error');
                log(`影片已存檔，但標籤更新失敗: ${item.name} - ${tagUpdateError.message}`);
            } else {
                itemStateStore.clearFailedTagUpdate(itemId);
                setItemStatus(itemId, '完成', 'done');
                log(`完成: ${item.name}`);
            }
        } catch (err) {
            setItemStatus(itemId, '存檔失敗', 'error');
            log(`存檔失敗: ${item.name} - ${err.message}`);
        }
    });
    let savePromise;
    savePromise = operationPromise.finally(() => {
        if (activeSavePromises.get(itemId) === savePromise) activeSavePromises.delete(itemId);
        updateBatchActionsVisibility();
        if (itemId === activeItemId) renderActivePreview();
    });

    activeSavePromises.set(itemId, savePromise);
    updateBatchActionsVisibility();
    if (itemId === activeItemId) setPreviewActionsDisabled(true);
    return savePromise;
}

function retryTagUpdate(itemId) {
    const existing = activeSavePromises.get(itemId);
    if (existing) return existing;
    const failedUpdate = itemStateStore.getFailedTagUpdate(itemId);
    if (!failedUpdate) return Promise.resolve();

    const { item, tags } = failedUpdate;
    const originalTags = item.tags || [];
    item.tags = tags;
    setItemStatus(itemId, '重試標籤更新中...');

    let retryPromise;
    retryPromise = eagleSaveService.saveTags(item)
        .then(() => {
            itemStateStore.clearFailedTagUpdate(itemId);
            setItemStatus(itemId, '完成', 'done');
            log(`標籤更新完成: ${item.name}`);
        })
        .catch((err) => {
            item.tags = originalTags;
            setItemStatus(itemId, '影片完成，標籤更新失敗', 'error');
            log(`標籤更新失敗: ${item.name} - ${err.message}`);
        })
        .finally(() => {
            if (activeSavePromises.get(itemId) === retryPromise) activeSavePromises.delete(itemId);
            updateBatchActionsVisibility();
            if (itemId === activeItemId) renderActivePreview();
        });

    activeSavePromises.set(itemId, retryPromise);
    updateBatchActionsVisibility();
    if (itemId === activeItemId) setPreviewActionsDisabled(true);
    return retryPromise;
}

function handleDiscardClick(itemId) {
    if (activeSavePromises.has(itemId)) return;
    const pending = itemStateStore.getPending(itemId);
    if (!pending) return;
    discardPendingResult(itemId);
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
    ['format', 'format-select'],
    ['crf', 'crf-range'],
    ['resolution', 'resolution-select'],
    ['audioMode', 'audio-select'],
    ['preset', 'preset-select'],
    ['concurrency', 'concurrency-input'],
    ['targetSizeMB', 'target-size-input'],
    ['customHeight', 'custom-height-input'],
    ['audioBitrateKbps', 'audio-bitrate-input'],
    ['customArgs', 'custom-args-input'],
    ['removeTags', 'remove-tags-input'],
    ['addTags', 'add-tags-input'],
];
const NUMERIC_SETTINGS_FIELDS = new Set(['crf', 'targetSizeMB', 'customHeight', 'audioBitrateKbps', 'concurrency']);

function readSettingsSnapshot() {
    const settings = {};
    for (const [key, id] of SETTINGS_FIELDS) {
        const raw = document.getElementById(id).value;
        settings[key] = NUMERIC_SETTINGS_FIELDS.has(key) ? (parseFloat(raw) || null) : raw;
    }
    settings.audioBitrateKbps = settings.audioBitrateKbps || 128;
    settings.concurrency = clamp(Math.round(settings.concurrency || 1), 1, 8);
    settings.sizeMode = document.querySelector('input[name="size-mode"]:checked').value;
    settings.hwAccel = document.getElementById('hwaccel-checkbox').checked ? 'nvenc' : 'none';
    settings.tagRules = {
        remove: parseTagList(settings.removeTags),
        add: parseTagList(settings.addTags),
    };
    return settings;
}

function persistSettings() {
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(readSettingsSnapshot()));
}

function restoreSettings() {
    const raw = localStorage.getItem(STORAGE_KEY_SETTINGS);
    if (!raw) return;
    let saved;
    try { saved = JSON.parse(raw); } catch (_) { return; }

    for (const [key, id] of SETTINGS_FIELDS) {
        if (saved[key] != null) document.getElementById(id).value = saved[key];
    }
    if (saved.sizeMode) {
        const radio = document.querySelector(`input[name="size-mode"][value="${saved.sizeMode}"]`);
        if (radio) radio.checked = true;
    }
    // Best-effort restore -- detectAndApplyNvenc() (called after this,
    // during startup) forces this back off if NVENC isn't actually usable
    // on this machine/session, regardless of what was saved last time.
    if (saved.hwAccel === 'nvenc') document.getElementById('hwaccel-checkbox').checked = true;
}

function updateConditionalFieldVisibility() {
    const sizeMode = document.querySelector('input[name="size-mode"]:checked').value;
    document.getElementById('target-size-field').hidden = sizeMode !== 'target-size';

    const resolution = document.getElementById('resolution-select').value;
    document.getElementById('custom-resolution-field').hidden = resolution !== 'custom';

    const audioMode = document.getElementById('audio-select').value;
    document.getElementById('audio-bitrate-field').hidden = audioMode !== 'bitrate';

    // NVENC doesn't encode VP9 -- hide the option rather than let it silently
    // no-op (buildArgs() already ignores it defensively for this format too).
    const format = document.getElementById('format-select').value;
    document.getElementById('hwaccel-field').hidden = format === 'webm-vp9';
}

function updateCrfValueLabel() {
    document.getElementById('crf-value').textContent = `(${document.getElementById('crf-range').value})`;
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
    if (settings.sizeMode === 'target-size' && !(settings.targetSizeMB > 0)) return '請填寫大於 0 的目標檔案大小';
    if (settings.resolution === 'custom'
        && (!Number.isInteger(settings.customHeight) || settings.customHeight < 2 || settings.customHeight % 2 !== 0)) {
        return '自訂高度必須是至少 2 的偶數整數';
    }
    if (settings.audioMode === 'bitrate' && !(settings.audioBitrateKbps >= 32)) return '音訊位元率至少需要 32 kbps';
    return null;
}

function startBatch(items, scopeLabel) {
    if (currentEstimateAbortController || compressionCancelling) return;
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

    const wasRunning = !!activeBatchPromise;
    schedulerConcurrency = settings.concurrency;
    for (const item of itemsToCompress) {
        compressionQueue.push({ item, settings: { ...settings } });
        queuedCompressionItemIds.add(item.id);
        setItemStatus(item.id, '排隊中...');
    }

    log(wasRunning
        ? `已加入壓縮佇列：${itemsToCompress.length} 支影片（等待 ${compressionQueue.length} 支）`
        : settings.concurrency > 1
            ? `開始壓縮${scopeLabel}：${itemsToCompress.length} 支影片（同時處理 ${settings.concurrency} 支）`
            : `開始壓縮${scopeLabel}：${itemsToCompress.length} 支影片`);
    ensureCompressionSession();
    pumpCompressionQueue();
    updateStartButtonState();
}

// Estimates output size for whichever item is currently active in the
// preview, by actually encoding a short sample clip with the current
// settings and extrapolating -- see FFmpegClient.estimateOutputSize() for
// why this can't be done as a plain calculation for CRF mode.
async function estimateActiveItemSize() {
    const resultEl = document.getElementById('estimate-size-result');
    const button = document.getElementById('estimate-size-button');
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

    button.disabled = true;
    setEstimateResult(item.id, '取樣預估中...（擷取片段試壓）');
    currentEstimateAbortController = new AbortController();
    updateStartButtonState();
    // Sample from wherever the user currently has the original scrubbed to
    // in the preview -- lets them pick the region to test, not just a fixed
    // percentage into the file.
    const sampleStartRequested = previewVideoOriginal.currentTime || 0;
    try {
        const srcMeta = await probeOriginal(item);
        const result = await ffmpegClient.estimateOutputSize({
            inputPath: item.filePath,
            settings,
            durationSec: srcMeta.durationSec,
            sourceAudioCodec: srcMeta.audioCodec,
            sourceAudioBitrateKbps: srcMeta.audioBitrateKbps,
            sampleStart: sampleStartRequested,
            signal: currentEstimateAbortController.signal,
        });

        if (activeItemId !== item.id) {
            // Selection moved on while this was running -- the sample no
            // longer corresponds to what's on screen, so just discard it.
            deleteTempFile(result.samplePath);
            setEstimateResult(item.id, '');
            return;
        }

        discardCurrentSample(); // replace whatever sample (if any) was already loaded
        currentSample = {
            itemId: item.id,
            path: result.samplePath,
            start: result.sampleStart,
            duration: result.sampleDurationSec,
            hasAudio: settings.audioMode !== 'remove' && !!srcMeta.audioCodec,
            sourceExt: item.ext,
        };

        const originalBytes = item.size;
        const sizeChange = calculateSizeChange(originalBytes, result.estimatedBytes);
        setEstimateResult(item.id, sizeChange
            ? `預估輸出：約 ${formatBytes(result.estimatedBytes)}（${sizeChange.isLarger ? '增加' : '省下'} ${sizeChange.percent.toFixed(1)}%）`
            : `預估輸出：約 ${formatBytes(result.estimatedBytes)}`);

        enterSamplePreview();
    } catch (err) {
        setEstimateResult(item.id, err.cancelled ? '已取消' : `預估失敗：${err.message}`);
    } finally {
        currentEstimateAbortController = null;
        updateSampleButtonState();
        updateStartButtonState();
    }
}

async function compressOneItem(item, settings, signal) {
    const os = require('os');
    const path = require('path');
    let outPath = null;
    let outputRetainedForPreview = false;

    if (signal.aborted) {
        setItemStatus(item.id, '已取消，可調整參數後重新壓縮', 'error');
        return;
    }
    if (activeSavePromises.has(item.id)) {
        setItemStatus(item.id, '正在存檔，略過重新壓縮');
        return;
    }

    try {
        log(`開始壓縮: ${item.name}`);
        setItemStatus(item.id, '分析中...');
        const srcMeta = await probeOriginal(item);

        outPath = path.join(os.tmpdir(), `eagle-compress-${Date.now()}-${item.id}.${FORMAT_PROFILES[settings.format].container}`);

        setItemStatus(item.id, '壓縮中 0%');
        await ffmpegClient.compress({
            inputPath: item.filePath,
            outputPath: outPath,
            settings,
            durationSec: srcMeta.durationSec,
            sourceAudioCodec: srcMeta.audioCodec,
            sourceAudioBitrateKbps: srcMeta.audioBitrateKbps,
            signal,
            onProgress: ({ percent }) => setItemStatus(item.id, `壓縮中 ${percent.toFixed(0)}%`),
        });

        const outMeta = await ffmpegClient.probe(outPath);
        if (signal.aborted) {
            const cancelled = new Error('Compression cancelled');
            cancelled.cancelled = true;
            throw cancelled;
        }
        showPreview(item, outPath, {
            srcMeta: { ...srcMeta, sizeBytes: item.size },
            outMeta,
            tagRules: settings.tagRules,
        });
        outputRetainedForPreview = true;
        log(`壓縮完成，等待確認存檔: ${item.name}`);
    } catch (err) {
        if (err.cancelled) {
            setItemStatus(item.id, '已取消，可調整參數後重新壓縮', 'error');
            log(`已取消: ${item.name}`);
        } else {
            setItemStatus(item.id, '失敗', 'error');
            log(`失敗: ${item.name} - ${err.message}`);
        }
    } finally {
        if (outPath && !outputRetainedForPreview) deleteTempFile(outPath);
    }
}

function ensureCompressionSession() {
    if (activeBatchPromise) return;
    document.getElementById('total-savings-result').hidden = true;
    currentAbortController = new AbortController();
    activeBatchPromise = new Promise((resolve) => { resolveActiveBatch = resolve; });
    setBatchRunningUI(true);
}

function showTotalSavingsSummary() {
    const results = itemStateStore.resultEntries();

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

function finishCompressionSession() {
    if (!activeBatchPromise || compressionQueue.length > 0 || runningCompressionTasks.size > 0) return;
    const resolve = resolveActiveBatch;
    const wasCancelled = currentAbortController?.signal.aborted;
    currentAbortController = null;
    activeBatchPromise = null;
    resolveActiveBatch = null;
    compressionCancelling = false;
    setBatchRunningUI(false);
    updateStartButtonState();
    if (!wasCancelled) showTotalSavingsSummary();
    resolve?.();
}

function pumpCompressionQueue() {
    if (!activeBatchPromise) return;
    if (currentAbortController.signal.aborted) {
        finishCompressionSession();
        return;
    }

    while (compressionQueue.length > 0 && runningCompressionTasks.size < schedulerConcurrency) {
        const { item, settings } = compressionQueue.shift();
        queuedCompressionItemIds.delete(item.id);

        const controller = new AbortController();
        let taskPromise;
        taskPromise = compressOneItem(item, settings, controller.signal).finally(() => {
            if (runningCompressionTasks.get(item.id)?.promise === taskPromise) runningCompressionTasks.delete(item.id);
            pumpCompressionQueue();
            updateStartButtonState();
        });
        runningCompressionTasks.set(item.id, { promise: taskPromise, controller });
    }

    updateStartButtonState();
    finishCompressionSession();
}

function cancelQueuedCompressionTasks(targetIds = null) {
    let cancelledCount = 0;
    compressionQueue = compressionQueue.filter((job) => {
        if (targetIds && !targetIds.has(job.item.id)) return true;
        queuedCompressionItemIds.delete(job.item.id);
        setItemStatus(job.item.id, '已取消，可調整參數後重新壓縮', 'error');
        cancelledCount++;
        return false;
    });
    return cancelledCount;
}

function cancelSelectedCompression() {
    if (!activeBatchPromise || compressionCancelling) return;
    const targetIds = selectedItemIdsForAction();
    let cancelledCount = cancelQueuedCompressionTasks(targetIds);
    for (const itemId of targetIds) {
        const running = runningCompressionTasks.get(itemId);
        if (!running || running.controller.signal.aborted) continue;
        running.controller.abort();
        cancelledCount++;
    }

    if (cancelledCount > 0) log(`已取消選取的 ${cancelledCount} 支壓縮任務`);
    else log('選取的影片目前沒有排隊或執行中的壓縮任務');
    pumpCompressionQueue();
    updateStartButtonState();
}

function cancelBatch() {
    if (!currentAbortController) return;
    document.getElementById('cancel-button').disabled = true;
    compressionCancelling = true;
    cancelQueuedCompressionTasks();
    log('使用者已取消，正在清空佇列並中斷目前的 ffmpeg 工作...');
    currentAbortController.abort();
    for (const { controller } of runningCompressionTasks.values()) controller.abort();
    updateStartButtonState();
    finishCompressionSession();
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
    const batchPromise = activeBatchPromise;
    if (currentAbortController && !currentAbortController.signal.aborted) {
        compressionCancelling = true;
        cancelQueuedCompressionTasks();
        currentAbortController.abort();
        for (const { controller } of runningCompressionTasks.values()) controller.abort();
        finishCompressionSession();
    }
    if (currentEstimateAbortController && !currentEstimateAbortController.signal.aborted) {
        currentEstimateAbortController.abort();
    }
    await Promise.all([
        batchPromise?.catch(() => {}),
        waitAtMost(activeEstimatePromise, 1500),
    ]);
    await Promise.all(Array.from(activeSavePromises.values(), (promise) => promise.catch(() => {})));

    releasePreviewMediaSources();
    clearAllTempPreviews();
    discardCurrentSample();
}

function confirmDiscardPendingResults() {
    const pendingCount = itemStateStore.pendingCount();
    return pendingCount === 0 || window.confirm(
        `尚有 ${pendingCount} 支已完成的轉檔結果尚未處理。關閉後將刪除這些結果，確定要關閉嗎？`,
    );
}

eagle.onPluginCreate(async (plugin) => {
    log(`外掛已載入 (${plugin.manifest.name} v${plugin.manifest.version})`);

    previewVideoOriginalPrimary = document.getElementById('preview-video-original');
    previewVideoOriginalBuffer = document.getElementById('preview-video-original-buffer');
    previewVideoOriginal = previewVideoOriginalPrimary;
    previewVideoResultPrimary = document.getElementById('preview-video-result');
    previewVideoResultBuffer = document.getElementById('preview-video-result-buffer');
    previewVideoResult = previewVideoResultPrimary;
    [...originalPreviewVideos(), ...resultPreviewVideos()].forEach(trackPresentedVideoFrames);
    restorePanelWidths();
    restoreSettings();
    updateCrfValueLabel();
    updateConditionalFieldVisibility();
    applyPreviewLayout(localStorage.getItem(STORAGE_KEY_PREVIEW_LAYOUT) || 'column');
    document.getElementById('preview-layout-toggle').addEventListener('click', togglePreviewLayout);

    document.getElementById('install-ffmpeg').addEventListener('click', async () => {
        document.getElementById('install-ffmpeg').disabled = true;
        try {
            await ffmpegClient.install();
        } finally {
            document.getElementById('install-ffmpeg').disabled = false;
            await checkFfmpeg();
            // Wasn't runnable at startup (that's why this button exists), so
            // the initial NVENC probe was skipped -- run it now that a
            // working ffmpeg binary might finally be in place.
            if (ffmpegReady) await detectAndApplyNvenc();
        }
    });

    document.getElementById('start-selected-button').addEventListener('click', () => {
        const selectedIds = selectedItemIdsForAction();
        startBatch(selectedItems.filter((item) => selectedIds.has(item.id)), '選取影片');
    });
    document.getElementById('start-button').addEventListener('click', () => startBatch([...selectedItems], '全部影片'));
    document.getElementById('cancel-button').addEventListener('click', cancelBatch);
    document.getElementById('cancel-selected-button').addEventListener('click', cancelSelectedCompression);
    document.getElementById('estimate-size-button').addEventListener('click', () => {
        if (previewMode === 'sample') {
            exitSamplePreview();
            return;
        }
        activeEstimatePromise = estimateActiveItemSize().finally(() => { activeEstimatePromise = null; });
    });
    document.getElementById('crf-range').addEventListener('input', updateCrfValueLabel);
    document.querySelectorAll('input[name="size-mode"]').forEach((el) => el.addEventListener('change', updateConditionalFieldVisibility));
    document.getElementById('resolution-select').addEventListener('change', updateConditionalFieldVisibility);
    document.getElementById('audio-select').addEventListener('change', updateConditionalFieldVisibility);
    document.getElementById('format-select').addEventListener('change', updateConditionalFieldVisibility);

    document.getElementById('item-list').addEventListener('click', (event) => {
        const li = event.target.closest('li');
        if (!li) return;
        const itemId = li.dataset.id;

        if (event.shiftKey && selectionAnchorId) {
            selectRange(selectionAnchorId, itemId);
            selectItem(itemId); // clicked row always becomes the big-preview target too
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
    });

    setupMarqueeSelect(document.getElementById('left-panel'), document.getElementById('marquee-select'));
    setupSelectionHelp();
    setupKeyboardShortcuts();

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
            if (previewMode === 'sample' && currentSample) {
                loopSamplePreview();
                return;
            }
            stopPreviewSyncLoop();
            if (previewResultAvailable) previewVideoResult.pause();
        });
        // The rAF sync loop owns updates during playback. timeupdate still
        // handles paused scrubbing for whichever original buffer is visible.
        video.addEventListener('timeupdate', () => {
            if (video === previewVideoOriginal && previewSyncFrameId === null) handlePreviewTimeUpdate();
        });
        video.addEventListener('durationchange', () => {
            if (video === previewVideoOriginal && previewMode === 'normal') handlePreviewTimeUpdate();
        });
    });
    // Fallback loop signal when the encoded clip is fractionally shorter
    // than the requested sample window. Chromium can deliver an ended event
    // queued by the previous loop after the video has already sought back to
    // zero; re-check the current media state so that stale event cannot start
    // another loop and make the opening frames repeat.
    resultPreviewVideos().forEach((video) => {
        video.addEventListener('ended', () => {
            if (video !== previewVideoResult || previewMode !== 'sample' || !currentSample) return;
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

    document.getElementById('batch-new').addEventListener('click', () => applyBulkAction('new'));
    document.getElementById('batch-replace').addEventListener('click', () => applyBulkAction('replace'));
    document.getElementById('batch-discard').addEventListener('click', () => applyBulkAction('discard'));

    // Force-stop any running ffmpeg job when the window is closed, instead of
    // leaving it running in the background with no way to see/cancel it, and
    // clean up any unsaved preview temp files either way.
    let readyToClose = false;
    window.onbeforeunload = (event) => {
        if (readyToClose) return; // second pass, after cleanup: let it close
        if (!currentAbortController && !currentEstimateAbortController && !currentSample
            && !itemStateStore.hasResults() && activeSavePromises.size === 0) return; // nothing to clean up

        if (!confirmDiscardPendingResults()) {
            return (event.returnValue = false);
        }

        forceStopAllWork().finally(() => {
            readyToClose = true;
            // Removing the handler is more reliable than depending on a
            // second beforeunload pass observing readyToClose, especially in
            // older Eagle/Electron builds.
            window.onbeforeunload = null;
            window.close();
        });
        return (event.returnValue = false);
    };

    // Independent: one reads the current Eagle selection, the other checks
    // the FFmpeg dependency plugin -- no reason to pay their latency serially.
    await Promise.all([loadSelectedItems(), checkFfmpeg()]);
    // NVENC detection needs a working ffmpeg binary to test against.
    if (ffmpegReady) await detectAndApplyNvenc();
});

eagle.onPluginRun(async () => {
    await loadSelectedItems();
});
