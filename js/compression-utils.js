(() => {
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

function calculateSizeChange(before, after) {
    if (!(before > 0) || !(after >= 0)) return null;
    const difference = Math.abs(before - after);
    return {
        isLarger: after > before,
        difference,
        percent: difference / before * 100,
    };
}

function parseTagList(value) {
    return Array.from(new Set(String(value || '')
        .split(/[,\n]/)
        .map((tag) => tag.trim())
        .filter(Boolean)));
}

function applyTagRules(tags, tagRules) {
    const removeTags = new Set(tagRules?.remove || []);
    const result = (tags || []).filter((tag) => !removeTags.has(tag));
    const existingTags = new Set(result);
    for (const tag of tagRules?.add || []) {
        if (existingTags.has(tag)) continue;
        result.push(tag);
        existingTags.add(tag);
    }
    return result;
}

function tagsEqual(left, right) {
    return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function buildOutputItemName(name, processingMode) {
    const upscaled = processingMode === 'video2x' || processingMode === 'realesrgan-ncnn';
    return `${name} (${upscaled ? 'upscaled' : 'compressed'})`;
}

const compressionUtils = {
    applyTagRules,
    buildOutputItemName,
    calculateSizeChange,
    formatBytes,
    parseTagList,
    tagsEqual,
};
if (typeof module !== 'undefined' && module.exports) module.exports = compressionUtils;
if (typeof globalThis !== 'undefined') Object.assign(globalThis, compressionUtils);
})();
