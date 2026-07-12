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
}

if (typeof module !== 'undefined' && module.exports) module.exports = { PreviewController };
if (typeof globalThis !== 'undefined') globalThis.PreviewController = PreviewController;
