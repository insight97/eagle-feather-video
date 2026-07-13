(() => {
'use strict';

const TEMP_FILE_PREFIX = 'eagle-compress-';
const DEFAULT_DELETE_ATTEMPTS = 8;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_CLEANUP_CONCURRENCY = 6;
const RETRYABLE_DELETE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Deletes one of our temporary files and waits until the filesystem operation
// has completed. Windows may briefly keep a Chromium media handle open after
// a video element changes source, so retry transient deletion failures.
async function deleteFileWithRetry(filePath, {
    attempts = DEFAULT_DELETE_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    unlink = (path) => require('fs').promises.unlink(path),
    wait = delay,
} = {}) {
    if (!filePath) return { deleted: false, skipped: true };

    const maxAttempts = Math.max(1, Number(attempts) || DEFAULT_DELETE_ATTEMPTS);
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await unlink(filePath);
            return { deleted: true };
        } catch (err) {
            if (err.code === 'ENOENT') return { deleted: true };
            lastError = err;
            if (!RETRYABLE_DELETE_CODES.has(err.code)) break;
            if (attempt < maxAttempts) await wait(retryDelayMs * attempt);
        }
    }

    return { deleted: false, error: lastError };
}

// Reclaims files left by a previous plugin session. Only regular files with
// our exact prefix are considered, and only files older than the caller's
// retention window are touched. The age guard protects files from a currently
// active session when this cleanup runs during plugin startup.
async function cleanupOrphanedTempFiles({
    tempDir = require('os').tmpdir(),
    prefix = TEMP_FILE_PREFIX,
    olderThanMs = 24 * 60 * 60 * 1000,
    now = Date.now(),
    concurrency = DEFAULT_CLEANUP_CONCURRENCY,
    deleteFile = deleteFileWithRetry,
} = {}) {
    const fs = require('fs').promises;
    const path = require('path');
    let entries;

    try {
        entries = await fs.readdir(tempDir, { withFileTypes: true });
    } catch (err) {
        if (err.code === 'ENOENT') return { scanned: 0, candidates: 0, deleted: 0, failed: [] };
        return { scanned: 0, candidates: 0, deleted: 0, failed: [{ path: tempDir, error: err }] };
    }

    const candidates = [];
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
        const filePath = path.join(tempDir, entry.name);
        try {
            const stat = await fs.stat(filePath);
            if (now - stat.mtimeMs >= olderThanMs) candidates.push(filePath);
        } catch (err) {
            if (err.code !== 'ENOENT') candidates.push({ path: filePath, error: err });
        }
    }

    const results = new Array(candidates.length);
    let nextIndex = 0;
    const workerCount = Math.min(
        candidates.length,
        Math.max(1, Math.floor(Number(concurrency) || DEFAULT_CLEANUP_CONCURRENCY)),
    );
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (nextIndex < candidates.length) {
            const index = nextIndex++;
            const candidate = candidates[index];
            results[index] = typeof candidate === 'object'
                ? { path: candidate.path, deleted: false, error: candidate.error }
                : { path: candidate, ...await deleteFile(candidate) };
        }
    }));
    const failed = results.filter((result) => !result.deleted && !result.skipped);

    return {
        scanned: entries.length,
        candidates: candidates.length,
        deleted: results.filter((result) => result.deleted).length,
        failed,
    };
}

const tempFileUtils = {
    TEMP_FILE_PREFIX,
    cleanupOrphanedTempFiles,
    deleteFileWithRetry,
};

// Classic scripts in Eagle's renderer may expose a `module` object whose
// relative require base is not the plugin directory. Export CommonJS only in
// Node (tests); the renderer consumes one explicit global namespace.
if (typeof window === 'undefined' && typeof module !== 'undefined' && module.exports) {
    module.exports = tempFileUtils;
}
if (typeof globalThis !== 'undefined') globalThis.TempFileUtils = tempFileUtils;
})();
