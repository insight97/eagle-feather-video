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

const SUPPORTED_REALESRGAN_MODELS = [
    'realesr-animevideov3',
    'realesrgan-plus-anime',
    'realesrgan-plus',
];

function defaultVideo2XPath({ platform = process.platform, env = process.env, path = require('path') } = {}) {
    if (platform !== 'win32' || !env.LOCALAPPDATA) return null;
    return path.join(env.LOCALAPPDATA, 'Programs', 'video2x', 'video2x.exe');
}

function parseVideo2XVersion(output) {
    return String(output).match(/Video2X version\s+([^\s]+)/i)?.[1] || null;
}

function parseVideo2XDevices(output) {
    return [...String(output).matchAll(/^\s*(\d+)\.\s+(.+?)\s*$/gm)].map((match) => ({
        id: Number(match[1]),
        name: match[2],
    }));
}

function detectInstalledRealEsrganModels(fileNames) {
    const parts = new Map();
    for (const fileName of fileNames) {
        const match = String(fileName).match(/^(realesr-animevideov3|realesrgan-plus-anime|realesrgan-plus)-x([234])\.(bin|param)$/);
        if (!match) continue;
        const key = `${match[1]}:${match[2]}`;
        if (!parts.has(key)) parts.set(key, new Set());
        parts.get(key).add(match[3]);
    }
    const models = {};
    for (const [key, extensions] of parts) {
        if (!extensions.has('bin') || !extensions.has('param')) continue;
        const [name, scale] = key.split(':');
        if (!models[name]) models[name] = [];
        models[name].push(Number(scale));
    }
    for (const scales of Object.values(models)) scales.sort((a, b) => a - b);
    return models;
}

