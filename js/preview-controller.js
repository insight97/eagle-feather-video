(() => {
class PreviewController {
    constructor({ mediaReadyTimeoutMs = 10000 } = {}) {
        this._pairs = [];
        this._activePairIndex = 0;
        this._zoom = { scale: 1, tx: 0, ty: 0 };
        this._durationSec = 0;
        this._mode = 'normal';
        this._sample = null;
        this._resultAvailable = false;
        this.mediaReadyTimeoutMs = mediaReadyTimeoutMs;
        this.pendingReadyCancels = {
            playback: new Set(),
            preparation: new Set(),
            resync: new Set(),
        };
        this.playRequestId = 0;
        this._playPending = false;
        this._playbackRequested = false;
        this.samplePreparationGeneration = 0;
        this._preparedSamplePair = null;
        this.sampleLoopInProgress = false;
        this.resyncInProgress = false;
        this._syncFrameId = null;
        this.cancelSyncFrame = null;
        this.presentedMediaTimes = new WeakMap();
        this._cancelPresentedFrameWait = null;
    }

    setPairs(pairs, activeIndex = 0) {
        this._pairs = pairs;
        this._activePairIndex = activeIndex;
        return this.activePair();
    }

    getPairs() { return [...this._pairs]; }
    pairAt(index) { return this._pairs[index] || null; }
    activePair() { return this._pairs[this._activePairIndex] || null; }
    inactivePair() { return this._pairs[this._activePairIndex === 0 ? 1 : 0] || null; }
    getActivePairIndex() { return this._activePairIndex; }
    findPairByOriginal(video) {
        return this._pairs.find((pair) => pair.original === video) || null;
    }
    originalVideos() { return this._pairs.map((pair) => pair.original).filter(Boolean); }
    resultVideos() { return this._pairs.map((pair) => pair.result).filter(Boolean); }
    allVideos() { return [...this.originalVideos(), ...this.resultVideos()]; }
    isSyncLoopRunning() { return this._syncFrameId !== null; }
    isPlayPending() { return this._playPending; }
    hasPreparedSamplePair() { return !!this._preparedSamplePair; }

    getZoom() { return { ...this._zoom }; }
    setZoom(zoom) {
        this._zoom = { scale: zoom.scale, tx: zoom.tx, ty: zoom.ty };
        return this.getZoom();
    }
    setZoomTranslation(tx, ty) {
        this._zoom.tx = tx;
        this._zoom.ty = ty;
        return this.getZoom();
    }

    setDuration(durationSec) { this._durationSec = Number(durationSec) || 0; }
    getSample() { return this._sample; }
    setSample(sample) { this._sample = sample; return sample; }
    clearSample() {
        const sample = this._sample;
        this._sample = null;
        if (this.isSampleMode()) this.exitSampleMode();
        return sample;
    }
    enterSampleMode() {
        if (!this._sample) return false;
        this._mode = 'sample';
        this._resultAvailable = true;
        return true;
    }
    exitSampleMode() {
        this._mode = 'normal';
        this._resultAvailable = false;
    }
    isSampleMode() { return this._mode === 'sample'; }
    usesSourcePreview() {
        return !!(this.isSampleMode() && this._sample?.sourcePreviewPath);
    }
    originalMediaTime(timelineTime) {
        return this.usesSourcePreview() ? timelineTime - this._sample.start : timelineTime;
    }
    originalTimelineTime(mediaTime) {
        return this.usesSourcePreview() ? mediaTime + this._sample.start : mediaTime;
    }
    setResultAvailable(resultAvailable) { this._resultAvailable = !!resultAvailable; }
    hasResult() { return this._resultAvailable; }

    activatePair(pair) {
        const index = this._pairs.indexOf(pair);
        if (index === -1) return null;
        this._activePairIndex = index;
        for (const candidate of this._pairs) {
            const hidden = candidate !== pair;
            if (candidate.original) candidate.original.hidden = hidden;
            if (candidate.result) candidate.result.hidden = hidden;
        }
        return pair;
    }

    resetZoom() {
        this._zoom = { scale: 1, tx: 0, ty: 0 };
        return this.getZoom();
    }

    zoomBy(factor, focalPoint = { x: 0, y: 0 }) {
        const previousScale = this._zoom.scale;
        const scale = Math.min(12, Math.max(1, previousScale * factor));
        if (scale === 1) {
            this._zoom.tx = 0;
            this._zoom.ty = 0;
        } else if (previousScale > 0) {
            const ratio = scale / previousScale;
            const focalX = Number.isFinite(focalPoint?.x) ? focalPoint.x : 0;
            const focalY = Number.isFinite(focalPoint?.y) ? focalPoint.y : 0;
            this._zoom.tx = focalX + (this._zoom.tx - focalX) * ratio;
            this._zoom.ty = focalY + (this._zoom.ty - focalY) * ratio;
        }
        this._zoom.scale = scale;
        return this.getZoom();
    }

    panBy(dx, dy) {
        this._zoom.tx += dx;
        this._zoom.ty += dy;
        return this.getZoom();
    }

    currentWindow(mediaDuration) {
        if (this.isSampleMode() && this._sample) {
            return { start: this._sample.start, duration: this._sample.duration };
        }
        return {
            start: 0,
            duration: Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : this._durationSec,
        };
    }

    playbackRateForDrift(drift) {
        // Presented media times advance in frame-sized steps. Keep only a
        // narrow dead zone for compositor jitter, then converge quickly enough
        // for the three-second sample loop to benefit from the correction.
        if (Math.abs(drift) < 0.01) return 1;
        return Math.min(1.05, Math.max(0.95, 1 + drift));
    }

    updateAudioSource() {
        // The original is the comparison's master clock and always runs at
        // 1x. Result playback is deliberately sped up or slowed down to close
        // visual drift, so letting it provide audio would repeatedly
        // time-stretch the soundtrack as the correction rate changes.
        this.originalVideos().forEach((video) => { video.muted = false; });
        this.resultVideos().forEach((video) => { video.muted = true; });
    }

    pause() {
        this.allVideos().forEach((video) => {
            video.pause();
            video.playbackRate = 1;
        });
    }

    releaseSources() {
        this.pause();
        this.allVideos().forEach((video) => {
            video.removeAttribute('src');
            video.load();
        });
    }

    seek(seconds, { tolerance = 0.001, deferPausedResult = false } = {}) {
        const pair = this.activePair();
        if (!pair?.original) return;
        // A seek invalidates the last compositor-presented frame for both
        // panes. Keeping those timestamps lets paused alignment act on the
        // frame from before the seek while the new frame is still decoding.
        this.presentedMediaTimes.delete(pair.original);
        if (pair.result) this.presentedMediaTimes.delete(pair.result);
        pair.original.playbackRate = 1;
        this._setTime(pair.original, this.originalMediaTime(seconds), tolerance);
        if (!pair.result) return;
        pair.result.playbackRate = 1;
        if (this._resultAvailable && (!this.isSampleMode() || this._sample)) {
            // A paused full-source seek can use the original's next presented
            // mediaTime as the result target. When both panes are short sample
            // clips, seek them together immediately; their relative timelines
            // already match and paused alignment can correct any rare mismatch.
            const canDeferResult = deferPausedResult
                && !this.usesSourcePreview()
                && pair.original.paused
                && pair.result.paused
                && typeof pair.original.requestVideoFrameCallback === 'function';
            if (canDeferResult) return;
            const resultSeconds = this.isSampleMode() ? seconds - this._sample.start : seconds;
            this._setTime(pair.result, resultSeconds, tolerance);
        }
    }

    _setTime(video, seconds, tolerance) {
        if (Math.abs(video.currentTime - seconds) > tolerance) video.currentTime = seconds;
    }

    waitForReady(video, scope = 'playback') {
        if (!video.seeking && video.readyState >= video.HAVE_FUTURE_DATA) return Promise.resolve();
        const pendingCancels = this.pendingReadyCancels[scope];
        if (!pendingCancels) return Promise.reject(new Error(`未知的媒體等待範圍：${scope}`));

        return new Promise((resolve, reject) => {
            let timer;
            const cleanup = () => {
                clearTimeout(timer);
                video.removeEventListener('canplay', checkReady);
                video.removeEventListener('seeked', checkReady);
                video.removeEventListener('error', onError);
                pendingCancels.delete(cancel);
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
            pendingCancels.add(cancel);
            timer = setTimeout(() => {
                cleanup();
                const error = new Error('影片載入逾時');
                error.code = 'MEDIA_TIMEOUT';
                reject(error);
            }, this.mediaReadyTimeoutMs);
        });
    }

    cancelReadyWaits(scope = 'playback') {
        const pendingCancels = this.pendingReadyCancels[scope];
        if (!pendingCancels) return;
        for (const cancel of Array.from(pendingCancels)) cancel();
    }

    trackPresentedFrames(video, onPresented) {
        if (typeof video.requestVideoFrameCallback !== 'function') return;
        const track = (_now, metadata) => {
            this.presentedMediaTimes.set(video, metadata.mediaTime);
            video.requestVideoFrameCallback(track);
            onPresented?.(metadata.mediaTime);
        };
        video.requestVideoFrameCallback(track);
    }

    presentedVideoTime(video) {
        if (video.paused || video.seeking) return video.currentTime;
        return this.presentedMediaTimes.get(video) ?? video.currentTime;
    }

    sampleStartSelection(video) {
        const currentTime = this.originalTimelineTime(Number(video?.currentTime) || 0);
        if (!video || video.seeking) return { time: currentTime, isFrameTime: false };
        const presentedTime = this.presentedMediaTimes.get(video);
        return Number.isFinite(presentedTime) && presentedTime >= 0
            ? { time: this.originalTimelineTime(presentedTime), isFrameTime: true }
            : { time: currentTime, isFrameTime: false };
    }

    pausedAlignmentTarget(original, result) {
        if (!this._resultAvailable
            || !original?.paused
            || !result?.paused
            || original.seeking
            || result.seeking) return null;
        const originalFrameTime = this.presentedMediaTimes.get(original);
        const resultFrameTime = this.presentedMediaTimes.get(result);
        if (!Number.isFinite(originalFrameTime)) return null;
        const target = this.isSampleMode() && this._sample && !this.usesSourcePreview()
            ? originalFrameTime - this._sample.start
            : originalFrameTime;
        const clampedTarget = Math.max(0, Math.min(
            target,
            Number.isFinite(result.duration) && result.duration > 0 ? result.duration : target,
        ));
        return !Number.isFinite(resultFrameTime) || Math.abs(clampedTarget - resultFrameTime) > 0.001
            ? clampedTarget
            : null;
    }

    waitForPresentedFrame(video) {
        if (typeof video.requestVideoFrameCallback !== 'function') return Promise.resolve();

        return new Promise((resolve) => {
            let frameCallbackId;
            const finish = () => {
                if (frameCallbackId !== undefined && typeof video.cancelVideoFrameCallback === 'function') {
                    video.cancelVideoFrameCallback(frameCallbackId);
                }
                if (this._cancelPresentedFrameWait === finish) this._cancelPresentedFrameWait = null;
                resolve();
            };
            this._cancelPresentedFrameWait?.();
            this._cancelPresentedFrameWait = finish;
            frameCallbackId = video.requestVideoFrameCallback(finish);
        });
    }

    cancelPresentedFrameWait() {
        this._cancelPresentedFrameWait?.();
    }

    beginPlayRequest() {
        this._playPending = true;
        this._playbackRequested = true;
        return ++this.playRequestId;
    }

    invalidatePlayRequest() {
        this._playPending = false;
        this._playbackRequested = false;
        this.playRequestId++;
    }

    isCurrentPlayRequest(requestId) { return requestId === this.playRequestId; }

    finishPlayRequest(requestId) {
        if (this.isCurrentPlayRequest(requestId)) this._playPending = false;
    }

    invalidateSamplePreparation() {
        this.samplePreparationGeneration++;
        this._preparedSamplePair = null;
        this.cancelReadyWaits('preparation');
    }

    shouldUseSampleBuffer(sample) {
        return !!sample && (!!sample.sourcePreviewPath || String(sample.sourceExt || '').toLowerCase() !== 'webm');
    }

    async prepareSamplePair({ activeOriginal, originalSrc, resultSrc, primeOriginal }) {
        this.cancelReadyWaits('preparation');
        const generation = this.samplePreparationGeneration;
        const pair = this.inactivePair();
        const sample = this._sample;
        this._preparedSamplePair = null;
        if (!pair || !this.shouldUseSampleBuffer(sample)) {
            for (const video of [pair?.original, pair?.result].filter(Boolean)) {
                video.removeAttribute('src');
                video.load();
            }
            return false;
        }

        pair.original.src = originalSrc;
        pair.result.src = resultSrc;
        primeOriginal(pair.original);
        const seekResultToStart = () => this._setTime(pair.result, 0, 0.01);
        if (pair.result.readyState === pair.result.HAVE_NOTHING) {
            pair.result.addEventListener('loadedmetadata', seekResultToStart, { once: true });
        } else {
            seekResultToStart();
        }
        try {
            await Promise.all([pair.original, pair.result].map((video) => this.waitForReady(video, 'preparation')));
            if (generation !== this.samplePreparationGeneration
                || sample !== this._sample
                || pair.original === activeOriginal) return false;
            this._preparedSamplePair = pair;
            return true;
        } catch (_) {
            return false;
        }
    }

    takePreparedSamplePair(activeOriginal) {
        const sample = this._sample;
        const pair = this._preparedSamplePair;
        if (!pair || !sample || pair.original === activeOriginal) return null;
        const ready = [pair.original, pair.result].every((video) => (
            video.readyState >= video.HAVE_FUTURE_DATA && !video.seeking
        ));
        const originalStart = sample.sourcePreviewPath ? 0 : sample.start;
        if (!ready || Math.abs(pair.original.currentTime - originalStart) > 0.1 || pair.result.currentTime > 0.1) return null;
        this._preparedSamplePair = null;
        return pair;
    }

    async loopSample({ activeOriginal, pause, activatePair, seek, play, prepareNext }) {
        const sample = this._sample;
        if (this.sampleLoopInProgress || !this.isSampleMode() || !sample) return;
        this.sampleLoopInProgress = true;
        // Chromium sets paused=true before dispatching a natural ended event.
        // Preserve the user's explicit playback intent so a sample boundary
        // cannot be mistaken for a manual pause.
        const wasPlaying = this._playbackRequested || this._playPending || !activeOriginal.paused;
        pause();
        const nextPair = this.takePreparedSamplePair(sample, activeOriginal);
        if (nextPair) activatePair(nextPair);
        seek(sample.start);
        try {
            if (wasPlaying) await play();
            if (this.shouldUseSampleBuffer(sample)) prepareNext();
        } finally {
            this.sampleLoopInProgress = false;
        }
    }

    async playInSync({ onTimeout, onStateChange }) {
        const pair = this.activePair();
        if (!pair?.original) return;
        const videos = this._resultAvailable && pair.result ? [pair.original, pair.result] : [pair.original];
        const requestId = this.beginPlayRequest();
        onStateChange?.();
        try {
            await Promise.all(videos.map((video) => this.waitForReady(video, 'playback')));
            if (!this.isCurrentPlayRequest(requestId)) return;
            // Issue every play request in the same JavaScript turn. Waiting
            // for the result to present a frame before starting the original
            // permanently gave the result a one-frame head start that fell
            // inside the old drift-correction dead zone.
            await Promise.all(videos.map((video) => video.play()));
        } catch (error) {
            this.cancelReadyWaits('playback');
            if (this.isCurrentPlayRequest(requestId)) {
                this._playbackRequested = false;
                pair.original.pause();
                pair.result?.pause();
                if (error.code === 'MEDIA_TIMEOUT') onTimeout?.();
            }
        } finally {
            if (this.isCurrentPlayRequest(requestId)) {
                this.finishPlayRequest(requestId);
                onStateChange?.();
            }
        }
    }

    async resync({ originalTime, resultTime, activeOriginal, play }) {
        if (this.resyncInProgress || this.sampleLoopInProgress) return;
        const pair = this.activePair();
        if (!pair?.original || !pair.result) return;
        this.resyncInProgress = true;
        const wasPlaying = this._playbackRequested || this._playPending || !pair.original.paused;
        pair.original.pause();
        pair.result.pause();
        this._setTime(pair.original, originalTime, 0.001);
        this._setTime(pair.result, resultTime, 0.001);
        try {
            await Promise.all([pair.original, pair.result].map((video) => this.waitForReady(video, 'resync')));
            if (wasPlaying && pair.original === activeOriginal) await play();
        } catch (_) {
            // A newer seek, pause, or source change owns the visible state.
        } finally {
            this.resyncInProgress = false;
        }
    }

    startSyncLoop({ requestFrame, cancelFrame, onTick }) {
        if (this._syncFrameId !== null) return;
        this.cancelSyncFrame = cancelFrame;
        const tick = () => {
            if (this._syncFrameId === null) return;
            onTick();
            if (this._syncFrameId === null) return;
            this._syncFrameId = requestFrame(tick);
        };
        this._syncFrameId = requestFrame(tick);
    }

    stopSyncLoop() {
        if (this._syncFrameId !== null) this.cancelSyncFrame?.(this._syncFrameId);
        this._syncFrameId = null;
        this.cancelSyncFrame = null;
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { PreviewController };
if (typeof globalThis !== 'undefined') globalThis.PreviewController = PreviewController;
})();
