const STORAGE_KEY_LEFT_WIDTH = 'video-compressor:leftWidth';
const STORAGE_KEY_RIGHT_WIDTH = 'video-compressor:rightWidth';
const STORAGE_KEY_SETTINGS = 'video-compressor:settings';

const ffmpegClient = new FFmpegClient();

let ffmpegReady = false;
let selectedItems = [];
let currentAbortController = null;
let activeBatchPromise = null;
let pendingResults = new Map(); // itemId -> { item, path, srcMeta, outMeta }, awaiting a save/discard decision
let savedPreviews = new Map(); // itemId -> { path, srcMeta, outMeta }, already saved but kept around so the preview can still show it
let probeCache = new Map(); // itemId -> Promise<srcMeta>, memoized ffprobe of the *original* file
let itemRows = new Map(); // itemId -> <li> element, rebuilt each renderItemList()
let selectedForBulk = new Set(); // itemIds selected via click/ctrl+click/shift+click
let selectionAnchorId = null; // last non-shift click, range base for shift+click
let activeItemId = null;
let previewShowOriginal = false;
let mainPreviewVideo = null; // cached in onPluginCreate; static element, never recreated
let pendingLoadedMetadataHandler = null; // guards against stale resume-time/play-state from a rapid double-toggle

function fileUrlFor(localPath) {
    return require('url').pathToFileURL(localPath).href;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function deleteTempFile(path) {
    require('fs').unlink(path, () => {}); // best-effort cleanup, ignore errors
}

function getItemRow(itemId) {
    return itemRows.get(itemId);
}

function discardPendingResult(itemId) {
    const pending = pendingResults.get(itemId);
    if (!pending) return;
    pendingResults.delete(itemId);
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
    // Deleting the current key mid-iteration is well-defined for Map, no copy needed.
    for (const itemId of pendingResults.keys()) discardPendingResult(itemId);
    for (const saved of savedPreviews.values()) deleteTempFile(saved.path);
    savedPreviews.clear();
    updateBatchActionsVisibility();
}

function setBatchButtonsDisabled(disabled) {
    document.getElementById('batch-new').disabled = disabled;
    document.getElementById('batch-replace').disabled = disabled;
    document.getElementById('batch-discard').disabled = disabled;
}

function updateBatchActionsVisibility() {
    const bar = document.getElementById('batch-actions');
    bar.hidden = pendingResults.size === 0;
    document.getElementById('pending-count').textContent = pendingResults.size;

    itemRows.forEach((li, id) => li.classList.toggle('bulk-selected', selectedForBulk.has(id)));

    const actionableCount = Array.from(selectedForBulk).filter((id) => pendingResults.has(id)).length;
    document.getElementById('selected-count').textContent = actionableCount;
    setBatchButtonsDisabled(actionableCount === 0);

    const totalRows = itemRows.size;
    const allSelected = totalRows > 0 && selectedForBulk.size === totalRows;
    document.getElementById('select-all-button').textContent = allSelected ? '取消全選' : '全選';
}

// Applies mode ('new' | 'replace' | 'discard') to whichever selected rows
// currently have a pending result -- unselected or already-resolved rows
// are simply skipped. 'new'/'replace' save each item to Eagle independently
// (no shared resource between them), so they run concurrently; 'discard' is
// already synchronous local cleanup with nothing to await.
async function applyBulkAction(mode) {
    const itemIds = Array.from(selectedForBulk).filter((id) => pendingResults.has(id));
    setBatchButtonsDisabled(true);
    if (mode === 'discard') itemIds.forEach(handleDiscardClick);
    else await Promise.all(itemIds.map((id) => confirmSave(id, mode)));
    updateBatchActionsVisibility(); // re-derives disabled state from what's left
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

// True once at least one video is selected and FFmpeg is ready (covers both
// "not installed yet" and "still checking" cases). Shared by the idle-state
// button update and the running-state one below so there's one definition
// of "is starting allowed" instead of two copies drifting apart.
function canStart() {
    return selectedItems.length > 0 && ffmpegReady;
}

function updateStartButtonState() {
    document.getElementById('start-button').disabled = !canStart();
}

function renderItemList() {
    const list = document.getElementById('item-list');
    list.innerHTML = '';
    itemRows.clear();
    selectedForBulk.clear();
    selectionAnchorId = null;
    document.getElementById('item-count').textContent = selectedItems.length;

    const fragment = document.createDocumentFragment();
    for (const item of selectedItems) {
        const li = document.createElement('li');
        li.dataset.id = item.id;
        li.innerHTML = `
            <img class="thumb" src="${item.thumbnailURL}" />
            <div class="item-info">
                <div class="item-name">${item.name}.${item.ext}</div>
                <div class="item-status">等待中</div>
            </div>
        `;
        fragment.appendChild(li);
        itemRows.set(item.id, li);
    }
    list.appendChild(fragment);
}

async function loadSelectedItems() {
    clearAllTempPreviews();
    probeCache.clear();
    selectedItems = await eagle.item.getSelected();
    renderItemList();
    selectItem(selectedItems.length > 0 ? selectedItems[0].id : null);
    updateStartButtonState();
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

// ---- middle panel: video preview (toggle original/result, time-preserving) ----

function selectItem(itemId) {
    activeItemId = itemId;
    previewShowOriginal = false; // default to the result (if any) when switching videos
    itemRows.forEach((li, id) => li.classList.toggle('active', id === itemId));
    renderActivePreview();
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

function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes;
    let unitIndex = -1;
    do {
        value /= 1024;
        unitIndex++;
    } while (value >= 1024 && unitIndex < units.length - 1);
    return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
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

// Swaps the <video> source to whichever version (original/result) is
// currently selected by previewShowOriginal. When preserveState is true
// (only the toggle button asks for this), captures the current playback
// position/play-state from the element itself right before swapping and
// restores it once the new source's metadata has loaded, so switching
// mid-playback continues rather than resetting to 0:00. Owning the capture
// here (not in the caller) keeps "swap and preserve" as one primitive
// instead of splitting it across two layers.
function setPreviewSource(url, { preserveState = false } = {}) {
    const video = mainPreviewVideo;
    const resumeTime = preserveState ? video.currentTime : 0;
    const resumePlaying = preserveState ? !video.paused : false;

    video.hidden = false;
    document.getElementById('preview-placeholder').hidden = true;

    // A rapid double-toggle would otherwise leave a stale listener from the
    // first swap attached when the second swap's 'loadedmetadata' fires,
    // applying the wrong (first-click's) resume time/play state.
    if (pendingLoadedMetadataHandler) {
        video.removeEventListener('loadedmetadata', pendingLoadedMetadataHandler);
    }

    const onLoaded = () => {
        video.removeEventListener('loadedmetadata', onLoaded);
        pendingLoadedMetadataHandler = null;
        if (resumeTime) video.currentTime = Math.min(resumeTime, video.duration || resumeTime);
        if (resumePlaying) video.play().catch(() => {});
    };
    pendingLoadedMetadataHandler = onLoaded;
    video.addEventListener('loadedmetadata', onLoaded);
    video.src = url;
}

// preserveState defaults to false (fresh 0:00/paused start) -- the toggle
// handler below is the only caller that asks to carry playback state over.
function renderActivePreview({ preserveState = false } = {}) {
    const video = mainPreviewVideo;
    const placeholder = document.getElementById('preview-placeholder');
    const title = document.getElementById('preview-title');
    const meta = document.getElementById('preview-meta');
    const compare = document.getElementById('preview-compare');
    const actions = document.getElementById('preview-actions');
    const toggleButton = document.getElementById('preview-toggle-original');

    const item = selectedItems.find((it) => it.id === activeItemId);
    if (!item) {
        video.hidden = true;
        video.removeAttribute('src');
        placeholder.hidden = false;
        title.textContent = '選擇左側影片以預覽';
        meta.textContent = '';
        compare.hidden = true;
        actions.hidden = true;
        toggleButton.hidden = true;
        return;
    }

    const pending = pendingResults.get(item.id);
    const saved = savedPreviews.get(item.id);
    const result = pending || saved;
    const showingOriginal = !result || previewShowOriginal;
    const requestedItemId = item.id;

    placeholder.hidden = true;
    actions.hidden = !pending; // save/discard only make sense while still pending

    toggleButton.hidden = !result;
    toggleButton.textContent = showingOriginal ? '查看壓縮後結果' : '查看原始影片';

    title.textContent = showingOriginal
        ? (result ? `${item.name}.${item.ext}（原始，與壓縮結果比較中）` : `${item.name}.${item.ext}（原始）`)
        : `${item.name}.${item.ext}（${pending ? '壓縮後預覽' : '已存檔的壓縮版本'}）`;

    meta.textContent = '讀取中...';
    setPreviewSource(fileUrlFor(showingOriginal ? item.filePath : result.path), { preserveState });

    if (showingOriginal) {
        probeOriginal(item).then((srcMeta) => {
            if (activeItemId !== requestedItemId) return; // selection moved on before this resolved
            meta.textContent = metaLine({ ...srcMeta, sizeBytes: item.size });
        }).catch((err) => {
            if (activeItemId !== requestedItemId) return;
            meta.textContent = '讀取影片資訊失敗';
        });
    } else {
        meta.textContent = metaLine(result.outMeta);
    }

    if (result && result.srcMeta && result.outMeta) {
        const before = result.srcMeta.sizeBytes ?? item.size;
        const after = result.outMeta.sizeBytes;
        const savedPct = before > 0 ? (100 * (1 - after / before)).toFixed(1) : null;
        compare.hidden = false;
        compare.textContent = savedPct !== null
            ? `${formatBytes(before)} → ${formatBytes(after)}（省下 ${savedPct}%）`
            : `${formatBytes(before)} → ${formatBytes(after)}`;
    } else {
        compare.hidden = true;
    }
}

// Flips original/result and re-renders, carrying the current playback
// position/state across the swap (setPreviewSource captures/restores it).
// Bidirectional: calling this again while viewing the result switches back
// to the original, same continuation behavior either direction.
function togglePreviewSource() {
    if (mainPreviewVideo.hidden) return;
    previewShowOriginal = !previewShowOriginal;
    renderActivePreview({ preserveState: true });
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

// ---- keyboard shortcuts ----

function isTypingTarget(el) {
    return el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA';
}

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (event) => {
        if (isTypingTarget(event.target)) return;

        if (event.ctrlKey && event.code === 'Delete') {
            if (activeItemId) handleDiscardClick(activeItemId);
        } else if (event.ctrlKey && event.code === 'End') {
            if (activeItemId) confirmSave(activeItemId, 'replace');
        } else if (event.ctrlKey && event.code === 'Insert') {
            if (activeItemId) confirmSave(activeItemId, 'new');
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

function showPreview(item, outputPath, { srcMeta, outMeta }) {
    // Re-running compression on an item that already has an unsaved or
    // already-saved result would otherwise leak the previous temp file when
    // this overwrites it.
    const previousPending = pendingResults.get(item.id);
    if (previousPending) deleteTempFile(previousPending.path);
    const previousSaved = savedPreviews.get(item.id);
    if (previousSaved) {
        deleteTempFile(previousSaved.path);
        savedPreviews.delete(item.id);
    }
    pendingResults.set(item.id, { item, path: outputPath, srcMeta, outMeta });

    getItemRow(item.id)?.classList.add('ready');

    setItemStatus(item.id, '預覽完成，請選擇存檔方式', 'preview');
    updateBatchActionsVisibility();

    if (item.id === activeItemId) {
        previewShowOriginal = false; // show the just-finished result, not the original
        renderActivePreview();
    }
}

async function confirmSave(itemId, mode) {
    const pending = pendingResults.get(itemId);
    if (!pending) return;
    const { item, path: outputPath, srcMeta, outMeta } = pending;

    try {
        setItemStatus(itemId, '存回 Eagle 中...');
        if (mode === 'replace') {
            await item.replaceFile(outputPath);
        } else {
            await eagle.item.addFromPath(outputPath, {
                name: `${item.name} (compressed)`,
                tags: item.tags || [],
                annotation: item.annotation || '',
            });
        }
        pendingResults.delete(itemId);
        // Keep the temp file around (instead of deleting it) so the preview can
        // keep showing the compressed version post-save; cleaned up later by
        // clearAllTempPreviews() once this item is no longer relevant.
        savedPreviews.set(itemId, { path: outputPath, srcMeta, outMeta });
        clearItemReadyState(itemId);
        setItemStatus(itemId, '完成', 'done');
        log(`完成: ${item.name}`);
        if (itemId === activeItemId) previewShowOriginal = false; // show the just-saved result, not the original
    } catch (err) {
        setItemStatus(itemId, '存檔失敗', 'error');
        log(`存檔失敗: ${item.name} - ${err.message}`);
    }
    updateBatchActionsVisibility();
    if (itemId === activeItemId) renderActivePreview();
}

function handleDiscardClick(itemId) {
    const pending = pendingResults.get(itemId);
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
    ['targetSizeMB', 'target-size-input'],
    ['customHeight', 'custom-height-input'],
    ['audioBitrateKbps', 'audio-bitrate-input'],
    ['customArgs', 'custom-args-input'],
];
const NUMERIC_SETTINGS_FIELDS = new Set(['crf', 'targetSizeMB', 'customHeight', 'audioBitrateKbps']);

function readSettingsSnapshot() {
    const settings = {};
    for (const [key, id] of SETTINGS_FIELDS) {
        const raw = document.getElementById(id).value;
        settings[key] = NUMERIC_SETTINGS_FIELDS.has(key) ? (parseFloat(raw) || null) : raw;
    }
    settings.audioBitrateKbps = settings.audioBitrateKbps || 128;
    settings.sizeMode = document.querySelector('input[name="size-mode"]:checked').value;
    settings.hwAccel = document.getElementById('hwaccel-checkbox').checked ? 'nvenc' : 'none';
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
    document.getElementById('start-button').disabled = running || !canStart();
    const cancelButton = document.getElementById('cancel-button');
    cancelButton.hidden = !running;
    cancelButton.disabled = false;
}

function startBatch() {
    const settings = readSettingsSnapshot();
    if (settings.sizeMode === 'target-size' && !settings.targetSizeMB) {
        log('請先填寫目標檔案大小');
        return;
    }
    if (settings.resolution === 'custom' && !settings.customHeight) {
        log('請先填寫自訂高度');
        return;
    }
    persistSettings();

    log(`開始壓縮 ${selectedItems.length} 支影片`);
    currentAbortController = new AbortController();
    setBatchRunningUI(true);

    activeBatchPromise = runBatchLoop(settings).finally(() => {
        currentAbortController = null;
        activeBatchPromise = null;
        setBatchRunningUI(false);
    });
}

async function runBatchLoop(settings) {
    const os = require('os');
    const path = require('path');

    for (const item of selectedItems) {
        if (currentAbortController.signal.aborted) {
            setItemStatus(item.id, '已取消', 'error');
            continue;
        }

        try {
            log(`開始壓縮: ${item.name}`);
            setItemStatus(item.id, '分析中...');
            const srcMeta = await probeOriginal(item);

            const outPath = path.join(os.tmpdir(), `eagle-compress-${Date.now()}-${item.id}.${FORMAT_PROFILES[settings.format].container}`);

            setItemStatus(item.id, '壓縮中 0%');
            await ffmpegClient.compress({
                inputPath: item.filePath,
                outputPath: outPath,
                settings,
                durationSec: srcMeta.durationSec,
                signal: currentAbortController.signal,
                onProgress: ({ percent }) => setItemStatus(item.id, `壓縮中 ${percent.toFixed(0)}%`),
            });

            const outMeta = await ffmpegClient.probe(outPath);
            showPreview(item, outPath, { srcMeta: { ...srcMeta, sizeBytes: item.size }, outMeta });
            log(`壓縮完成，等待確認存檔: ${item.name}`);
        } catch (err) {
            if (err.cancelled) {
                setItemStatus(item.id, '已取消', 'error');
                log(`已取消: ${item.name}`);
            } else {
                setItemStatus(item.id, '失敗', 'error');
                log(`失敗: ${item.name} - ${err.message}`);
            }
        }
    }
}

function cancelBatch() {
    if (!currentAbortController) return;
    document.getElementById('cancel-button').disabled = true;
    log('使用者已取消，正在中斷目前的 ffmpeg 工作...');
    currentAbortController.abort();
}

// Aborts any in-flight job and waits for it to actually stop, so nothing
// keeps running after the window closes.
async function forceStopAllWork() {
    if (currentAbortController && !currentAbortController.signal.aborted) {
        currentAbortController.abort();
    }
    if (activeBatchPromise) {
        await activeBatchPromise.catch(() => {});
    }
    clearAllTempPreviews();
}

eagle.onPluginCreate(async (plugin) => {
    log(`外掛已載入 (${plugin.manifest.name} v${plugin.manifest.version})`);

    mainPreviewVideo = document.getElementById('main-preview-video');
    restorePanelWidths();
    restoreSettings();
    updateCrfValueLabel();
    updateConditionalFieldVisibility();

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

    document.getElementById('start-button').addEventListener('click', startBatch);
    document.getElementById('cancel-button').addEventListener('click', cancelBatch);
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
    setupKeyboardShortcuts();

    document.getElementById('preview-actions').addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button || !activeItemId) return;
        const action = button.dataset.action;
        if (action === 'discard') handleDiscardClick(activeItemId);
        else confirmSave(activeItemId, action);
    });

    document.getElementById('preview-toggle-original').addEventListener('click', togglePreviewSource);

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
        if (!currentAbortController && pendingResults.size === 0) return; // nothing to clean up

        forceStopAllWork().finally(() => {
            readyToClose = true;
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
