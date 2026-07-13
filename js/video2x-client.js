(() => {
const VIDEO2X_CODECS = {
    'mp4-h264': 'libx264',
    'mp4-h265': 'libx265',
    'webm-vp9': 'libvpx-vp9',
};

const VIDEO2X_NVENC_CODECS = {
    'mp4-h264': 'h264_nvenc',
    'mp4-h265': 'hevc_nvenc',
};

const VIDEO2X_NVENC_PRESET_BY_PRESET = {
    ultrafast: 'p1', superfast: 'p1', veryfast: 'p2',
    fast: 'p3', medium: 'p4', slow: 'p5', slower: 'p6', veryslow: 'p7',
};

function defaultVideo2XPath({ platform = process.platform, env = process.env, path = require('path') } = {}) {
    if (platform !== 'win32' || !env.LOCALAPPDATA) return null;
    return path.join(env.LOCALAPPDATA, 'Programs', 'video2x', 'video2x.exe');
}

function buildVideo2XArgs(settings, { inputPath, outputPath }) {
    const scale = Number(settings.upscaleFactor);
    if (![2, 3, 4].includes(scale)) throw new Error(`Unsupported upscale factor: ${settings.upscaleFactor}`);
    const useNvenc = settings.hwAccel === 'nvenc' && !!VIDEO2X_NVENC_CODECS[settings.format];
    const codec = useNvenc ? VIDEO2X_NVENC_CODECS[settings.format] : VIDEO2X_CODECS[settings.format];
    if (!codec) throw new Error(`Unsupported Video2X output format: ${settings.format}`);

    const args = [
        '-i', inputPath,
        '-o', outputPath,
        '-p', 'realesrgan',
        '-s', String(scale),
        '--realesrgan-model', 'realesr-animevideov3',
        '-d', String(settings.video2xDevice ?? 0),
        '-c', codec,
    ];
    if (useNvenc) {
        args.push(
            '-e', 'rc=vbr',
            '-e', `cq=${settings.crf}`,
            '-e', `preset=${VIDEO2X_NVENC_PRESET_BY_PRESET[settings.preset] || 'p4'}`,
        );
    } else {
        args.push(
            '-e', `crf=${settings.crf}`,
            '-e', `preset=${settings.preset || 'medium'}`,
        );
    }
    args.push('--log-level', 'info');
    return args;
}

function parseVideo2XProgress(text) {
    // Video2X 6.4 writes an in-place terminal line such as:
    //   \r\x1b[Kframe=12/240 (5.00%); fps=...
    // The percentage starts after "(" rather than whitespace, and a pipe can
    // split that line across chunks. The caller retains a short rolling
    // buffer; this parser also accepts a plain percentage for compatibility.
    const details = parseVideo2XProgressDetails(text);
    if (details) return details.percent;
    const matches = [...String(text).matchAll(/(?:[^\d.]|^)(\d{1,3}(?:\.\d+)?)%/g)];
    if (!matches.length) return null;
    return Math.min(100, Math.max(0, Number(matches[matches.length - 1][1])));
}

function parseVideo2XProgressDetails(text) {
    const matches = [...String(text).matchAll(
        /frame=(\d+)\/(\d+)\s+\((\d{1,3}(?:\.\d+)?)%\);\s*fps=(\d+(?:\.\d+)?);\s*elapsed=(\d{2}:\d{2}:\d{2});\s*remaining=(\d{2}:\d{2}:\d{2})/g,
    )];
    if (!matches.length) return null;
    const match = matches[matches.length - 1];
    return {
        processedFrames: Number(match[1]),
        totalFrames: Number(match[2]),
        percent: Math.min(100, Math.max(0, Number(match[3]))),
        fps: Number(match[4]),
        elapsed: match[5],
        remaining: match[6],
    };
}

function hasCompletedVideo2XOutput(logText, outputPath, fs = require('fs')) {
    if (!/Total frames processed:\s*\d+[\s\S]*Output written to:/i.test(String(logText))) return false;
    try {
        return fs.statSync(outputPath).size > 0;
    } catch (_) {
        return false;
    }
}

function estimateVideo2XOutputBytes({
    sampleBytes,
    sampleDurationSec,
    fullDurationSec,
    sourceAudioCodec,
    sourceAudioBitrateKbps,
}) {
    if (!(sampleBytes >= 0) || !(sampleDurationSec > 0) || !(fullDurationSec > 0)) return null;
    const estimatedVideoBytes = (sampleBytes / sampleDurationSec) * fullDurationSec;
    const audioKbps = sourceAudioCodec ? (sourceAudioBitrateKbps || 160) : 0;
    const estimatedAudioBytes = audioKbps * 1000 / 8 * fullDurationSec;
    return Math.round(estimatedVideoBytes + estimatedAudioBytes);
}

function terminateVideo2XProcessTree(child, {
    platform = process.platform,
    spawn = require('child_process').spawn,
} = {}) {
    const fallback = () => {
        try { child.kill('SIGKILL'); } catch (_) {}
    };
    if (platform !== 'win32' || !child.pid) {
        fallback();
        return null;
    }
    try {
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
            windowsHide: true,
            stdio: 'ignore',
        });
        killer.once('error', fallback);
        killer.once('close', (code) => {
            if (code !== 0) fallback();
        });
        return killer;
    } catch (_) {
        fallback();
        return null;
    }
}

