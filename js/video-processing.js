(() => {
class VideoProcessing {
    constructor({
        ffmpeg,
        video2x = null,
        ncnn = null,
        tempFiles = {},
        fs = require('fs'),
        os = require('os'),
        path = require('path'),
        formatProfiles = globalThis.FFMPEG_FORMAT_PROFILES || {},
        shouldApplyResolutionLimit = globalThis.shouldApplyResolutionLimit || (() => false),
        validateVideo2XOutput = globalThis.validateVideo2XOutput || (() => []),
        estimateVideo2XOutputBytes = globalThis.estimateVideo2XOutputBytes || (() => {
            throw new Error('VideoProcessing requires estimateVideo2XOutputBytes');
        }),
        metadataRotationFor = globalThis.metadataRotationFor || ((sourceRotation, requestedRotation) => {
            const value = Number(sourceRotation) - Number(requestedRotation);
            return Number.isFinite(value) ? ((Math.round(value) % 360) + 360) % 360 : 0;
        }),
        normalizeDisplayRotation = globalThis.normalizeDisplayRotation || ((rotation) => {
            const value = Number(rotation);
            return Number.isFinite(value) ? ((Math.round(value) % 360) + 360) % 360 : 0;
        }),
        createTempPath = null,
        readFileSize = null,
    } = {}) {
        if (!ffmpeg) throw new TypeError('ffmpeg adapter is required');
        this.ffmpeg = ffmpeg;
        this.video2x = video2x;
        this.ncnn = ncnn;
        this.fs = fs;
        this.os = os;
        this.path = path;
        this.formatProfiles = formatProfiles;
        this.shouldApplyResolutionLimit = shouldApplyResolutionLimit;
        this.validateVideo2XOutput = validateVideo2XOutput;
        this.estimateVideo2XOutputBytes = estimateVideo2XOutputBytes;
        this.metadataRotationFor = metadataRotationFor;
        this.normalizeDisplayRotation = normalizeDisplayRotation;
        this.deleteTempFile = tempFiles.deleteFile || tempFiles.delete || this._deleteWithFs.bind(this);
        this.createTempPath = createTempPath || ((prefix, extension) => this.path.join(
            this.os.tmpdir(),
            `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`,
        ));
        this.readFileSize = readFileSize || ((filePath) => Number(this.fs.statSync(filePath).size));
    }

    async estimate({
        inputPath,
        settings,
        sourceMeta,
        sampleStart,
        sampleStartIsFrameTime = false,
        signal,
        onProgress,
        onResizeProgress,
        sourceExtension,
    }) {
        if (settings.processingMode === 'video2x') {
            return this._estimateVideo2X({
                inputPath, settings, sourceMeta, sampleStart, sampleStartIsFrameTime,
                signal, onProgress, onResizeProgress,
            });
        }
        if (settings.processingMode === 'realesrgan-ncnn') {
            return this._estimateNcnn({
                inputPath, settings, sourceMeta, sampleStart, sampleStartIsFrameTime, signal, onProgress,
            });
        }
        if (settings.processingMode === 'rotate-metadata') {
            return this._estimateMetadataRotation({
                inputPath, settings, sourceMeta, sourceExtension,
                sampleStart, sampleStartIsFrameTime, signal,
            });
        }
        const sourcePreview = await this._createSourcePreview({
            inputPath, sourceMeta, sampleStart, sampleStartIsFrameTime, signal,
        });
        try {
            const result = await this.ffmpeg.estimateOutputSize({
                // Encode the exact short clip shown in the original pane.
                // Re-seeking the full source independently can select an
                // adjacent frame at the sample boundary, especially for VFR
                // inputs. A shared input gives both comparison panes the same
                // frame sequence and zero-based timestamps.
                inputPath: sourcePreview.samplePath,
                settings,
                durationSec: sourceMeta.durationSec,
                frameRate: sourceMeta.frameRate,
                sourceAudioCodec: sourceMeta.audioCodec ? 'aac' : null,
                sourceAudioBitrateKbps: sourceMeta.audioBitrateKbps,
                sampleStart: 0,
                sampleStartIsFrameTime: true,
                signal,
            });
            return {
                ...result,
                sourcePreviewPath: sourcePreview.samplePath,
                sampleStart: sourcePreview.sampleStart,
                sampleDurationSec: sourcePreview.sampleDurationSec,
            };
        } catch (error) {
            await this._delete(sourcePreview.samplePath);
            throw error;
        }
    }

    async process({ item, settings, sourceMeta, signal, onProgress, onResizeProgress, sourceExtension }) {
        const isMetadataRotation = settings.processingMode === 'rotate-metadata';
        const profile = isMetadataRotation ? null : this.formatProfiles[settings.format];
        if (!isMetadataRotation && !profile) throw new Error(`Unknown format: ${settings.format}`);
        if (signal?.aborted) throw this._cancelledError();

        const isVideo2X = settings.processingMode === 'video2x';
        const isNcnn = settings.processingMode === 'realesrgan-ncnn';
        const isAi = isVideo2X || isNcnn;
        const outputExtension = isMetadataRotation
            ? this._sourceExtension(sourceExtension || item.ext, item.filePath)
            : profile.container;
        const outputPath = this.createTempPath(`eagle-compress-${item.id}`, outputExtension);
        let nativePath = null;
        let outputRetained = false;

        try {
            const swapsDimensions = [90, 270].includes(Number(settings.rotation));
            const nativeMeta = isAi ? {
                width: (swapsDimensions ? sourceMeta.height : sourceMeta.width) * settings.upscaleFactor,
                height: (swapsDimensions ? sourceMeta.width : sourceMeta.height) * settings.upscaleFactor,
            } : null;
            const resizeAiOutput = isAi && this.shouldApplyResolutionLimit(settings, nativeMeta);
            const resizeVideo2XOutput = isVideo2X && resizeAiOutput;
            if (resizeVideo2XOutput) {
                nativePath = this.createTempPath(`eagle-compress-video2x-native-${item.id}`, profile.container);
            }

            const processOptions = {
                inputPath: item.filePath,
                outputPath: nativePath || outputPath,
                settings,
                durationSec: sourceMeta.durationSec,
                sourceAudioCodec: sourceMeta.audioCodec,
                sourceAudioBitrateKbps: sourceMeta.audioBitrateKbps,
                signal,
                onProgress,
            };

            if (isMetadataRotation) {
                await this.ffmpeg.rotateMetadata({
                    ...processOptions,
                    rotation: settings.rotation,
                    sourceDisplayRotation: sourceMeta.displayRotation,
                    outputExtension,
                });
            } else if (isVideo2X) {
                if (!this.video2x) throw new Error('Video2X adapter is unavailable');
                await this.video2x.upscale(processOptions);
                if (resizeVideo2XOutput) {
                    await this.ffmpeg.compress({
                        ...processOptions,
                        inputPath: nativePath,
                        outputPath,
                        settings: video2xResizeSettings(settings),
                        onProgress: onResizeProgress || onProgress,
                    });
                }
            } else if (isNcnn) {
                await this._upscaleNcnn({
                    ...processOptions,
                    frameRate: sourceMeta.frameRate,
                });
            } else {
                await this.ffmpeg.compress(processOptions);
            }

            const outputMeta = await this.ffmpeg.probe(outputPath);
            if (isMetadataRotation) {
                const expectedRotation = this.metadataRotationFor(sourceMeta.displayRotation, settings.rotation);
                const actualRotation = this.normalizeDisplayRotation(outputMeta.displayRotation);
                if (actualRotation !== expectedRotation) {
                    throw new Error('目前影片格式不支援旋轉 metadata，無法在不重新編碼下輸出');
                }
            }
            if (isAi) this._validateAiOutput({
                source: sourceMeta,
                output: outputMeta,
                settings,
                scale: resizeAiOutput ? null : settings.upscaleFactor,
            });
            if (signal?.aborted) throw this._cancelledError();

            outputRetained = true;
            return {
                item,
                path: outputPath,
                srcMeta: { ...sourceMeta, sizeBytes: item.size },
                outMeta: outputMeta,
                processingMode: settings.processingMode,
            };
        } finally {
            if (nativePath) await this._delete(nativePath);
            if (!outputRetained) await this._delete(outputPath);
        }
    }

    async _estimateVideo2X({
        inputPath,
        settings,
        sourceMeta,
        sampleStart,
        sampleStartIsFrameTime,
        signal,
        onProgress,
        onResizeProgress,
    }) {
        if (!this.video2x) throw new Error('Video2X adapter is unavailable');
        const profile = this._profileFor(settings);
        const sourceSample = await this.ffmpeg.extractVideoSample({
            inputPath,
            durationSec: sourceMeta.durationSec,
            frameRate: sourceMeta.frameRate,
            sampleStart,
            sampleStartIsFrameTime,
            signal,
        });
        let sourcePreview = null;
        const samplePath = this.createTempPath('eagle-compress-video2x-sample', profile.container);
        const nativeMeta = {
            width: sourceMeta.width * settings.upscaleFactor,
            height: sourceMeta.height * settings.upscaleFactor,
        };
        const needsResize = this.shouldApplyResolutionLimit(settings, nativeMeta);
        const nativePath = needsResize
            ? this.createTempPath('eagle-compress-video2x-native', profile.container)
            : samplePath;
        let completed = false;
        try {
            sourcePreview = await this._createSourcePreview({
                inputPath,
                sourceMeta,
                sampleStart: sourceSample.sampleStart,
                sampleStartIsFrameTime: true,
                signal,
            });
            await this.video2x.upscale({
                inputPath: sourceSample.samplePath,
                outputPath: nativePath,
                settings,
                signal,
                onProgress,
            });
            if (needsResize) {
                await this.ffmpeg.compress({
                    inputPath: nativePath,
                    outputPath: samplePath,
                    settings: video2xResizeSettings(settings),
                    durationSec: sourceSample.sampleDurationSec,
                    sourceAudioCodec: null,
                    sourceAudioBitrateKbps: null,
                    signal,
                    onProgress: onResizeProgress,
                });
            }
            const sampleBytes = this.readFileSize(samplePath);
            completed = true;
            return {
                estimatedBytes: this.estimateVideo2XOutputBytes({
                    sampleBytes,
                    sampleDurationSec: sourceSample.sampleDurationSec,
                    fullDurationSec: sourceMeta.durationSec,
                    sourceAudioCodec: sourceMeta.audioCodec,
                    sourceAudioBitrateKbps: sourceMeta.audioBitrateKbps,
                }),
                samplePath,
                sourcePreviewPath: sourcePreview.samplePath,
                sampleStart: sourceSample.sampleStart,
                sampleDurationSec: sourceSample.sampleDurationSec,
                hasAudio: false,
            };
        } finally {
            await this._delete(sourceSample.samplePath);
            if (nativePath !== samplePath) await this._delete(nativePath);
            if (!completed) {
                await this._delete(samplePath);
                await this._delete(sourcePreview?.samplePath);
            }
        }
    }

    async _estimateMetadataRotation({
        inputPath,
        settings,
        sourceMeta,
        sourceExtension,
        sampleStart,
        sampleStartIsFrameTime,
        signal,
    }) {
        const extension = this._sourceExtension(sourceExtension, inputPath);
        const sourceSample = await this.ffmpeg.createMetadataRotationPreview({
            inputPath,
            durationSec: sourceMeta.durationSec,
            frameRate: sourceMeta.frameRate,
            sampleStart,
            sampleStartIsFrameTime,
            sourceDisplayRotation: sourceMeta.displayRotation,
            rotation: settings.rotation,
            outputExtension: extension,
            signal,
        });
        let sourcePreview = null;
        let completed = false;
        try {
            sourcePreview = await this.ffmpeg.createMetadataRotationPreview({
                inputPath,
                durationSec: sourceMeta.durationSec,
                frameRate: sourceMeta.frameRate,
                sampleStart: sourceSample.sampleStart,
                sampleStartIsFrameTime: true,
                sourceDisplayRotation: sourceMeta.displayRotation,
                rotation: 0,
                outputExtension: extension,
                signal,
            });
            completed = true;
            return {
                estimatedBytes: sourceMeta.sizeBytes,
                samplePath: sourceSample.samplePath,
                sourcePreviewPath: sourcePreview.samplePath,
                sampleStart: sourceSample.sampleStart,
                sampleDurationSec: sourceSample.sampleDurationSec,
                hasAudio: !!sourceMeta.audioCodec,
                metadataOnly: true,
            };
        } finally {
            if (!completed) {
                await this._delete(sourceSample.samplePath);
                await this._delete(sourcePreview?.samplePath);
            }
        }
    }

    async _upscaleNcnn({
        inputPath,
        outputPath,
        settings,
        durationSec,
        frameRate,
        sourceAudioCodec,
        sourceAudioBitrateKbps,
        signal,
        onProgress,
    }) {
        if (!this.ncnn) throw new Error('NCNN adapter is unavailable');
        const workDirectory = await this.fs.promises.mkdtemp(this.path.join(this.os.tmpdir(), 'eagle-compress-ncnn-'));
        const inputDirectory = this.path.join(workDirectory, 'input');
        const outputDirectory = this.path.join(workDirectory, 'output');
        await Promise.all([
            this.fs.promises.mkdir(inputDirectory),
            this.fs.promises.mkdir(outputDirectory),
        ]);
        const inputPattern = this.path.join(inputDirectory, 'frame%08d.png');
        const outputPattern = this.path.join(outputDirectory, 'frame%08d.png');
        try {
            await this.ffmpeg.extractFrames({
                inputPath,
                outputPattern: inputPattern,
                durationSec,
                signal,
                onProgress: (progress) => onProgress?.({ ...progress, percent: progress.percent * 0.1, phase: 'extract' }),
            });
            await this.ncnn.upscaleFrames({
                inputDirectory,
                outputDirectory,
                settings,
                signal,
                onProgress: (progress) => onProgress?.({ ...progress, percent: 10 + progress.percent * 0.8, phase: 'upscale' }),
            });
            await this.ffmpeg.encodeUpscaledFrames({
                framesPattern: outputPattern,
                sourceInputPath: inputPath,
                outputPath,
                settings: video2xResizeSettings(settings),
                frameRate,
                durationSec,
                sourceAudioCodec,
                sourceAudioBitrateKbps,
                signal,
                onProgress: (progress) => onProgress?.({ ...progress, percent: 90 + progress.percent * 0.1, phase: 'encode' }),
            });
        } finally {
            await this.fs.promises.rm(workDirectory, { recursive: true, force: true }).catch(() => {});
        }
    }

    async _estimateNcnn({
        inputPath, settings, sourceMeta, sampleStart, sampleStartIsFrameTime, signal, onProgress,
    }) {
        if (!this.ncnn) throw new Error('NCNN adapter is unavailable');
        const profile = this._profileFor(settings);
        const sourceSample = await this.ffmpeg.extractVideoSample({
            inputPath,
            durationSec: sourceMeta.durationSec,
            frameRate: sourceMeta.frameRate,
            sampleStart,
            sampleStartIsFrameTime,
            signal,
        });
        let sourcePreview = null;
        const samplePath = this.createTempPath('eagle-compress-ncnn-sample', profile.container);
        let completed = false;
        try {
            sourcePreview = await this._createSourcePreview({
                inputPath,
                sourceMeta,
                sampleStart: sourceSample.sampleStart,
                sampleStartIsFrameTime: true,
                signal,
            });
            await this._upscaleNcnn({
                inputPath: sourceSample.samplePath,
                outputPath: samplePath,
                settings,
                durationSec: sourceSample.sampleDurationSec,
                frameRate: sourceMeta.frameRate,
                sourceAudioCodec: null,
                sourceAudioBitrateKbps: null,
                signal,
                onProgress,
            });
            const sampleBytes = this.readFileSize(samplePath);
            completed = true;
            return {
                estimatedBytes: this.estimateVideo2XOutputBytes({
                    sampleBytes,
                    sampleDurationSec: sourceSample.sampleDurationSec,
                    fullDurationSec: sourceMeta.durationSec,
                    sourceAudioCodec: sourceMeta.audioCodec,
                    sourceAudioBitrateKbps: sourceMeta.audioBitrateKbps,
                }),
                samplePath,
                sourcePreviewPath: sourcePreview.samplePath,
                sampleStart: sourceSample.sampleStart,
                sampleDurationSec: sourceSample.sampleDurationSec,
                hasAudio: false,
            };
        } finally {
            await this._delete(sourceSample.samplePath);
            if (!completed) {
                await this._delete(samplePath);
                await this._delete(sourcePreview?.samplePath);
            }
        }
    }

    _createSourcePreview({ inputPath, sourceMeta, sampleStart, sampleStartIsFrameTime, signal }) {
        return this.ffmpeg.createSourcePreview({
            inputPath,
            durationSec: sourceMeta.durationSec,
            frameRate: sourceMeta.frameRate,
            sourceAudioCodec: sourceMeta.audioCodec,
            sourceAudioBitrateKbps: sourceMeta.audioBitrateKbps,
            sampleStart,
            sampleStartIsFrameTime,
            signal,
        });
    }

    _validateAiOutput({ source, output, settings, scale }) {
        const errors = this.validateVideo2XOutput({ source, output, scale, rotation: settings.rotation });
        if (this.shouldApplyResolutionLimit(settings, output)) errors.push('輸出尺寸仍超過所選上限');
        if (errors.length) throw new Error(`AI 放大輸出驗證失敗：${errors.join('；')}`);
    }

    _profileFor(settings) {
        const profile = this.formatProfiles[settings.format];
        if (!profile) throw new Error(`Unknown format: ${settings.format}`);
        return profile;
    }

    _sourceExtension(extension, inputPath) {
        const candidate = String(extension || this.path.extname(inputPath || '')).replace(/^\./, '').trim();
        return candidate ? candidate.toLowerCase() : 'mp4';
    }

    async _delete(filePath) {
        if (!filePath) return;
        await Promise.resolve(this.deleteTempFile(filePath)).catch(() => {});
    }

    async _deleteWithFs(filePath) {
        try {
            await this.fs.promises.unlink(filePath);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }

    _cancelledError() {
        const error = new Error('Compression cancelled');
        error.cancelled = true;
        return error;
    }
}

function video2xResizeSettings(settings) {
    return {
        ...settings,
        sizeMode: 'crf',
        audioMode: 'keep',
        customArgs: '',
    };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { VideoProcessing, video2xResizeSettings };
if (typeof globalThis !== 'undefined') {
    globalThis.VideoProcessing = VideoProcessing;
    globalThis.video2xResizeSettings = video2xResizeSettings;
}
})();
