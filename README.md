# PaperHarbour

A quiet harbour for your Telegram files — organise, search and share them from the browser.

PaperHarbour 是一個免費、純瀏覽器運作的 Telegram 檔案管理網站，介面類似 Google Drive：虛擬資料夾、多語言搜尋、上載／下載／預覽／刪除管理。網站託管於 GitHub Pages，**沒有伺服器、沒有後端**——你的瀏覽器直接經 MTProto WebSocket 連接 Telegram，檔案一直留在你自己的 Telegram 空間。

線上使用：https://lyhpandaking.github.io/PaperHarbour/

## 功能（第一版）

- **登入與安全**：以 api_id／api_hash／電話號碼登入；session 與 api 憑證經你自設密碼（PBKDF2 + AES-GCM）加密後保存在此裝置，下次只需輸入密碼解鎖，免驗證碼。閒置自動鎖定（可設定）；登出可選擇同時撤銷 Telegram session。
- **分類（Telegram）**：左欄以 Telegram 對話清單作預設分類——已儲存訊息置頂，其後每個頻道／群組各為一個分類，附檔案數。開啟分類旁的開關即索引該對話（預設只啟用已儲存訊息，不會未經同意掃描全部對話）。開了話題（forum topics）的群組可展開，每個話題是其下子分類，點選只顯示該話題檔案。
- **索引**：掃描已選來源全部檔案訊息，metadata 存於瀏覽器 IndexedDB；之後自動增量更新，亦可手動完整重新掃描。索引過程顯示進度，可隨時停止。
- **虛擬資料夾**：建立／改名／刪除／巢狀資料夾，檔案自由移動（只改本機索引，不動 Telegram 原訊息）；未分類檔案進入「智能收件箱」。標籤、星號、別名、虛擬改名（清楚標示原檔名）全部本機保存，並可匯出／匯入索引 JSON 跨裝置搬遷。
- **瀏覽**：格仔／清單檢視、排序（名稱／大小／日期）、類型篩選、最近檔案、星號檔案、回收站（永久刪除才會刪 Telegram 訊息，並需二次確認）。
- **多語言搜尋**：繁簡互通、粵拼、普通話拼音及首字母、日文假名／羅馬字、韓文原文／羅馬字／初聲、全半形與標點忽略；搜尋檔名、說明、標籤與別名，即打即出。
- **檔案操作**：拖放或揀選多檔上載（佇列、進度、取消，可指定目標分類／話題與虛擬資料夾）；分段下載（進度、取消，大檔有記憶體警告）；批量下載可打包 zip 或逐個下載。
- **預覽**：圖片、PDF、音訊、影片、文字檔；縮圖取自 Telegram。
- **介面**：深海藍主題、書面語介面、手機底部導航、電腦左側資料夾欄加詳情面板；深色／淺色跟隨系統並可手動切換。

分享連結功能不在第一版範圍（純靜態網站無法自動二次上載至分享服務，日後再議）。

## 使用方法

1. 到 [my.telegram.org](https://my.telegram.org) 登入，在 **API development tools** 申請 `api_id` 與 `api_hash`（只需申請一次）。
2. 開啟 PaperHarbour，填入 api_id、api_hash、電話號碼（連國家碼），並設定一個解鎖密碼。
3. 輸入 Telegram 傳送的驗證碼（如有兩步驗證，再輸入兩步密碼）。
4. 首次使用會提示建立索引：掃描「已儲存訊息」的檔案。之後每次開啟會自動增量更新。
5. 如要管理頻道／群組的檔案，在左側「分類（Telegram）」開啟該對話旁的開關即可索引；話題群組可展開話題作子分類。手機版按底部「分類」。

## 資料存放在哪裡

| 資料 | 存放位置 |
| --- | --- |
| 檔案本身 | 你的 Telegram 空間（已儲存訊息／私人頻道／群組） |
| api_id、api_hash、session | 此裝置瀏覽器 localStorage，經你的密碼加密 |
| 資料夾、標籤、星號、別名、索引 | 此裝置瀏覽器 IndexedDB |
| 伺服器 | 沒有。GitHub Pages 只提供靜態網頁檔案 |

## 安全提示

- api_id、api_hash、驗證碼、兩步密碼**只應輸入 PaperHarbour 頁面本身**，不要貼到任何聊天或網站。
- 解鎖密碼忘記了無法找回，只能清除本機保存後以驗證碼重新登入（Telegram 檔案不受影響）。
- 整理資料（資料夾／標籤等）只存在此裝置；換裝置前請在「設定」匯出索引 JSON 備份。
- 建議為檔案管理使用專用 Telegram 帳戶，或至少開啟兩步驗證。
- 虛擬改名只改本網站顯示名稱；Telegram 內的原檔名不會改變。移動檔案亦只改本機索引。

## 已知限制

- 下載與預覽需將檔案載入瀏覽器記憶體，超大檔案（數百 MB 以上）在手機上可能失敗。
- 搜尋以檔名／說明／標籤／別名為對象，不搜尋檔案內容；日文漢字讀音（如「東京」以 toukyou 搜尋）需靠別名補足。
- 索引只存在單一裝置瀏覽器；清除瀏覽器資料會遺失整理資料，請定期匯出備份。
- Telegram 單檔上限為 2 GB（Premium 4 GB）。

## 技術

- [teleproto](https://www.npmjs.com/package/teleproto)（GramJS 分支）— 瀏覽器 MTProto 客戶端
- pinyin-pro、to-jyutping、wanakana、chinese-conv — 多語言搜尋
- fflate — 批量下載 zip 打包
- esbuild 打包為單一 `app.js`；`index.html` 為介面骨架與樣式
