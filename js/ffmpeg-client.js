// Wraps the Eagle-managed FFmpeg dependency plugin (eagle.extraModule.ffmpeg)
// and drives ffmpeg/ffprobe via child_process. No network calls -- everything
// runs against local binaries whose paths Eagle resolves for us.

// Single source of truth for everything that varies by output format --
// container/extension, video codec, which speed-vs-quality flag that codec
// takes (x264/x265 use -preset, libvpx-vp9 uses -cpu-used), and audio codec.
// presetMode also drives the "-b:v 0" CRF quirk below since both are the
// same underlying cause (this is the VP9 encoder, not x264/x265).
const FORMAT_PROFILES = {
    'mp4-h264': { container: 'mp4', videoCodec: 'libx264', presetMode: 'x264', audioCodec: 'aac' },
    'mp4-h265': { container: 'mp4', videoCodec: 'libx265', presetMode: 'x264', audioCodec: 'aac' },
    'webm-vp9': { container: 'webm', videoCodec: 'libvpx-vp9', presetMode: 'vp9', audioCodec: 'libopus' },
};

// Resolution cap presets -> target longest-edge-independent height, applied
// via scale=-2:H (keeps aspect ratio, -2 forces an even width as most
// encoders require even dimensions).
const RESOLUTION_HEIGHT = {
    original: null,
    '1080p': 1080,
    '720p': 720,
    '480p': 480,
};

