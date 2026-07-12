class PreviewController {
    constructor() {
        this.pairs = [];
        this.activePairIndex = 0;
        this.zoom = { scale: 1, tx: 0, ty: 0 };
        this.durationSec = 0;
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
}

if (typeof module !== 'undefined' && module.exports) module.exports = { PreviewController };
if (typeof globalThis !== 'undefined') globalThis.PreviewController = PreviewController;