function buildVideo2XArgs(settings, { inputPath, outputPath, hardwareDecode = settings.video2xHardwareDecode === true }) {
    const scale = Number(settings.upscaleFactor);
    if (![2, 3, 4].includes(scale)) throw new Error(`Unsupported upscale factor: ${settings.upscaleFactor}`);
    const useNvenc = settings.hwAccel === 'nvenc' && !!VIDEO2X_NVENC_CODECS[settings.format];
    const codec = useNvenc ? VIDEO2X_NVENC_CODECS[settings.format] : VIDEO2X_CODECS[settings.format];
    if (!codec) throw new Error(`Unsupported Video2X output format: ${settings.format}`);
    const model = settings.video2xModel || 'realesr-animevideov3';
    if (!SUPPORTED_REALESRGAN_MODELS.includes(model)) {
        throw new Error(`Unsupported RealESRGAN model: ${model}`);
    }

    const args = [
        '-i', inputPath,
        '-o', outputPath,
        '-p', 'realesrgan',
        '-s', String(scale),
        '--realesrgan-model', model,
        '-d', String(settings.video2xDevice ?? 0),
        ...(hardwareDecode ? ['-a', 'cuda'] : []),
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

function isCudaDecodeFailure(error) {
    return /cuda|nvdec|cuvid|hwaccel|hardware (?:device|decod)|hwdevice/i.test(error?.message || String(error));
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

function validateVideo2XOutput({ source, output, scale, rotation = 0 }) {
    const errors = [];
    if (!(output?.sizeBytes > 0)) errors.push('輸出檔案為空');

    const factor = Number(scale);
    if (source?.width > 0 && source?.height > 0 && factor > 0) {
        const swapsDimensions = [90, 270].includes(Number(rotation));
        const expectedWidth = (swapsDimensions ? source.height : source.width) * factor;
        const expectedHeight = (swapsDimensions ? source.width : source.height) * factor;
        if (output?.width !== expectedWidth || output?.height !== expectedHeight) {
            errors.push(`解析度不符，預期 ${expectedWidth}×${expectedHeight}，實際 ${output?.width || '?'}×${output?.height || '?'}`);
        }
    }

    if (source?.durationSec > 0) {
        if (!(output?.durationSec > 0)) {
            errors.push('無法取得輸出影片時長');
        } else {
            const toleranceSec = Math.min(2, Math.max(0.5, source.durationSec * 0.001));
            const durationDifference = Math.abs(output.durationSec - source.durationSec);
            if (durationDifference > toleranceSec) {
                errors.push(`時長不符，原始 ${source.durationSec.toFixed(2)} 秒，輸出 ${output.durationSec.toFixed(2)} 秒`);
            }
        }
    }

    if (source?.audioCodec && !output?.audioCodec) errors.push('原始影片有音訊，但輸出音訊已遺失');
    return errors;
}

// See js/process-utils.js (loaded before this file) for the implementation.
function terminateVideo2XProcessTree(child, options) {
    return terminateChildProcessTree(child, options);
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

    async probeCapabilities() {
        if (!await this.isAvailable()) {
            return { available: false, ready: false, version: null, devices: [], models: {}, errors: ['找不到 Video2X CLI'] };
        }
        const errors = [];
        const [versionResult, devicesResult, modelsResult] = await Promise.allSettled([
            this._run(['-V']),
            this._run(['-l']),
            this._readRealEsrganModelFiles(),
        ]);
        const version = versionResult.status === 'fulfilled'
            ? parseVideo2XVersion(versionResult.value.stdout)
            : null;
        const devices = devicesResult.status === 'fulfilled'
            ? parseVideo2XDevices(devicesResult.value.stdout)
            : [];
        const models = modelsResult.status === 'fulfilled'
            ? detectInstalledRealEsrganModels(modelsResult.value)
            : {};
        if (!version) errors.push('無法取得 Video2X 版本');
        if (!devices.length) errors.push('找不到 Vulkan GPU');
        if (!SUPPORTED_REALESRGAN_MODELS.some((model) => models[model]?.length)) {
            errors.push('找不到支援的 RealESRGAN 模型');
        }
        return {
            available: true,
            ready: errors.length === 0,
            version,
            devices,
            models,
            errors,
        };
    }

    _run(args) {
        const execFile = require('util').promisify(require('child_process').execFile);
        return execFile(this.executablePath, args, {
            cwd: require('path').dirname(this.executablePath),
            windowsHide: true,
            timeout: 10000,
            maxBuffer: 1024 * 1024,
        });
    }

    _readRealEsrganModelFiles() {
        const modelDir = require('path').join(require('path').dirname(this.executablePath), 'models', 'realesrgan');
        return require('fs').promises.readdir(modelDir);
    }

    async upscale({ inputPath, outputPath, settings, onProgress, signal }) {
        if (!this.executablePath) return Promise.reject(new Error('Video2X 僅支援已安裝 CLI 的 Windows 環境'));
        const hardwareDecode = settings.video2xHardwareDecode === true;
        try {
            return await this._upscaleOnce({
                inputPath, outputPath, settings, onProgress, signal, hardwareDecode,
            });
        } catch (error) {
            if (!hardwareDecode || error.cancelled || !isCudaDecodeFailure(error)) throw error;
            await require('fs').promises.rm(outputPath, { force: true }).catch(() => {});
            onProgress?.({ percent: 0, phase: 'software-decode-retry' });
            return this._upscaleOnce({
                inputPath, outputPath, settings, onProgress, signal, hardwareDecode: false,
            });
        }
    }

    _upscaleOnce({ inputPath, outputPath, settings, onProgress, signal, hardwareDecode }) {
        const args = buildVideo2XArgs(settings, { inputPath, outputPath, hardwareDecode });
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
        detectInstalledRealEsrganModels,
        estimateVideo2XOutputBytes,
        hasCompletedVideo2XOutput,
        isCudaDecodeFailure,
        parseVideo2XDevices,
        parseVideo2XProgress,
        parseVideo2XProgressDetails,
        parseVideo2XVersion,
        terminateVideo2XProcessTree,
        validateVideo2XOutput,
    };
}
if (typeof globalThis !== 'undefined') {
    globalThis.Video2XClient = Video2XClient;
    globalThis.estimateVideo2XOutputBytes = estimateVideo2XOutputBytes;
    globalThis.validateVideo2XOutput = validateVideo2XOutput;
}
})();
