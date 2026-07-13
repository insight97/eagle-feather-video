(() => {
'use strict';

class PreviewController {
    constructor({ mediaReadyTimeoutMs = 10000 } = {}) {
        this.pairs = [];
        this.activePairIndex = 0;
        this.zoom = { scale: 1, tx: 0, ty: 0 };
        this.durationSec = 0;
        this.mediaReadyTimeoutMs = mediaReadyTimeoutMs;
        this.pendingReadyCancels = {
            playback: new Set(),
            preparation: new Set(),
            resync: new Set(),
        };
        this.playRequestId = 0;
        this.playPending = false;
        this.samplePreparationGeneration = 0;
        this.preparedSamplePair = null;
        this.sampleLoopInProgress = false;
        this.resyncInProgress = false;
        this.syncFrameId = null;
        this.cancelSyncFrame = null;
    }

    setPairs(pairs, activeIndex = 0) {
        this.pairs = pairs;
        this.activePairIndex = activeIndex;
        return this.activePair();
    }

    activePair() { return this.pairs[this.activePairIndex]; }
    inactivePair() { return this.pairs[this.activePairIndex === 0 ? 1 : 0]; }
    originalVideos() { return this.pairs.map((pair) => pair.original).filter(Boolean); }
    resultVideos() { return this.pairs.map((pair) => pair.result).filter(Boolean); }
    allVideos() { return [...this.originalVideos(), ...this.resultVideos()]; }

    activatePair(pair) {
        const index = this.pairs.indexOf(pair);
        if (index === -1) return null;
        this.activePairIndex = index;
        for (const candidate of this.pairs) {
            const hidden = candidate !== pair;
            if (candidate.original) candidate.original.hidden = hidden;
            if (candidate.result) candidate.result.hidden = hidden;
        }
        return pair;
    }

    resetZoom() {
        this.zoom = { scale: 1, tx: 0, ty: 0 };
        return this.zoom;
    }

    zoomBy(factor) {
        const previousScale = this.zoom.scale;
        const scale = Math.min(12, Math.max(1, previousScale * factor));
        if (scale === 1) {
            this.zoom.tx = 0;
            this.zoom.ty = 0;
        } else if (previousScale > 0) {
            const ratio = scale / previousScale;
            this.zoom.tx *= ratio;
            this.zoom.ty *= ratio;
        }
        this.zoom.scale = scale;
        return this.zoom;
    }

    panBy(dx, dy) {
        this.zoom.tx += dx;
        this.zoom.ty += dy;
        return this.zoom;
    }

    currentWindow({ mode, sample, mediaDuration }) {
        if (mode === 'sample' && sample) return { start: sample.start, duration: sample.duration };
        return {
            start: 0,
            duration: Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : this.durationSec,
        };
    }

    playbackRateForDrift(drift) {
        if (Math.abs(drift) < 0.04) return 1;
        return Math.min(1.05, Math.max(0.95, 1 + drift * 0.2));
    }

    updateAudioSource({ resultAvailable, resultHasAudio }) {
        const useResultAudio = resultAvailable && resultHasAudio;
        this.originalVideos().forEach((video) => { video.muted = useResultAudio; });
        this.resultVideos().forEach((video) => { video.muted = !useResultAudio; });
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

    seek(seconds, { resultAvailable, mode = 'normal', sample = null, tolerance = 0.001 } = {}) {
        const pair = this.activePair();
        if (!pair?.original) return;
        pair.original.playbackRate = 1;
        this._setTime(pair.original, seconds, tolerance);
        if (!pair.result) return;
        pair.result.playbackRate = 1;
        if (resultAvailable) {
            const resultSeconds = mode === 'sample' && sample ? seconds - sample.start : seconds;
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

    beginPlayRequest() {
        this.playPending = true;
        return ++this.playRequestId;
    }

    invalidatePlayRequest() {
        this.playPending = false;
        this.playRequestId++;
    }

    isCurrentPlayRequest(requestId) { return requestId === this.playRequestId; }

    finishPlayRequest(requestId) {
        if (this.isCurrentPlayRequest(requestId)) this.playPending = false;
    }

    invalidateSamplePreparation() {
        this.samplePreparationGeneration++;
        this.preparedSamplePair = null;
        this.cancelReadyWaits('preparation');
    }

    shouldUseSampleBuffer(sample) {
        return !!sample && String(sample.sourceExt || '').toLowerCase() !== 'webm';
    }

    async prepareSamplePair({ sample, activeOriginal, originalSrc, resultSrc, primeOriginal, getCurrentSample }) {
        this.cancelReadyWaits('preparation');
        const generation = this.samplePreparationGeneration;
        const pair = this.inactivePair();
        this.preparedSamplePair = null;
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
                || sample !== getCurrentSample()
                || pair.original === activeOriginal) return false;
            this.preparedSamplePair = pair;
            return true;
        } catch (_) {
            return false;
        }
    }

    takePreparedSamplePair(sample, activeOriginal) {
        const pair = this.preparedSamplePair;
        if (!pair || !sample || pair.original === activeOriginal) return null;
        const ready = [pair.original, pair.result].every((video) => (
            video.readyState >= video.HAVE_FUTURE_DATA && !video.seeking
        ));
        if (!ready || Math.abs(pair.original.currentTime - sample.start) > 0.1 || pair.result.currentTime > 0.1) return null;
        this.preparedSamplePair = null;
        return pair;
    }

    async loopSample({ mode, sample, activeOriginal, pause, activatePair, seek, play, prepareNext }) {
        if (this.sampleLoopInProgress || mode !== 'sample' || !sample) return;
        this.sampleLoopInProgress = true;
        const wasPlaying = this.playPending || !activeOriginal.paused;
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

    async playInSync({ resultAvailable, waitForPresentedFrame, onTimeout, onStateChange }) {
        const pair = this.activePair();
        if (!pair?.original) return;
        const videos = resultAvailable && pair.result ? [pair.original, pair.result] : [pair.original];
        const requestId = this.beginPlayRequest();
        onStateChange?.();
        try {
            await Promise.all(videos.map((video) => this.waitForReady(video, 'playback')));
            if (!this.isCurrentPlayRequest(requestId)) return;
            if (resultAvailable && pair.result) {
                await pair.result.play();
                await waitForPresentedFrame(pair.result);
                if (!this.isCurrentPlayRequest(requestId)) {
                    pair.result.pause();
                    return;
                }
            }
            await pair.original.play();
        } catch (error) {
            this.cancelReadyWaits('playback');
            if (this.isCurrentPlayRequest(requestId)) {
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
        const wasPlaying = this.playPending || !pair.original.paused;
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
        if (this.syncFrameId !== null) return;
        this.cancelSyncFrame = cancelFrame;
        const tick = () => {
            if (this.syncFrameId === null) return;
            onTick();
            if (this.syncFrameId === null) return;
            this.syncFrameId = requestFrame(tick);
        };
        this.syncFrameId = requestFrame(tick);
    }

    stopSyncLoop() {
        if (this.syncFrameId !== null) this.cancelSyncFrame?.(this.syncFrameId);
        this.syncFrameId = null;
        this.cancelSyncFrame = null;
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { PreviewController };
if (typeof globalThis !== 'undefined') globalThis.PreviewController = PreviewController;
})();
