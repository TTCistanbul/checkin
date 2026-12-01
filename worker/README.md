# 打卡伺服器設定（Cloudflare Worker）

目的：打卡時間改用伺服器時鐘、公司 IP 改由伺服器判斷。設好之後，同事調手機時間或繞過網頁都沒有用。

## 1. 建立 Worker

1. 登入 Cloudflare → 左邊 **Workers & Pages** → **Create** → **Create Worker**
2. 名稱填 `ttc-punch`（或你喜歡的名字）→ **Deploy**
3. 按 **Edit code**，把編輯器裡原本的內容全部刪掉，貼上 `worker/punch-worker.js` 的全文 → 右上角 **Deploy**
4. 記下網址，長得像 `https://ttc-punch.你的帳號.workers.dev`

## 2. 設定變數

Worker 頁面 → **Settings** → **Variables and Secrets** → **Add**：

| 類型 | 名稱 | 值 |
|---|---|---|
| Text | `ALLOWED_IPS` | `78.168.69.*`（公司 IP；多個用逗號分隔） |
| Secret | `FIREBASE_SERVICE_ACCOUNT` | Firebase 服務帳戶金鑰 JSON 全文 |

服務帳戶金鑰：Firebase 主控台 → 專案設定 → 服務帳戶 → **產生新的私密金鑰**（跟任務追蹤表用的是同一種；可以再產生一把新的）。貼完把下載的檔案刪掉。

設好按 **Deploy**。

## 3. 測試

用瀏覽器打開 `https://ttc-punch.你的帳號.workers.dev/status`：

- 在公司：會看到 `"inOffice":true`
- 不在公司：`"inOffice":false`

## 4. 接上打卡頁

把 Worker 網址告訴 Claude，或自己改 `index.html` 裡的 `const PUNCH_URL = '';`，填入網址。

## 5. 最後：鎖住資料庫規則

**確認同事都能正常打卡之後**，才改 Firestore 規則，讓同事不能自己寫打卡紀錄（只能透過伺服器）。在 Firebase 主控台 → Firestore → 規則，把 `attendance` 那一段改成：

```
match /attendance/{docId} {
  // 同事只能讀自己的；寫入只能由主控端，或打卡伺服器（服務帳戶不受規則限制）
  allow read: if request.auth != null
    && (resource.data.uid == request.auth.uid
        || get(/databases/$(database)/documents/employees/$(request.auth.uid)).data.role == 'admin');
  allow create, update, delete: if request.auth != null
    && get(/databases/$(database)/documents/employees/$(request.auth.uid)).data.role == 'admin';
}
```

改完之後，就算有人繞過網頁直接寫資料庫，也會被拒絕。

## 打卡紀錄裡多的欄位

- `inIp` / `outIp`：打卡當下的來源 IP
- `inVia` / `outVia`：`server` 表示經由打卡伺服器
