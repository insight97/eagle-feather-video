(() => {
const NCNN_MODELS = Object.freeze({
    'Photo-Small-W2xEX': {
        scale: 2,
        label: 'Photo-Small-W2xEX',
        description: '適合真人、攝影與一般影片的快速 2× 放大模型。',
    },
});

function defaultRealEsrganNcnnPath({ platform = process.platform, env = process.env, path = require('path') } = {}) {
    if (platform !== 'win32' || !env.LOCALAPPDATA) return null;
    return path.join(env.LOCALAPPDATA, 'Programs', 'realesrgan-ncnn-vulkan', 'realesrgan-ncnn-vulkan.exe');
}

function detectInstalledNcnnModels(fileNames) {
    const parts = new Map();
    for (const fileName of fileNames) {
        const match = String(fileName).match(/^(.+)\.(bin|param)$/i);
        if (!match || !NCNN_MODELS[match[1]]) continue;
        if (!parts.has(match[1])) parts.set(match[1], new Set());
        parts.get(match[1]).add(match[2].toLowerCase());
    }
    return Object.fromEntries([...parts]
        .filter(([, extensions]) => extensions.has('bin') && extensions.has('param'))
        .map(([name]) => [name, NCNN_MODELS[name].scale]));
}

function buildRealEsrganNcnnArgs(settings, { inputDirectory, outputDirectory, modelDirectory }) {
    const model = settings.ncnnModel || 'Photo-Small-W2xEX';
    const definition = NCNN_MODELS[model];
    if (!definition) throw new Error(`Unsupported NCNN model: ${model}`);
    if (Number(settings.upscaleFactor) !== definition.scale) {
        throw new Error(`${model} only supports ${definition.scale}x upscale`);
    }
    return [
        '-i', inputDirectory,
        '-o', outputDirectory,
        '-m', modelDirectory,
        '-n', model,
        '-s', String(definition.scale),
        '-f', 'png',
        '-v',
    ];
}

function parseRealEsrganNcnnProgress(text, { completedFrames = 0, totalFrames = 1 } = {}) {
    const percentages = [...String(text).matchAll(/(?:^|\s)(\d{1,3}(?:\.\d+)?)%/g)];
    const currentPercent = percentages.length
        ? Math.min(100, Math.max(0, Number(percentages[percentages.length - 1][1])))
        : 0;
    return Math.min(100, ((completedFrames + currentPercent / 100) / Math.max(1, totalFrames)) * 100);
}

function terminateNcnnProcessTree(child, {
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
        killer.once('close', (code) => { if (code !== 0) fallback(); });
        return killer;
    } catch (_) {
        fallback();
        return null;
    }
}

class RealEsrganNcnnClient {
    constructor({ executablePath } = {}) {
        this.executablePath = executablePath || defaultRealEsrganNcnnPath();
    }

    get modelDirectory() {
        return this.executablePath
            ? require('path').join(require('path').dirname(this.executablePath), 'models')
            : null;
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
            return { available: false, ready: false, models: {}, errors: ['找不到 Real-ESRGAN NCNN CLI'] };
        }
        let models = {};
        try {
            models = detectInstalledNcnnModels(await require('fs').promises.readdir(this.modelDirectory));
        } catch (_) {}
        const errors = [];
        if (!Object.keys(models).length) errors.push('找不到 Photo-Small-W2xEX 模型');
        return { available: true, ready: errors.length === 0, models, errors };
    }

    async upscaleFrames({ inputDirectory, outputDirectory, settings, onProgress, signal }) {
        if (!this.executablePath) throw new Error('Real-ESRGAN NCNN 僅支援已安裝 CLI 的 Windows 環境');
        const fs = require('fs');
        const inputFiles = (await fs.promises.readdir(inputDirectory))
            .filter((name) => /\.(png|jpe?g|webp)$/i.test(name));
        if (!inputFiles.length) throw new Error('FFmpeg 未產生可供 AI 放大的影格');
        const args = buildRealEsrganNcnnArgs(settings, {
            inputDirectory,
            outputDirectory,
            modelDirectory: this.modelDirectory,
        });
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(this._cancelledError());
            const child = require('child_process').spawn(this.executablePath, args, {
                cwd: require('path').dirname(this.executablePath),
                windowsHide: true,
            });
            let stderrTail = '';
            let buffer = '';
            let completedFrames = 0;
            const totalFrames = inputFiles.length;
            const consume = (chunk) => {
                const value = chunk.toString();
                stderrTail = (stderrTail + value).slice(-6000);
                buffer += value.replace(/\r/g, '\n');
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    if (/\s->\s.+\sdone\s*$/i.test(line)) completedFrames += 1;
                    onProgress?.({
                        percent: parseRealEsrganNcnnProgress(line, { completedFrames, totalFrames }),
                        processedFrames: completedFrames,
                        totalFrames,
                    });
                }
            };
            child.stdout.on('data', consume);
            child.stderr.on('data', consume);
            const onAbort = () => terminateNcnnProcessTree(child);
            signal?.addEventListener('abort', onAbort, { once: true });
            child.on('error', (error) => {
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            });
            child.on('close', (code) => {
                signal?.removeEventListener('abort', onAbort);
                if (signal?.aborted) return reject(this._cancelledError());
                if (code === 0) {
                    onProgress?.({ percent: 100, processedFrames: totalFrames, totalFrames });
                    return resolve();
                }
                reject(new Error(`Real-ESRGAN NCNN exited with code ${code}\n${stderrTail}`));
            });
        });
    }

    _cancelledError() {
        const error = new Error('Real-ESRGAN NCNN cancelled');
        error.cancelled = true;
        return error;
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        NCNN_MODELS,
        RealEsrganNcnnClient,
        buildRealEsrganNcnnArgs,
        defaultRealEsrganNcnnPath,
        detectInstalledNcnnModels,
        parseRealEsrganNcnnProgress,
        terminateNcnnProcessTree,
    };
}
if (typeof globalThis !== 'undefined') {
    globalThis.NCNN_MODELS = NCNN_MODELS;
    globalThis.RealEsrganNcnnClient = RealEsrganNcnnClient;
}
})();
