(() => {
// Kills a spawned CLI (and any child processes it launched, e.g. video2x.exe
// -> ffmpeg.exe) so cancelling never leaves an orphaned encoder running.
// child.kill() alone only signals the direct child; on Windows that's not
// enough for wrapper CLIs, so route through taskkill's process-tree kill and
// fall back to a plain SIGKILL if that's unavailable or fails.
function terminateChildProcessTree(child, {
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

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { terminateChildProcessTree };
}
if (typeof globalThis !== 'undefined') {
    globalThis.terminateChildProcessTree = terminateChildProcessTree;
}
})();
