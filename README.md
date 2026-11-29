# 台灣薪資、勞健保（含雇主給付）、勞退 6% 與年終試算

輸入**月薪**與**在職月數**，自動依台灣最新法規計算年度薪資、年終獎金、勞保／健保（勞工自付＋雇主給付）、雇主提繳 6% 勞退與公司總人事支出。

## 專案檔案結構
- `index.html`：零相依單檔前端試算器（可直接雙擊開啟，或用 GitHub Pages 發布）
- `rates.json`：台灣最低工資、勞保、健保、勞退費率與完整投保級距表
- `scripts/update-rates.mjs`：自動向健保署 Open Data 與勞保局試算頁抓取最新標準並更新 `rates.json`
- `.github/workflows/update-rates.yml`：GitHub Actions 排程（每月 1 日與 5 日自動檢查並 commit 更新）

---

## 啟用「GitHub Actions 全自動更新」3 步驟

### 1. 上傳到 GitHub 公開專案
在 GitHub 建立一個 **Public（公開）** Repository，並將整個資料夾推送上去：
```bash
git init
git add .
git commit -m "init: 台灣薪資與勞健保勞退試算器"
git branch -M main
git remote add origin https://github.com/<你的帳號>/<專案名稱>.git
git push -u origin main
```

### 2. 確認 Actions 權限（通常預設已啟用）
到專案的 **Settings → Actions → General → Workflow permissions**，確認已勾選 **Read and write permissions**（本專案 workflow 內也已宣告 `contents: write`）。

你可以立刻到 **Actions → 自動更新台灣勞健保與最低工資標準 → Run workflow** 手動測試執行一次。

### 3. 選擇使用方式
- **方式 A（推薦，零設定自動同步）**：到專案 **Settings → Pages**，將 Source 設為 `Deploy from a branch`，分支選 `main`、目錄選 `/ (root)`。開啟產生的網址即可使用，網頁會自動讀取同目錄的最新 `./rates.json`。
- **方式 B（本機開啟 `index.html` 並同步遠端）**：在瀏覽器打開本機 `index.html` → 點右上角 **「⚙️ 費率 / 自動更新設定」** → 貼上以下網址並點 **「🔄 立即同步」**：
  ```text
  https://raw.githubusercontent.com/<你的帳號>/<專案名稱>/main/rates.json
  ```

---

## 本機手動測試更新腳本
需安裝 Node.js 20 以上版本：
```bash
node scripts/update-rates.mjs
```