class Video2XClient {
    constructor({ executablePath } = {}) {
        this.executablePath = executablePath || defaultVideo2XPath();
    }

    async isAvailable() {
        if (!this.executablePath) return false;
        try {
            await require('fs').promises.access(this.executablePath);
            return true;
        } catch (_) {
            return false;
        }
    }

    upscale({ inputPath, outputPath, settings, onProgress, signal }) {
        if (!this.executablePath) return Promise.reject(new Error('Video2X 僅支援已安裝 CLI 的 Windows 環境'));
        const args = buildVideo2XArgs(settings, { inputPath, outputPath });
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(this._cancelledError());
            const child = require('child_process').spawn(this.executablePath, args, {
                cwd: require('path').dirname(this.executablePath),
                windowsHide: true,
            });
            let stderrTail = '';
            let progressBuffer = '';
            const consume = (chunk) => {
                const value = chunk.toString();
                stderrTail = (stderrTail + value).slice(-6000);
                progressBuffer = (progressBuffer + value).slice(-1000);
                const details = parseVideo2XProgressDetails(progressBuffer);
                if (details) onProgress?.(details);
                else {
                    const percent = parseVideo2XProgress(progressBuffer);
                    if (percent != null) onProgress?.({ percent });
                }
            };
            child.stdout.on('data', consume);
            child.stderr.on('data', consume);
            const onAbort = () => terminateVideo2XProcessTree(child);
            signal?.addEventListener('abort', onAbort, { once: true });
            child.on('error', (error) => {
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            });
            child.on('close', (code) => {
                signal?.removeEventListener('abort', onAbort);
                if (signal?.aborted) return reject(this._cancelledError());
                if (code === 0) {
                    onProgress?.({ percent: 100 });
                    return resolve();
                }
                // Video2X 6.4 on Windows can finish its pipeline, print the
                // success summary and write a valid output, then report a
                // non-zero process code during native teardown. Accept only
                // the strong combination of its success-only summary and the
                // exact requested output existing with content; partial files
                // from genuine processing failures still reject below.
                if (hasCompletedVideo2XOutput(stderrTail, outputPath)) {
                    onProgress?.({ percent: 100 });
                    return resolve();
                }
                reject(new Error(`Video2X exited with code ${code}\n${stderrTail}`));
            });
        });
    }

    _cancelledError() {
        const error = new Error('Video2X cancelled');
        error.cancelled = true;
        return error;
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        Video2XClient,
        buildVideo2XArgs,
        defaultVideo2XPath,
        estimateVideo2XOutputBytes,
        hasCompletedVideo2XOutput,
        parseVideo2XProgress,
        parseVideo2XProgressDetails,
        terminateVideo2XProcessTree,
    };
}
if (typeof globalThis !== 'undefined') {
    globalThis.Video2XClient = Video2XClient;
    globalThis.estimateVideo2XOutputBytes = estimateVideo2XOutputBytes;
}
})();
