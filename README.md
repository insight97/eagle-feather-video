# Feather Video

Feather Video 是一款 Eagle 影片壓縮與 AI 放大外掛。可用 FFmpeg 批次處理目前選取的影片，完成後同步比較原片與結果，再選擇新增為獨立項目、覆蓋原檔或捨棄。

## 功能

- MP4 H.264、MP4 H.265 與 WebM VP9 輸出
- CRF 畫質模式及目標檔案大小模式
- 解析度、音訊位元率、preset 與自訂 FFmpeg 參數
- NVIDIA NVENC 偵測與硬體加速
- Video2X 在 NVIDIA GPU 上使用 CUDA 硬體解碼，不支援時自動回退軟體解碼
- 可調整批次並行數，支援單項或全部取消
- 原片／壓縮結果同步預覽、縮放、平移與三秒試壓
- 新增或移除 Eagle 標籤

## 實驗性 Video2X AI 放大

`js/feature-flags.js` 的 `video2xUpscale` 控制整個實驗功能。設為 `false`
後，入口會隱藏、Video2X 不會被偵測或執行，原有 FFmpeg 壓縮流程維持不變。

目前支援 Windows 標準 CLI 安裝位置
`%LOCALAPPDATA%\Programs\video2x\video2x.exe`，使用
`realesr-animevideov3` 的 2×、3× 或 4× 模型。AI 任務固定一次處理一支影片，
輸出後沿用既有的同步比較與 Eagle 新增／覆蓋／捨棄流程。

## 安裝與使用

此外掛需要 Eagle，以及 Eagle 可用的 FFmpeg dependency plugin。

1. 將專案資料夾放入 Eagle 的外掛開發或安裝位置。
2. 在 Eagle 選取一支或多支影片。
3. 啟動 Feather Video。
4. 如果狀態列顯示 FFmpeg 尚未安裝，點擊「安裝 FFmpeg」。
5. 設定輸出格式與畫質，執行試壓或正式壓縮。
6. 比較結果後選擇新增、覆蓋或捨棄。

## 開發

專案使用原生 HTML、CSS、JavaScript，沒有 bundler 或 runtime dependency。需要 Node.js 18 以上版本執行測試。

```bash
npm test
```

Eagle 會從 `manifest.json` 開啟 `index.html`。腳本載入順序如下：

```text
boot-errors.js
feature-flags.js
temp-file-utils.js
ffmpeg-client.js
video2x-client.js
compression-utils.js
eagle-save-service.js
item-state-store.js
compression-scheduler.js
preview-controller.js
plugin.js
```

## 架構

- `js/plugin.js`：Eagle 生命週期、DOM 事件與各模組協調。
- `js/ffmpeg-client.js`：ffprobe、FFmpeg 參數、壓縮、試壓及進度解析。
- `js/temp-file-utils.js`：暫存檔的可等待刪除、Windows 鎖檔重試與啟動時孤兒檔清理。
- `js/video-processing.js`：VideoProcessing 的取樣、正式 processing、AI pipeline、輸出驗證與暫存檔 ownership。
- `js/processing-result-lifecycle.js`：processing result 的新增、覆蓋、捨棄、標籤重試與暫存檔 ownership。
- `js/compression-scheduler.js`：批次佇列、並行數、取消與 session 狀態。
- `js/preview-controller.js`：雙 buffer、同步播放、sample loop、seek、縮放與媒體資源管理。
- `js/eagle-save-service.js`：新增、覆蓋、標籤儲存與 timeout reconciliation。
- `js/item-state-store.js`：待確認、已儲存及標籤重試狀態。
- `js/compression-utils.js`：檔案大小及標籤處理的純函式。
- `test/plugin.test.js`：Node 內建 test runner 的單元與預覽行為測試。

## 發佈前實機驗證

- Windows 與 macOS 的 FFmpeg 安裝、路徑及一般軟體編碼
- H.264、H.265、VP9 輸出可正常新增及覆蓋回 Eagle
- 有 NVIDIA 顯卡時測試 NVENC；無支援時確認能回退到軟體編碼
- 多影片並行、取消選取、全部取消及重新壓縮
- 三秒試壓連續循環、seek、縮放、左右／上下版面切換
- Eagle API 逾時、標籤重試及關閉視窗時的暫存檔清理

## 發佈

發佈前更新 `manifest.json` 的 `version`，完成上述實機驗證，並確認正式版本是否要維持 `main.devTools: false`。
