(() => {
// Experimental capabilities live behind explicit switches so the stable
// FFmpeg compression path can be restored without reverting code.
const FEATURES = Object.freeze({
    video2xUpscale: true,
    realEsrganNcnnUpscale: true,
});

if (typeof module !== 'undefined' && module.exports) module.exports = { FEATURES };
if (typeof globalThis !== 'undefined') globalThis.FEATURES = FEATURES;
})();
