(() => {
    function showRuntimeError(message, location = '', stack = '') {
        const phase = globalThis.__EAGLE_COMPRESS_BOOTED__ ? '執行' : '啟動';
        const detail = [message, location].filter(Boolean).join(' @ ');
        const text = `外掛${phase}失敗：${detail}`;
        const status = document.getElementById('ffmpeg-message');
        if (status) status.textContent = text;
        const dot = document.getElementById('status-dot');
        if (dot) {
            dot.classList.remove('status-ok', 'status-unknown');
            dot.classList.add('status-bad');
        }
        const logEl = document.getElementById('log');
        if (logEl) logEl.textContent += `[${phase}錯誤] ${detail}${stack ? `\n${stack}` : ''}\n`;
    }

    window.addEventListener('error', (event) => {
        const location = event.filename
            ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}`
            : '';
        showRuntimeError(event.message || '未知 JavaScript 錯誤', location, event.error?.stack || '');
    });
    window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason;
        showRuntimeError(reason?.message || String(reason || '未處理的 Promise 錯誤'), '', reason?.stack || '');
    });
})();
