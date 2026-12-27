(() => {
// Wraps the Eagle-managed FFmpeg dependency plugin (eagle.extraModule.ffmpeg)
// and drives ffmpeg/ffprobe via child_process. No network calls -- everything
// runs against local binaries whose paths Eagle resolves for us.

// temp-file-utils.js self-registers as globalThis.TempFileUtils on require/load,
// and always loads first (script order in index.html; require order in tests).
function deleteFfmpegTempFile(filePath) {
    const deleter = globalThis.TempFileUtils?.deleteFileWithRetry;
    return deleter ? deleter(filePath) : Promise.resolve({ deleted: false, skipped: true });
}

// Single source of truth for everything that varies by output format --
// container/extension, video codec, which speed-vs-quality flag that codec
// takes (x264/x265 use -preset, libvpx-vp9 uses -cpu-used), and audio codec.
// presetMode also drives the "-b:v 0" CRF quirk below since both are the
// same underlying cause (this is the VP9 encoder, not x264/x265).
// nvencCodec is the NVIDIA hardware-encoder equivalent, null where NVENC has
// no equivalent (it does not encode VP9).
const FORMAT_PROFILES = {
    'mp4-h264': { container: 'mp4', videoCodec: 'libx264', presetMode: 'x264', audioCodec: 'aac', nvencCodec: 'h264_nvenc' },
    'mp4-h265': { container: 'mp4', videoCodec: 'libx265', presetMode: 'x264', audioCodec: 'aac', nvencCodec: 'hevc_nvenc' },
    'webm-vp9': { container: 'webm', videoCodec: 'libvpx-vp9', presetMode: 'vp9', audioCodec: 'libopus', nvencCodec: null },
};

// Resolution cap presets -> maximum short edge, so portrait and landscape
// sources of the same size are capped alike.
const RESOLUTION_SHORT_EDGE = {
    original: null,
    '2160p': 2160,
    '1440p': 1440,
    '1080p': 1080,
    '720p': 720,
    '480p': 480,
};
const SAMPLE_DURATION_SEC = 3;

function resolveSampleStart({
    sampleStart,
    durationSec,
    sampleDurationSec,
    frameRate,
    sampleStartIsFrameTime = false,
}) {
    const maximumStart = Math.max(0, durationSec - sampleDurationSec);
    const requestedStart = sampleStart != null && Number.isFinite(Number(sampleStart))
        ? Number(sampleStart)
        : durationSec * 0.3;
    const clampedStart = Math.max(0, Math.min(requestedStart, maximumStart));
    // requestVideoFrameCallback.mediaTime is already the exact presentation
    // timestamp of Chromium's painted frame. Re-snapping it with ffprobe's
    // average frame rate can move VFR video back into the previous frame.
    if (sampleStartIsFrameTime) return clampedStart;
    const rate = Number(frameRate);
    if (!(rate > 0) || !Number.isFinite(rate)) return clampedStart;

    // Chrome displays the frame whose presentation interval contains the
    // paused currentTime. FFmpeg's output-side -ss instead begins with the
    // first frame at or after that time. Snap backward to the source frame
    // boundary so both sides select the same frame at sample time zero.
    const frameIndex = Math.floor(clampedStart * rate + 1e-7);
    return Math.max(0, Math.min(frameIndex / rate, maximumStart));
}

function customLongEdgeScaleFilter(longEdge) {
    // Cap whichever input dimension is longer and derive the other from the
    // original aspect ratio. Both dimensions are rounded down to even values
    // for the common 4:2:0 output formats; min(1, ...) prevents upscaling in
    // normal compression mode.
    const ratio = `min(1\\,${longEdge}/max(iw\\,ih))`;
    return `scale=trunc(iw*${ratio}/2)*2:trunc(ih*${ratio}/2)*2`;
}

function shortEdgeScaleFilter(shortEdge) {
    // -2 derives the long edge from the aspect ratio with an even value.
    // min() prevents upscaling; commas inside expressions must be escaped.
    const cap = (side) => `trunc(min(${shortEdge}\\,${side})/2)*2`;
    return `scale=if(gt(iw\\,ih)\\,-2\\,${cap('iw')}):if(gt(iw\\,ih)\\,${cap('ih')}\\,-2)`;
}

function rotationVideoFilter(rotation) {
    switch (Number(rotation)) {
    case 90: return 'transpose=clock';
    case 180: return 'hflip,vflip';
    case 270: return 'transpose=cclock';
    default: return null;
    }
}

function normalizeDisplayRotation(rotation) {
    const value = Number(rotation);
    if (!Number.isFinite(value)) return 0;
    return ((Math.round(value) % 360) + 360) % 360;
}

// FFmpeg display_rotation uses counter-clockwise degrees, while the UI's
// rotation setting is clockwise degrees added to the source's displayed view.
function metadataRotationFor(sourceDisplayRotation, clockwiseRotation) {
    return normalizeDisplayRotation(Number(sourceDisplayRotation) - Number(clockwiseRotation));
}

function isMp4LikeExtension(extension) {
    return new Set(['mp4', 'm4v', 'mov', '3gp', '3g2']).has(
        String(extension || '').replace(/^\./, '').toLowerCase(),
    );
}

function buildMetadataRotationArgs({
    inputPath,
    outputPath,
    rotation = 0,
    sourceDisplayRotation = 0,
    outputExtension,
    sampleStart,
    sampleDurationSec,
}) {
    const outputRotation = metadataRotationFor(sourceDisplayRotation, rotation);
    const args = [
        '-y',
        '-noautorotate',
        '-display_rotation:v:0', String(outputRotation),
        ...(Number(sampleStart) > 0 ? ['-ss', String(sampleStart)] : []),
        '-i', inputPath,
    ];
    if (Number(sampleDurationSec) > 0) args.push('-t', String(sampleDurationSec));
    // `V` excludes attached pictures, which WebM cannot mux as video streams.
    args.push(
        '-map', '0:V:0',
        '-map', '0:a?',
        '-map', '0:s?',
        '-c', 'copy',
        '-progress', 'pipe:1', '-nostats',
    );
    if (isMp4LikeExtension(outputExtension)) args.push('-movflags', '+faststart');
    args.push(outputPath);
    return args;
}

function buildVideoFilter(settings) {
    const filters = [];
    const rotationFilter = rotationVideoFilter(settings.rotation);
    if (rotationFilter) filters.push(rotationFilter);

    const shortEdge = RESOLUTION_SHORT_EDGE[settings.resolution];
    if (settings.resolution === 'custom' && settings.customLongEdge) {
        filters.push(customLongEdgeScaleFilter(settings.customLongEdge));
    } else if (shortEdge) {
        filters.push(shortEdgeScaleFilter(shortEdge));
    }
    return filters.join(',');
}

function shouldApplyResolutionLimit(settings, media) {
    const width = Number(media?.width);
    const height = Number(media?.height);
    if (!(width > 0) || !(height > 0) || settings.resolution === 'original') return false;
    if (settings.resolution === 'custom') {
        return settings.customLongEdge > 0 && Math.max(width, height) > settings.customLongEdge;
    }
    const shortEdge = RESOLUTION_SHORT_EDGE[settings.resolution];
    return shortEdge > 0 && Math.min(width, height) > shortEdge;
}

function parseFfprobeStream(streams, type) {
    return streams.find((s) => s.codec_type === type) || null;
}

function parseDisplayRotation(stream) {
    const displayMatrix = (stream?.side_data_list || []).find((sideData) =>
        sideData?.side_data_type === 'Display Matrix' || sideData?.rotation != null);
    const value = displayMatrix?.rotation ?? stream?.tags?.rotate;
    return Number.isFinite(Number(value)) ? normalizeDisplayRotation(value) : 0;
}

function parseDurationTag(value) {
    if (typeof value !== 'string') return 0;
    const match = value.match(/^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function parseTimeBase(value) {
    if (typeof value !== 'string') return 0;
    const [numerator, denominator] = value.split('/').map(Number);
    return numerator > 0 && denominator > 0 ? numerator / denominator : 0;
}

function parseFrameRate(value) {
    if (typeof value !== 'string') return 0;
    if (value.includes('/')) return parseTimeBase(value);
    const rate = Number(value);
    return rate > 0 ? rate : 0;
}

function h264CodecString(profile, level) {
    const profilePrefix = {
        Baseline: '4200',
        'Constrained Baseline': '42e0',
        Main: '4d00',
        High: '6400',
    }[profile];
    const numericLevel = Number(level);
    if (!profilePrefix || !Number.isInteger(numericLevel) || numericLevel <= 0 || numericLevel > 255) return null;
    return `avc1.${profilePrefix}${numericLevel.toString(16).padStart(2, '0')}`;
}

function durationFromPacketCountData(data) {
    const stream = data?.streams?.[0];
    if (!stream) return 0;
    const packetCount = Number(stream.nb_read_packets);
    const frameRate = parseFrameRate(stream.avg_frame_rate) || parseFrameRate(stream.r_frame_rate);
    return packetCount > 0 && frameRate > 0 ? packetCount / frameRate : 0;
}

function parseMediaDuration(data) {
    const format = data?.format || {};
    const formatDuration = Number(format.duration);
    if (formatDuration > 0) return formatDuration;

    let duration = parseDurationTag(format.tags?.DURATION || format.tags?.duration);
    for (const stream of data?.streams || []) {
        const streamDuration = Number(stream.duration);
        if (streamDuration > duration) duration = streamDuration;

        const durationFromTicks = Number(stream.duration_ts) * parseTimeBase(stream.time_base);
        if (durationFromTicks > duration) duration = durationFromTicks;

        const taggedDuration = parseDurationTag(stream.tags?.DURATION || stream.tags?.duration);
        if (taggedDuration > duration) duration = taggedDuration;
    }
    if (!(duration > 0)) {
        const sizeBytes = Number(format.size);
        const bitRate = Number(format.bit_rate);
        if (sizeBytes > 0 && bitRate > 0) duration = sizeBytes * 8 / bitRate;
    }
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

// Audio codecs each container can hold natively without re-encoding.
// Intentionally narrow (not an exhaustive muxer-compatibility matrix) -- it
// covers the common real-world cases (AAC-in-MP4 kept as MP4, Opus-in-WebM
// kept as WebM); anything else falls back to re-encoding in buildArgs().
const NATIVE_AUDIO_CODECS_BY_CONTAINER = {
    mp4: new Set(['aac']),
    webm: new Set(['opus', 'vorbis']),
};

function canCopyAudio(sourceAudioCodec, container) {
    return !!sourceAudioCodec && !!NATIVE_AUDIO_CODECS_BY_CONTAINER[container]?.has(sourceAudioCodec);
}

// Splits a raw ffmpeg -progress (pipe:1, key=value per line, blocks
// separated by a "progress=continue|end" line) stream into parsed blocks.
class ProgressParser {
    constructor(onBlock) {
        this.buffer = '';
        this.current = {};
        this.onBlock = onBlock;
    }

    push(chunk) {
        this.buffer += chunk;
        let newlineIndex;
        while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
            const line = this.buffer.slice(0, newlineIndex).trim();
            this.buffer = this.buffer.slice(newlineIndex + 1);
            if (!line) continue;
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const key = line.slice(0, eq).trim();
            const value = line.slice(eq + 1).trim();
            this.current[key] = value;
            if (key === 'progress') {
                this.onBlock(this.current);
                this.current = {};
            }
        }
    }
}

class FFmpegClient {
    constructor() {
        this._paths = null;
    }

    async isInstalled() {
        return eagle.extraModule.ffmpeg.isInstalled();
    }

    // Opens Eagle's own install UI for the FFmpeg dependency plugin. Resolves
    // once that flow is dismissed -- caller should re-check isInstalled().
    async install() {
        return eagle.extraModule.ffmpeg.install();
    }

    async getPaths() {
        if (!this._paths) {
            this._paths = await eagle.extraModule.ffmpeg.getPaths();
        }
        return this._paths;
    }

    // Whether NVENC (NVIDIA hardware encoding) actually works, not just
    // whether ffmpeg was compiled with it -- `-encoders` lists h264_nvenc
    // regardless of whether a compatible GPU/driver is present, so the only
    // reliable check is a real (tiny, throwaway) encode attempt. Cached for
    // the life of this client since the answer can't change mid-session.
    async detectNvenc() {
        if (this._nvencAvailable === undefined) {
            try {
                const { ffmpeg } = await this.getPaths();
                // 256x256 -- NVENC rejects frames below its minimum encode
                // dimension (observed failure at 64x64: "Frame Dimension
                // less than the minimum supported value"), so the test frame
                // has to be a real-ish size, not the smallest possible one.
                await this._run(ffmpeg, [
                    '-hide_banner', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.1',
                    '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-',
                ]);
                this._nvencAvailable = true;
            } catch (err) {
                this._nvencAvailable = false;
                // Surfaced via getNvencError() so the UI can log *why* --
                // "not detected" alone isn't debuggable (missing NVENC build,
                // no/old driver, no supported GPU are all different fixes).
                this._nvencError = (err.stderr || err.message || String(err)).toString().trim().slice(-500);
            }
        }
        return this._nvencAvailable;
    }

    getNvencError() {
        return this._nvencError || null;
    }

    // Probes a media file with ffprobe, returning normalized stats used both
    // for the preview metadata line and for progress-percentage math.
    async probe(filePath) {
        const { ffprobe } = await this.getPaths();
        const args = [
            '-v', 'error',
            '-print_format', 'json',
            '-show_format',
            '-show_streams',
            filePath,
        ];

        const { stdout } = await this._run(ffprobe, args);
        let data;
        try {
            data = JSON.parse(stdout);
        } catch (err) {
            throw new Error(`ffprobe returned invalid JSON: ${err.message}`);
        }

        const videoStream = parseFfprobeStream(data.streams || [], 'video');
        const audioStream = parseFfprobeStream(data.streams || [], 'audio');
        const format = data.format || {};
        const audioBitRate = parseInt(audioStream?.bit_rate || audioStream?.tags?.BPS || '0', 10) || 0;

        let durationSec = parseMediaDuration(data);
        if (!(durationSec > 0)) {
            try {
                const packetCountResult = await this._run(ffprobe, [
                    '-v', 'error',
                    '-select_streams', 'v:0',
                    '-count_packets',
                    '-show_entries', 'stream=nb_read_packets,avg_frame_rate,r_frame_rate',
                    '-print_format', 'json',
                    filePath,
                ], { timeout: 10000 });
                durationSec = durationFromPacketCountData(JSON.parse(packetCountResult.stdout));
            } catch (_) {
                // Leave duration at zero; callers that require it will report
                // that this file has no usable timeline metadata.
            }
        }

        // audioCodec decides copy vs. re-encode; audioBitrateKbps keeps target-
        // size calculations accurate when the original stream is copied.
        return {
            durationSec,
            width: videoStream ? parseInt(videoStream.width, 10) : null,
            height: videoStream ? parseInt(videoStream.height, 10) : null,
            frameRate: parseFrameRate(videoStream?.avg_frame_rate) || parseFrameRate(videoStream?.r_frame_rate) || null,
            videoCodec: videoStream?.codec_name || null,
            videoProfile: videoStream?.profile || null,
            videoLevel: Number(videoStream?.level) || null,
            displayRotation: parseDisplayRotation(videoStream),
            audioCodec: audioStream?.codec_name || null,
            audioBitrateKbps: audioBitRate > 0 ? Math.round(audioBitRate / 1000) : null,
            sizeBytes: parseInt(format.size || '0', 10) || null,
        };
    }

    // Pure function: turns a settings snapshot into ffmpeg CLI args. No I/O,
    // so it can be exercised directly (see verification step in the plan).
    // durationSec is only needed for target-file-size bitrate math.
    // passLogPrefix is required when pass is set (two-pass target-size mode)
    // so the pass-1 log lands in a known, cleanable location instead of
    // ffmpeg's default of the process's cwd.
    buildArgs(settings, { inputPath, outputPath, pass, durationSec, passLogPrefix, sourceAudioCodec, sourceAudioBitrateKbps }) {
        const profile = FORMAT_PROFILES[settings.format];
        if (!profile) throw new Error(`Unknown format: ${settings.format}`);
        // NVENC only covers H.264/H.265 (profile.nvencCodec is null for VP9);
        // silently falls back to the software codec rather than erroring, so
        // a stale "nvenc" setting left over from switching format is harmless.
        const useNvenc = settings.hwAccel === 'nvenc' && profile.nvencCodec;
        const videoCodec = useNvenc ? profile.nvencCodec : profile.videoCodec;
        const { container, presetMode, audioCodec } = profile;

        // -progress writes machine-readable key=value blocks to stdout;
        // -nostats suppresses ffmpeg's normal human-readable progress line so
        // it doesn't get interleaved with (or mistaken for) the former.
        const args = ['-y', '-i', inputPath, '-progress', 'pipe:1', '-nostats'];

        // ---- video ----
        args.push('-c:v', videoCodec);

        // -preset is an x264/x265-only option; libvpx-vp9 has no equivalent
        // flag and would error out on it ("Unrecognized option"). VP9's
        // nearest knob is -cpu-used (0=slowest/best .. 5=fastest/worst), NVENC's
        // is p1(fastest)-p7(slowest) -- the shared preset dropdown is
        // translated per-encoder-family instead of exposing three dropdowns.
        if (useNvenc) {
            args.push('-preset', presetToNvenc(settings.preset));
        } else if (presetMode === 'vp9') {
            args.push('-cpu-used', String(presetToVp9CpuUsed(settings.preset)));
            args.push('-deadline', 'good');
        } else {
            args.push('-preset', settings.preset || 'medium');
        }

        // Without an explicit keyframe interval, encoders fall back to their
        // own default GOP (x264's is 250 frames -- at typical frame rates
        // that's 8-10s, and can exceed the *entire* length of a short sample
        // clip, leaving just one keyframe at the very start). Seeking or
        // scrubbing anywhere else in that GOP then means decoding forward
        // from that single distant keyframe, which is exactly what showed up
        // as the sample preview looking frozen for the first ~1s while
        // paused-scrubbing, and a visible catch-up stutter right after
        // pressing play. ~24 frames keeps a keyframe within roughly 0.5-1s at
        // any common frame rate, so both playback start and scrubbing always
        // have a nearby, cheap decode starting point.
        args.push('-g', '24');

        if (settings.sizeMode === 'target-size') {
            const targetBitrateKbps = computeTargetVideoBitrateKbps(settings, durationSec, {
                container, sourceAudioCodec, sourceAudioBitrateKbps,
            });
            args.push('-b:v', `${targetBitrateKbps}k`);
            if (pass) {
                args.push('-pass', String(pass));
                if (passLogPrefix) args.push('-passlogfile', passLogPrefix);
            }
        } else if (useNvenc) {
            // NVENC's constant-quality mode: -rc vbr with -cq set (and no
            // -b:v cap) targets a quality level the way -crf does for x264/x265.
            args.push('-rc', 'vbr', '-cq', String(settings.crf));
        } else {
            args.push('-crf', String(settings.crf));
            // VP9 only honors -crf as a true constant-quality target when
            // -b:v is explicitly zeroed; otherwise it's just a bitrate cap hint.
            if (presetMode === 'vp9') args.push('-b:v', '0');
        }

        const videoFilter = buildVideoFilter(settings);
        if (videoFilter) args.push('-vf', videoFilter);

        // ---- audio ----
        if (settings.audioMode === 'remove') {
            args.push('-an');
        } else if (settings.audioMode === 'bitrate') {
            args.push('-c:a', audioCodec, '-b:a', `${settings.audioBitrateKbps}k`);
        } else if (canCopyAudio(sourceAudioCodec, container)) {
            // "Keep original" should mean exactly that -- copy the stream
            // untouched (same bitrate, same quality, and much faster) rather
            // than silently re-encoding it. Only safe when the source codec
            // is one the target container can hold as-is.
            args.push('-c:a', 'copy');
        } else {
            args.push('-c:a', audioCodec, '-b:a', '160k'); // re-encode is unavoidable (incompatible codec/container); 160k is a reasonable default, not a match to the source
        }

        // ---- custom extra args (advanced mode; whitespace-split only) ----
        if (settings.customArgs && settings.customArgs.trim()) {
            args.push(...settings.customArgs.trim().split(/\s+/));
        }

        // The input autorotation has already been applied to decoded pixels;
        // clear the output display matrix so a player does not rotate the
        // already-normalized output a second time.
        if (pass !== 1) args.push('-metadata:s:v:0', 'rotate=0');

        // Moves the moov atom (the index of every sample) to the front of
        // the file instead of ffmpeg's default of writing it at the end.
        // Without this, a player has to jump to the end of a freshly-written
        // local mp4 just to read its index before it can start playing --
        // shows up as a visible startup delay, most noticeable for the
        // size-estimate sample preview since that file is brand new every
        // time. No-op cost for the real compression output, and irrelevant
        // (skipped) for pass 1, which discards its output to /dev/null.
        if (container === 'mp4' && pass !== 1) {
            args.push('-movflags', '+faststart');
        }

        if (pass === 1) {
            args.push('-an', '-f', 'null', require('os').platform() === 'win32' ? 'NUL' : '/dev/null');
        } else {
            args.push(outputPath);
        }

        return args;
    }

    // Runs one compression job end-to-end. onProgress receives { percent,
    // speed } updates. Pass an AbortSignal to allow cancelling mid-flight.
    async compress({ inputPath, outputPath, settings, durationSec, sourceAudioCodec, sourceAudioBitrateKbps, onProgress, signal }) {
        const { ffmpeg } = await this.getPaths();
        const profile = FORMAT_PROFILES[settings.format];
        const useNvenc = settings.hwAccel === 'nvenc' && profile?.nvencCodec;
        // ponytail: NVENC's single-pass bitrate control is accurate enough
        // for casual size targeting; skip x264/x265's two-pass log-file
        // dance (add back if users report the size target is consistently
        // off with hardware encoding).
        const twoPass = settings.sizeMode === 'target-size' && !useNvenc;

        if (twoPass) {
            const path = require('path');
            const os = require('os');
            const passLogPrefix = path.join(os.tmpdir(), `eagle-compress-pass-${Date.now()}-${Math.random().toString(36).slice(2)}`);
            try {
                await this._spawnFfmpeg(ffmpeg, this.buildArgs(settings, { inputPath, outputPath, pass: 1, durationSec, passLogPrefix, sourceAudioCodec, sourceAudioBitrateKbps }), {
                    durationSec, onProgress: (p) => onProgress?.({ ...p, percent: p.percent / 2 }), signal,
                });
                await this._spawnFfmpeg(ffmpeg, this.buildArgs(settings, { inputPath, outputPath, pass: 2, durationSec, passLogPrefix, sourceAudioCodec, sourceAudioBitrateKbps }), {
                    durationSec, onProgress: (p) => onProgress?.({ ...p, percent: 50 + p.percent / 2 }), signal,
                });
            } finally {
                await this._cleanupPassLogs(passLogPrefix);
            }
        } else {
            await this._spawnFfmpeg(ffmpeg, this.buildArgs(settings, { inputPath, outputPath, durationSec, sourceAudioCodec, sourceAudioBitrateKbps }), {
                durationSec, onProgress, signal,
            });
        }
    }

    // Remuxes the original streams and changes only the display orientation.
    // No video or audio decoder/encoder is involved, so the compressed
    // bitstreams remain untouched.
    async rotateMetadata({
        inputPath,
        outputPath,
        rotation,
        sourceDisplayRotation,
        outputExtension,
        durationSec,
        onProgress,
        signal,
    }) {
        const { ffmpeg } = await this.getPaths();
        await this._spawnFfmpeg(ffmpeg, buildMetadataRotationArgs({
            inputPath,
            outputPath,
            rotation,
            sourceDisplayRotation,
            outputExtension,
        }), { durationSec, onProgress, signal });
    }

    // Produces a short, visually lossless and broadly decodable source clip
    // for external processors such as Video2X. Audio is intentionally omitted:
    // sample comparison keeps playing the original video's audio, avoiding an
    // unnecessary encode and any sample-boundary timestamp mismatch.
    async extractVideoSample({
        inputPath,
        durationSec,
        sampleStart,
        frameRate,
        sampleStartIsFrameTime = false,
        signal,
    }) {
        if (!durationSec || durationSec <= 0) throw new Error('無法取得影片時長，無法建立測試片段');
        const { ffmpeg } = await this.getPaths();
        const path = require('path');
        const os = require('os');
        const sampleDurationSec = Math.min(SAMPLE_DURATION_SEC, durationSec);
        const resolvedStart = resolveSampleStart({
            sampleStart, durationSec, sampleDurationSec, frameRate, sampleStartIsFrameTime,
        });
        const accurateSeekSec = Math.min(2, resolvedStart);
        const fastSeekSec = resolvedStart - accurateSeekSec;
        const samplePath = path.join(os.tmpdir(), `eagle-compress-video2x-source-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`);
        const args = [
            '-y',
            ...(fastSeekSec > 0 ? ['-ss', String(fastSeekSec)] : []),
            '-i', inputPath,
            ...(accurateSeekSec > 0 ? ['-ss', String(accurateSeekSec)] : []),
            '-t', String(sampleDurationSec),
            '-map', '0:v:0', '-an',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-g', '24',
            '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
            '-progress', 'pipe:1', '-nostats',
            samplePath,
        ];
        try {
            await this._spawnFfmpeg(ffmpeg, args, { durationSec: sampleDurationSec, signal });
            return { samplePath, sampleStart: resolvedStart, sampleDurationSec };
        } catch (err) {
            await deleteFfmpegTempFile(samplePath);
            throw err;
        }
    }

    // Builds the source-side clip used by the comparison UI. Unlike the
    // video-only sample handed to AI processors, this keeps source audio so
    // AI previews still have a usable audio track. A short GOP makes random
    // paused seeks cheap on both sides of the comparison.
    async createSourcePreview({
        inputPath,
        durationSec,
        sampleStart,
        frameRate,
        sourceAudioCodec,
        sourceAudioBitrateKbps,
        sampleStartIsFrameTime = false,
        signal,
    }) {
        if (!durationSec || durationSec <= 0) throw new Error('無法取得影片時長，無法建立原片預覽');
        const { ffmpeg } = await this.getPaths();
        const path = require('path');
        const os = require('os');
        const sampleDurationSec = Math.min(SAMPLE_DURATION_SEC, durationSec);
        const resolvedStart = resolveSampleStart({
            sampleStart, durationSec, sampleDurationSec, frameRate, sampleStartIsFrameTime,
        });
        const accurateSeekSec = Math.min(2, resolvedStart);
        const fastSeekSec = resolvedStart - accurateSeekSec;
        const samplePath = path.join(os.tmpdir(), `eagle-compress-source-preview-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`);
        const previewAudioBitrateKbps = Number(sourceAudioBitrateKbps) > 0
            ? Math.max(32, Math.round(Number(sourceAudioBitrateKbps)))
            : 160;
        const audioArgs = sourceAudioCodec
            ? ['-map', '0:a:0?', '-c:a', 'aac', '-b:a', `${previewAudioBitrateKbps}k`]
            : ['-an'];
        const args = [
            '-y',
            ...(fastSeekSec > 0 ? ['-ss', String(fastSeekSec)] : []),
            '-i', inputPath,
            ...(accurateSeekSec > 0 ? ['-ss', String(accurateSeekSec)] : []),
            '-t', String(sampleDurationSec),
            '-map', '0:v:0',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-g', '24',
            '-pix_fmt', 'yuv420p',
            ...audioArgs,
            '-movflags', '+faststart',
            '-progress', 'pipe:1', '-nostats',
            samplePath,
        ];
        try {
            await this._spawnFfmpeg(ffmpeg, args, { durationSec: sampleDurationSec, signal });
            return { samplePath, sampleStart: resolvedStart, sampleDurationSec };
        } catch (err) {
            await deleteFfmpegTempFile(samplePath);
            throw err;
        }
    }

    // Creates a short stream-copy sample for the metadata-only rotation mode.
    // Input-side seeking is intentional: decoded frame-accurate trimming would
    // require re-encoding, which this mode explicitly avoids.
    async createMetadataRotationPreview({
        inputPath,
        durationSec,
        sampleStart,
        frameRate,
        sourceDisplayRotation,
        rotation,
        outputExtension,
        sampleStartIsFrameTime = false,
        signal,
    }) {
        if (!durationSec || durationSec <= 0) throw new Error('無法取得影片時長，無法建立旋轉測試片段');
        const { ffmpeg } = await this.getPaths();
        const path = require('path');
        const os = require('os');
        const sampleDurationSec = Math.min(SAMPLE_DURATION_SEC, durationSec);
        const resolvedStart = resolveSampleStart({
            sampleStart, durationSec, sampleDurationSec, frameRate, sampleStartIsFrameTime,
        });
        const extension = String(outputExtension || 'mp4').replace(/^\./, '').toLowerCase();
        const samplePath = path.join(os.tmpdir(), `eagle-compress-metadata-rotation-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`);
        const args = buildMetadataRotationArgs({
            inputPath,
            outputPath: samplePath,
            rotation,
            sourceDisplayRotation,
            outputExtension: extension,
            sampleStart: resolvedStart,
            sampleDurationSec,
        });
        try {
            await this._spawnFfmpeg(ffmpeg, args, { durationSec: sampleDurationSec, signal });
            return { samplePath, sampleStart: resolvedStart, sampleDurationSec };
        } catch (err) {
            await deleteFfmpegTempFile(samplePath);
            throw err;
        }
    }

    async extractFrames({ inputPath, outputPattern, durationSec, signal, onProgress }) {
        const { ffmpeg } = await this.getPaths();
        const args = [
            '-y', '-i', inputPath,
            '-map', '0:v:0', '-an',
            '-vsync', '0', '-start_number', '0',
            '-progress', 'pipe:1', '-nostats',
            outputPattern,
        ];
        await this._spawnFfmpeg(ffmpeg, args, { durationSec, signal, onProgress });
    }

    async encodeUpscaledFrames({
        framesPattern,
        sourceInputPath,
        outputPath,
        settings,
        frameRate,
        durationSec,
        sourceAudioCodec,
        sourceAudioBitrateKbps,
        signal,
        onProgress,
    }) {
        if (!(frameRate > 0)) throw new Error('無法取得影片 FPS，不能重新組合 AI 放大影格');
        const { ffmpeg } = await this.getPaths();
        const baseArgs = this.buildArgs(settings, {
            inputPath: framesPattern,
            outputPath,
            durationSec,
            sourceAudioCodec,
            sourceAudioBitrateKbps,
        });
        // Reuse the normal output codec/quality/audio builder, replacing its
        // single video input with an image sequence plus the original media
        // as a second (audio) input.
        // ponytail: relies on buildArgs()'s fixed 6-element prefix
        // ('-y','-i',inputPath,'-progress','pipe:1','-nostats') and 1-element
        // suffix (outputPath) never changing shape -- update these bounds if
        // that prefix/suffix grows.
        const outputOptions = baseArgs.slice(6, -1);
        const args = [
            '-y',
            '-framerate', String(frameRate), '-start_number', '0', '-i', framesPattern,
            '-i', sourceInputPath,
            '-map', '0:v:0', '-map', '1:a:0?',
            '-progress', 'pipe:1', '-nostats',
            ...outputOptions,
            '-pix_fmt', 'yuv420p',
            outputPath,
        ];
        await this._spawnFfmpeg(ffmpeg, args, { durationSec, signal, onProgress });
    }

    // Encodes a short sample clip (not the whole video) with the current
    // settings and extrapolates the full output size from it. CRF-mode
    // output size genuinely can't be predicted from settings alone -- it
    // depends on the video's own content/motion -- so this actually encodes
    // *something*, just a few seconds instead of the whole thing. Works for
    // target-size mode too (as a sanity-check encode), though there the
    // "estimate" is circular since the settings already target a size.
    //
    // sampleStart lets the caller pick where in the video to sample from
    // (e.g. wherever the user has the preview scrubbed to); defaults to
    // ~30% in, which tends to be more representative than the very start
    // (often atypical: black frames, logos, static title cards).
    //
    // Returns the sample file's path along with the size estimate instead
    // of deleting it -- the caller (the preview UI) can load it to let the
    // user actually compare the sample against the original, and owns
    // cleaning it up once that comparison is done (same temp-file lifecycle
    // as a real pending compression result).
    async estimateOutputSize({
        inputPath,
        settings,
        durationSec,
        frameRate,
        sourceAudioCodec,
        sourceAudioBitrateKbps,
        sampleStart,
        sampleStartIsFrameTime = false,
        signal,
    }) {
        if (!durationSec || durationSec <= 0) throw new Error('無法取得影片時長，無法進行測試壓縮');
        const { ffmpeg } = await this.getPaths();
        const profile = FORMAT_PROFILES[settings.format];
        if (!profile) throw new Error(`Unknown format: ${settings.format}`);

        const sampleDurationSec = Math.min(SAMPLE_DURATION_SEC, durationSec);
        const resolvedStart = resolveSampleStart({
            sampleStart, durationSec, sampleDurationSec, frameRate, sampleStartIsFrameTime,
        });

        const path = require('path');
        const os = require('os');
        const fs = require('fs');
        const samplePath = path.join(os.tmpdir(), `eagle-compress-sample-${Date.now()}-${Math.random().toString(36).slice(2)}.${profile.container}`);

        // Seek close to the sample as an input option (fast/keyframe-based),
        // then trim the remaining short preroll as an output option (decoded
        // frame-accurate seek). A lone input-side -ss can start on a nearby
        // timestamp for some containers, making sample time 0 show a
        // different frame than original time resolvedStart. Keeping only a
        // two-second preroll avoids decoding a long video from its beginning.
        const fullArgs = this.buildArgs(settings, {
            inputPath, outputPath: samplePath, durationSec, sourceAudioCodec, sourceAudioBitrateKbps,
        });
        const inputIndex = fullArgs.indexOf('-i');
        const outputPath = fullArgs[fullArgs.length - 1];
        const outputArgs = fullArgs.slice(inputIndex + 2, -1);
        const accurateSeekSec = Math.min(2, resolvedStart);
        const fastSeekSec = resolvedStart - accurateSeekSec;
        const sampleArgs = [
            ...fullArgs.slice(0, inputIndex),
            ...(fastSeekSec > 0 ? ['-ss', String(fastSeekSec)] : []),
            ...fullArgs.slice(inputIndex, inputIndex + 2),
            ...(accurateSeekSec > 0 ? ['-ss', String(accurateSeekSec)] : []),
            '-t', String(sampleDurationSec),
            ...outputArgs,
            '-threads', '2',
            outputPath,
        ];

        try {
            await this._spawnFfmpeg(ffmpeg, sampleArgs, { durationSec: sampleDurationSec, signal });
        } catch (err) {
            await deleteFfmpegTempFile(samplePath);
            throw err;
        }

        const sampleBytes = fs.statSync(samplePath).size;
        const estimatedBytes = Math.round((sampleBytes / sampleDurationSec) * durationSec);
        return { estimatedBytes, samplePath, sampleStart: resolvedStart, sampleDurationSec };
    }

    async _cleanupPassLogs(passLogPrefix) {
        await Promise.all(['-0.log', '-0.log.mbtree', '-0.log.cutree']
            .map((suffix) => deleteFfmpegTempFile(`${passLogPrefix}${suffix}`)));
    }

    _spawnFfmpeg(ffmpegPath, args, { durationSec, onProgress, signal }) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                const err = new Error('Compression cancelled');
                err.cancelled = true;
                return reject(err);
            }

            const spawn = require('child_process').spawn;
            const child = spawn(ffmpegPath, args);

            let stderrTail = '';
            const parser = new ProgressParser((block) => {
                if (block.progress === 'end') {
                    onProgress?.({ percent: 100, speed: block.speed || null });
                    return;
                }
                const outTimeMs = parseFloat(block.out_time_ms || block.out_time_us || '0');
                const percent = durationSec > 0
                    ? Math.min(100, Math.max(0, (outTimeMs / 1e6 / durationSec) * 100))
                    : 0;
                onProgress?.({ percent, speed: block.speed || null });
            });

            child.stdout.on('data', (chunk) => parser.push(chunk.toString()));
            child.stderr.on('data', (chunk) => {
                stderrTail = (stderrTail + chunk.toString()).slice(-4000);
            });

            const onAbort = () => {
                try { child.kill('SIGKILL'); } catch (_) {}
            };
            signal?.addEventListener('abort', onAbort, { once: true });

            child.on('error', (err) => {
                signal?.removeEventListener('abort', onAbort);
                reject(err);
            });

            child.on('close', (code) => {
                signal?.removeEventListener('abort', onAbort);
                if (signal?.aborted) {
                    const err = new Error('Compression cancelled');
                    err.cancelled = true;
                    return reject(err);
                }
                if (code === 0) return resolve();
                reject(new Error(`ffmpeg exited with code ${code}\n${stderrTail}`));
            });
        });
    }

    // Thin wrapper for short-lived, low-output child processes (ffprobe,
    // the NVENC capability probe) that don't need progress reporting --
    // execFile already does spawn + buffer + exit-code handling. maxBuffer
    // raised from Node's 1MB default since ffprobe's JSON can exceed that
    // for files with many streams/chapters.
    _run(binPath, args, options = {}) {
        const execFile = require('util').promisify(require('child_process').execFile);
        return execFile(binPath, args, { maxBuffer: 20 * 1024 * 1024, ...options });
    }
}

