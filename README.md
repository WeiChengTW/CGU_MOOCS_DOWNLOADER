# CGU MOOCS 教材下載（CGU_MOOCS_DOWNLOADER）

一款輕量、零第三方相依的 Chrome / Edge 擴充功能（Manifest V3），協助長庚大學學生從 [長庚 MOOCS](https://moocs.cgu.edu.tw/) 批次選取並下載課程講義（PDF、PPT 等），自動依課程名稱分類存檔。

> **聲明**：本工具為學生自製之非官方擴充功能，與長庚大學官方無關，請僅用於個人修課教材備份與學習用途。

## 功能特色

- **章節分組與快速篩選**：保留 MOOCS 教材樹的章節層級，支援單章一鍵全選、關鍵字即時搜尋（同時比對講義與章節名稱）。
- **高效率勾選操作**：支援全選／半選狀態同步、按住 `Shift` 區間連選、動態顯示已選份數，並自動記憶上次選擇的課程。
- **背景下載不中斷**：下載流程交由 Background Service Worker 執行，關閉彈出視窗也不會中斷；再次點開時會自動鎖定防呆並可一鍵切回進度分頁。
- **即時進度遮罩**：解析連結與下載檔案期間於 MOOCS 頁面顯示毛玻璃進度條與百分比，進行中支援「取消下載」，完成後可一鍵「開啟下載資料夾」，並以顏色標籤整理完成／略過／失敗項目。
- **自動分類歸檔**：檔案會自動以講義標題命名並儲存至瀏覽器預設下載目錄下的 `CGU_MOOCS/<課程名稱>/`。
- **深淺色主題適配**：Popup 與頁面遮罩皆支援依系統偏好（`prefers-color-scheme`）自動切換淺色與深色模式。

## 安裝方式

1. 前往 [Releases 頁面](https://github.com/WeiChengTW/CGU_MOOCS_DOWNLOADER/releases/latest) 下載最新版本的 `CGU_MOOCS_DOWNLOADER-v*.zip` 並解壓縮到不會隨意刪除的資料夾。
2. 開啟 Chrome（或 Edge），在網址列輸入 `chrome://extensions`（Edge 為 `edge://extensions`）。
3. 開啟右上角的 **「開發人員模式」**。
4. 點選 **「載入未封裝項目」**，選擇剛才解壓縮出來的資料夾即可完成安裝。

## 使用步驟

1. **開啟並登入長庚 MOOCS**  
   在瀏覽器開啟並登入 [長庚 MOOCS](https://moocs.cgu.edu.tw/)（若尚未開啟，點選擴充功能圖示後可直接按 **「前往長庚 MOOCS」**）。

   <img src="docs/step1-empty.png" alt="未偵測到 MOOCS 分頁時的引導畫面" width="420">

2. **選擇課程並勾選講義**  
   點擊工具列上的擴充功能圖示，從下拉選單選擇要下載的課程；可透過搜尋列、章節勾選框、「只選新的」或按住 `Shift` 連選欲下載的講義，最後點擊 **「下載勾選的講義」**。

   <img src="docs/step2-select.png" alt="選擇課程與勾選講義畫面" width="420">

3. **檢視進度並開啟下載資料夾**  
   點擊下載後瀏覽器會自動切回 MOOCS 分頁並顯示解析與下載進度遮罩；下載完成後，可直接點擊 **「開啟下載資料夾」** 查看檔案。

   <img src="docs/step3-overlay.png" alt="下載完成與開啟資料夾遮罩畫面" width="560">

## 注意事項

- **下載期間請勿在 MOOCS 網站切換課程**：長庚 MOOCS 的 PDF 讀取驗證依賴當前 session 所在課程，下載未完成前切換課程可能導致下載到錯誤檔案或失敗。
- **讀取教材清單會連動切換分頁課程**：點選其他課程載入清單時，原 MOOCS 分頁顯示的課程可能會跟著切換，重新整理該分頁即可恢復。
- **僅下載檔案類型節點**：純網頁或影片節點會在解析階段自動略過，並於完成摘要中列出原因。

## 專案結構

```text
CGU_MOOCS_DOWNLOADER/
├── manifest.json   # Manifest V3 設定、權限與圖示宣告
├── popup.html      # 擴充功能彈出視窗版面與深淺色樣式
├── popup.js        # 課程／教材清單互動、搜尋、Shift 連選與狀態同步
├── options.html    # 擴充功能選項頁面
├── options.js      # 擴充功能選項邏輯
├── page.js         # 注入 MOOCS 分頁之抓取、解析與進度遮罩函式
├── background.js   # 背景下載排程、檔名指定、進度輪詢與取消控制
└── icons/          # 16 / 48 / 128px 擴充功能圖示
```

## 權限與隱私說明

本擴充功能所有請求皆直接於本機與 `https://moocs.cgu.edu.tw/*` 之間進行，**不會**將任何帳號資訊、Cookie 或課程資料傳送至第三方伺服器。

| 權限 | 用途 |
| --- | --- |
| `host_permissions` (`https://moocs.cgu.edu.tw/*`) | 讀取已登入之 MOOCS 分頁中的課程與教材清單 |
| `scripting` | 在 MOOCS 分頁內注入教材解析與進度遮罩腳本 |
| `downloads` | 批次下載講義、套用正確檔名與開啟下載資料夾 |
| `tabs` | 偵測已開啟的 MOOCS 分頁、切回進度分頁或開啟網站 |
| `storage` | 於本機記憶上次選擇的課程（`chrome.storage.local`） |
