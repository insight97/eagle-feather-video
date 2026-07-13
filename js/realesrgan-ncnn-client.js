(() => {
const NCNN_MODELS = Object.freeze({
    'Photo-Small-W2xEX': {
        scale: 2,
        label: 'Photo-Small-W2xEX',
        description: '適合真人、攝影與一般影片的快速 2× 放大模型。',
    },
});

const NCNN_INSTALL_ASSETS = Object.freeze({
    cli: Object.freeze({
        url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip',
        sha256: 'abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d',
        fileName: 'realesrgan-ncnn-vulkan-windows.zip',
    }),
    modelParam: Object.freeze({
        url: 'https://huggingface.co/randomblock1/W2xEX-ESRGAN/resolve/25002023c5447ebd9b36b73f98777a4b4be54fec/Photo-Small-W2xEX.param',
        sha256: '98a4b5792ea3554dba091e77b58deab32747d04e37d045e510992b3c08296dd6',
        fileName: 'Photo-Small-W2xEX.param',
    }),
    modelBin: Object.freeze({
        url: 'https://huggingface.co/randomblock1/W2xEX-ESRGAN/resolve/25002023c5447ebd9b36b73f98777a4b4be54fec/Photo-Small-W2xEX.bin',
        sha256: 'd78ba16ae82c4b0a1597fa1d2b02fa12bf04af138a2a601223348e1b91c2d3a2',
        fileName: 'Photo-Small-W2xEX.bin',
    }),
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

function sha256File(filePath, { fs = require('fs'), crypto = require('crypto') } = {}) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function downloadFile(url, destinationPath, {
    onProgress,
    https = require('https'),
    fs = require('fs'),
    redirectsRemaining = 8,
} = {}) {
    return new Promise((resolve, reject) => {
        const request = https.get(url, { headers: { 'User-Agent': 'Eagle-Video-Compressor' } }, (response) => {
            const statusCode = response.statusCode || 0;
            if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
                response.resume();
                if (redirectsRemaining <= 0) return reject(new Error('下載重新導向次數過多'));
                const redirectedUrl = new URL(response.headers.location, url).href;
                return downloadFile(redirectedUrl, destinationPath, {
                    onProgress, https, fs, redirectsRemaining: redirectsRemaining - 1,
                }).then(resolve, reject);
            }
            if (statusCode !== 200) {
                response.resume();
                return reject(new Error(`下載失敗（HTTP ${statusCode}）`));
            }
            const totalBytes = Number(response.headers['content-length']) || null;
            let downloadedBytes = 0;
            const output = fs.createWriteStream(destinationPath);
            const fail = (error) => {
                output.destroy();
                fs.promises.unlink(destinationPath).catch(() => {}).finally(() => reject(error));
            };
            response.on('data', (chunk) => {
                downloadedBytes += chunk.length;
                onProgress?.({ downloadedBytes, totalBytes });
            });
            response.on('error', fail);
            output.on('error', fail);
            output.on('finish', () => output.close(resolve));
            response.pipe(output);
        });
        request.on('error', reject);
        request.setTimeout(30000, () => request.destroy(new Error('下載逾時')));
    });
}

function extractZipArchive(zipPath, destinationPath, {
    execFile = require('util').promisify(require('child_process').execFile),
} = {}) {
    return execFile('tar.exe', ['-xf', zipPath, '-C', destinationPath], {
        windowsHide: true,
        timeout: 60000,
        maxBuffer: 1024 * 1024,
    });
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
    constructor({
        executablePath,
        assets = NCNN_INSTALL_ASSETS,
        downloader = downloadFile,
        extractor = extractZipArchive,
        platform = process.platform,
    } = {}) {
        this.executablePath = executablePath || defaultRealEsrganNcnnPath();
        this.assets = assets;
        this._downloadFile = downloader;
        this._extractArchive = extractor;
        this.platform = platform;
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

    async install({ onProgress } = {}) {
        if (!this.executablePath || this.platform !== 'win32') {
            throw new Error('Real-ESRGAN NCNN 自動安裝目前僅支援 Windows');
        }
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const workDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'eagle-ncnn-install-'));
        const extractedDirectory = path.join(workDirectory, 'extracted');
        const installDirectory = path.dirname(this.executablePath);
        const modelDirectory = path.join(installDirectory, 'models');
        const steps = [
            { key: 'cli', start: 0, span: 75, label: '下載 NCNN 引擎' },
            { key: 'modelParam', start: 75, span: 2, label: '下載模型設定' },
            { key: 'modelBin', start: 77, span: 18, label: '下載 Photo-Small 模型' },
        ];
        try {
            await fs.promises.mkdir(extractedDirectory);
            for (const step of steps) {
                const asset = this.assets[step.key];
                const destinationPath = path.join(workDirectory, asset.fileName);
                onProgress?.({ phase: step.label, percent: step.start });
                await this._downloadFile(asset.url, destinationPath, {
                    onProgress: ({ downloadedBytes, totalBytes }) => {
                        const fraction = totalBytes ? Math.min(1, downloadedBytes / totalBytes) : 0;
                        onProgress?.({ phase: step.label, percent: step.start + step.span * fraction });
                    },
                });
                const actualHash = await sha256File(destinationPath);
                if (actualHash !== asset.sha256) {
                    throw new Error(`${asset.fileName} 驗證失敗，下載內容可能已變更`);
                }
            }

            onProgress?.({ phase: '解壓縮 NCNN 引擎', percent: 95 });
            await this._extractArchive(path.join(workDirectory, this.assets.cli.fileName), extractedDirectory);
            const requiredFiles = ['realesrgan-ncnn-vulkan.exe', 'vcomp140.dll'];
            for (const fileName of requiredFiles) {
                await fs.promises.access(path.join(extractedDirectory, fileName));
            }

            onProgress?.({ phase: '安裝檔案', percent: 97 });
            await fs.promises.mkdir(modelDirectory, { recursive: true });
            await Promise.all([
                ...requiredFiles.map((fileName) => fs.promises.copyFile(
                    path.join(extractedDirectory, fileName), path.join(installDirectory, fileName),
                )),
                fs.promises.copyFile(
                    path.join(workDirectory, this.assets.modelParam.fileName),
                    path.join(modelDirectory, this.assets.modelParam.fileName),
                ),
                fs.promises.copyFile(
                    path.join(workDirectory, this.assets.modelBin.fileName),
                    path.join(modelDirectory, this.assets.modelBin.fileName),
                ),
            ]);
            const capabilities = await this.probeCapabilities();
            if (!capabilities.ready) throw new Error(capabilities.errors.join('；') || '安裝後驗證失敗');
            onProgress?.({ phase: '安裝完成', percent: 100 });
            return capabilities;
        } finally {
            await fs.promises.rm(workDirectory, { recursive: true, force: true }).catch(() => {});
        }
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
        NCNN_INSTALL_ASSETS,
        RealEsrganNcnnClient,
        buildRealEsrganNcnnArgs,
        defaultRealEsrganNcnnPath,
        detectInstalledNcnnModels,
        parseRealEsrganNcnnProgress,
        downloadFile,
        extractZipArchive,
        sha256File,
        terminateNcnnProcessTree,
    };
}
if (typeof globalThis !== 'undefined') {
    globalThis.NCNN_MODELS = NCNN_MODELS;
    globalThis.RealEsrganNcnnClient = RealEsrganNcnnClient;
}
})();