// Maps the shared x264/x265-style preset dropdown onto libvpx-vp9's
// -cpu-used scale (0 = slowest/best quality .. 5 = fastest/worst quality).
const VP9_CPU_USED_BY_PRESET = {
    veryslow: 0, slower: 0, slow: 1,
    medium: 2,
    fast: 3, faster: 4,
    veryfast: 5, superfast: 5, ultrafast: 5,
};

function presetToVp9CpuUsed(preset) {
    return VP9_CPU_USED_BY_PRESET[preset] ?? 2;
}

// Maps the shared preset dropdown onto NVENC's p1(fastest)-p7(slowest/best)
// scale, a different naming/range than x264/x265's named presets.
const NVENC_PRESET_BY_PRESET = {
    ultrafast: 'p1', superfast: 'p1', veryfast: 'p2',
    fast: 'p3',
    medium: 'p4',
    slow: 'p5',
    slower: 'p6',
    veryslow: 'p7',
};

function presetToNvenc(preset) {
    return NVENC_PRESET_BY_PRESET[preset] ?? 'p4';
}

function computeTargetVideoBitrateKbps(settings, durationSec, { container, sourceAudioCodec, sourceAudioBitrateKbps }) {
    if (!durationSec || durationSec <= 0) throw new Error('durationSec is required for target-size mode');
    let audioKbps = 0;
    if (settings.audioMode === 'bitrate') {
        audioKbps = settings.audioBitrateKbps || 128;
    } else if (settings.audioMode === 'keep' && sourceAudioCodec) {
        audioKbps = canCopyAudio(sourceAudioCodec, container)
            ? (sourceAudioBitrateKbps || 160)
            : 160; // matches buildArgs()'s incompatible-codec re-encode fallback
    }
    const totalKbps = (settings.targetSizeMB * 8192) / durationSec; // MB -> kilobits over duration
    const videoKbps = Math.round(totalKbps - audioKbps);
    if (videoKbps < 100) {
        throw new Error('Target size is too small for the selected duration and audio settings');
    }
    return videoKbps;
}

if (typeof module !== 'undefined') module.exports = {
    FFmpegClient,
    buildMetadataRotationArgs,
    buildVideoFilter,
    customLongEdgeScaleFilter,
    durationFromPacketCountData,
    h264CodecString,
    parseMediaDuration,
    metadataRotationFor,
    normalizeDisplayRotation,
    parseDisplayRotation,
    resolveSampleStart,
    rotationVideoFilter,
    shouldApplyResolutionLimit,
};
if (typeof globalThis !== 'undefined') {
    globalThis.FFmpegClient = FFmpegClient;
    globalThis.FFMPEG_FORMAT_PROFILES = FORMAT_PROFILES;
    globalThis.h264CodecString = h264CodecString;
    globalThis.metadataRotationFor = metadataRotationFor;
    globalThis.normalizeDisplayRotation = normalizeDisplayRotation;
    globalThis.buildVideoFilter = buildVideoFilter;
    globalThis.rotationVideoFilter = rotationVideoFilter;
    globalThis.shouldApplyResolutionLimit = shouldApplyResolutionLimit;
}
})();
