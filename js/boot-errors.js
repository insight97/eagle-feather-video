(() => {
    'use strict';

    function showBootError(message) {
        const text = `外掛啟動失敗：${message}`;
        const status = document.getElementById('ffmpeg-message');
        if (status) status.textContent = text;
        const dot = document.getElementById('status-dot');
        if (dot) {
            dot.classList.remove('status-ok', 'status-unknown');
            dot.classList.add('status-bad');
        }
        const logEl = document.getElementById('log');
        if (logEl) logEl.textContent += `[啟動錯誤] ${message}\n`;
    }

    window.addEventListener('error', (event) => {
        showBootError(event.message || '未知 JavaScript 錯誤');
    });
    window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason;
        showBootError(reason?.message || String(reason || '未處理的 Promise 錯誤'));
    });
})();