function parseFfprobeStream(streams, type) {
    return streams.find((s) => s.codec_type === type) || null;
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
        const format = data.format || {};

        // ponytail: only the fields renderActivePreview()/metaLine() actually
        // display. fps/bitRate/audioCodec are one-liners from the same JSON
        // if a future preview line wants them.
        return {
            durationSec: parseFloat(format.duration || videoStream?.duration || '0') || 0,
            width: videoStream ? parseInt(videoStream.width, 10) : null,
            height: videoStream ? parseInt(videoStream.height, 10) : null,
            videoCodec: videoStream?.codec_name || null,
            sizeBytes: parseInt(format.size || '0', 10) || null,
        };
    }

    // Pure function: turns a settings snapshot into ffmpeg CLI args. No I/O,
    // so it can be exercised directly (see verification step in the plan).
    // durationSec is only needed for target-file-size bitrate math.
    // passLogPrefix is required when pass is set (two-pass target-size mode)
    // so the pass-1 log lands in a known, cleanable location instead of
    // ffmpeg's default of the process's cwd.
    buildArgs(settings, { inputPath, outputPath, pass, durationSec, passLogPrefix }) {
        const profile = FORMAT_PROFILES[settings.format];
        if (!profile) throw new Error(`Unknown format: ${settings.format}`);
        const { videoCodec, presetMode, audioCodec } = profile;

        // -progress writes machine-readable key=value blocks to stdout;
        // -nostats suppresses ffmpeg's normal human-readable progress line so
        // it doesn't get interleaved with (or mistaken for) the former.
        const args = ['-y', '-i', inputPath, '-progress', 'pipe:1', '-nostats'];

        // ---- video ----
        args.push('-c:v', videoCodec);

        // -preset is an x264/x265-only option; libvpx-vp9 has no equivalent
        // flag and would error out on it ("Unrecognized option"). VP9's
        // nearest knob is -cpu-used (0=slowest/best .. 5=fastest/worst), so
        // the shared preset dropdown is translated for that codec instead.
        if (presetMode === 'vp9') {
            args.push('-cpu-used', String(presetToVp9CpuUsed(settings.preset)));
            args.push('-deadline', 'good');
        } else {
            args.push('-preset', settings.preset || 'medium');
        }

        if (settings.sizeMode === 'target-size') {
            const targetBitrateKbps = computeTargetVideoBitrateKbps(settings, durationSec);
            args.push('-b:v', `${targetBitrateKbps}k`);
            if (pass) {
                args.push('-pass', String(pass));
                if (passLogPrefix) args.push('-passlogfile', passLogPrefix);
            }
        } else {
            args.push('-crf', String(settings.crf));
            // VP9 only honors -crf as a true constant-quality target when
            // -b:v is explicitly zeroed; otherwise it's just a bitrate cap hint.
            if (presetMode === 'vp9') args.push('-b:v', '0');
        }

        const targetHeight = settings.resolution === 'custom'
            ? settings.customHeight
            : RESOLUTION_HEIGHT[settings.resolution];
        if (targetHeight) {
            // Commas inside a filter's function args must be escaped (they'd
            // otherwise be read as the next filter argument). min(H,ih) keeps
            // the video from being upscaled if it's already below the cap.
            args.push('-vf', `scale=-2:min(${targetHeight}\\,ih)`);
        }

        // ---- audio ----
        if (settings.audioMode === 'remove') {
            args.push('-an');
        } else {
            args.push('-c:a', audioCodec);
            if (settings.audioMode === 'bitrate') {
                args.push('-b:a', `${settings.audioBitrateKbps}k`);
            } else {
                args.push('-b:a', '160k'); // "keep original" still needs a re-encode target when container/codec changes
            }
        }

        // ---- custom extra args (advanced mode; whitespace-split only) ----
        if (settings.customArgs && settings.customArgs.trim()) {
            args.push(...settings.customArgs.trim().split(/\s+/));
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
    async compress({ inputPath, outputPath, settings, durationSec, onProgress, signal }) {
        const { ffmpeg } = await this.getPaths();
        const twoPass = settings.sizeMode === 'target-size';

        if (twoPass) {
            const path = require('path');
            const os = require('os');
            const passLogPrefix = path.join(os.tmpdir(), `eagle-compress-pass-${Date.now()}-${Math.random().toString(36).slice(2)}`);
            try {
                await this._spawnFfmpeg(ffmpeg, this.buildArgs(settings, { inputPath, outputPath, pass: 1, durationSec, passLogPrefix }), {
                    durationSec, onProgress: (p) => onProgress?.({ ...p, percent: p.percent / 2 }), signal,
                });
                await this._spawnFfmpeg(ffmpeg, this.buildArgs(settings, { inputPath, outputPath, pass: 2, durationSec, passLogPrefix }), {
                    durationSec, onProgress: (p) => onProgress?.({ ...p, percent: 50 + p.percent / 2 }), signal,
                });
            } finally {
                this._cleanupPassLogs(passLogPrefix);
            }
        } else {
            await this._spawnFfmpeg(ffmpeg, this.buildArgs(settings, { inputPath, outputPath, durationSec }), {
                durationSec, onProgress, signal,
            });
        }
    }

    _cleanupPassLogs(passLogPrefix) {
        const fs = require('fs');
        for (const suffix of ['-0.log', '-0.log.mbtree']) {
            fs.unlink(`${passLogPrefix}${suffix}`, () => {});
        }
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

    // Thin wrapper for ffprobe (no progress reporting needed, output is
    // small) -- execFile already does spawn + buffer + exit-code handling.
    // maxBuffer raised from Node's 1MB default since ffprobe's JSON can
    // exceed that for files with many streams/chapters.
    _run(binPath, args) {
        const execFile = require('util').promisify(require('child_process').execFile);
        return execFile(binPath, args, { maxBuffer: 20 * 1024 * 1024 });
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

function computeTargetVideoBitrateKbps(settings, durationSec) {
    if (!durationSec || durationSec <= 0) throw new Error('durationSec is required for target-size mode');
    const audioKbps = settings.audioMode === 'remove' ? 0 : (settings.audioBitrateKbps || 128); // 128 matches the UI's default, not an independent guess
    const totalKbps = (settings.targetSizeMB * 8192) / durationSec; // MB -> kilobits over duration
    return Math.max(100, Math.round(totalKbps - audioKbps));
}

if (typeof module !== 'undefined') module.exports = { FFmpegClient };
