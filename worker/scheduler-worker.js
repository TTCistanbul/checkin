/**
 * ttc-scheduler：準時觸發 GitHub Actions 的排程器（Cloudflare Worker，Cron Trigger）
 *
 * 為什麼需要它：GitHub 免費排程常常延遲好幾個小時、甚至整天沒跑
 * （2026-12-01 日報三次排程全沒觸發、提醒信沒寄、單據備份晚 16 小時）。
 * 改由 Cloudflare 每 5 分鐘醒來一次，到時間就叫 GitHub 執行對應的 workflow。
 *
 * 設定（Cloudflare → 這個 Worker → Settings）：
 *   Variables and Secrets：
 *     GITHUB_TOKEN        （Secret）GitHub fine-grained token，對 news / task / receipts-backup 有 Actions: Read and write
 *     EMAILJS_PRIVATE_KEY （Secret，可不設）觸發失敗時寄信通知 Eva
 *   Triggers → Cron Triggers：*／5 * * * *（每 5 分鐘）
 *
 * 打開 Worker 網址可以看到排程表和「立即測試 GitHub 權杖」的結果。
 */

const OWNER = "TTCistanbul";
const TZ_OFFSET_MIN = 180; // Türkiye 全年 UTC+3
const NOTIFY_TO = "evatzeng@taitra.org.tw";
const EMAILJS = { service: "service_qep2tda", template: "template_2gfzp8m", pub: "seKhelg0Z67Qbph9e" };

// 時間是 Türkiye 時間，分鐘必須是 5 的倍數。days：0=週日 … 6=週六；省略 = 每天
const JOBS = [
  { name: "土耳其經濟日報（第 1 次）", at: "07:25", repo: "news", workflow: "daily-fetch.yml", inputs: { scheduled: "true" } },
  { name: "土耳其經濟日報（第 2 次，已發布就跳過）", at: "08:55", repo: "news", workflow: "daily-fetch.yml", inputs: { scheduled: "true" } },
  { name: "土耳其經濟日報（第 3 次，已發布就跳過）", at: "10:25", repo: "news", workflow: "daily-fetch.yml", inputs: { scheduled: "true" } },
  { name: "任務追蹤表：到期提醒信", at: "08:15", days: [1, 2, 3, 4, 5], repo: "task", workflow: "daily-reminder.yml", inputs: { test: "false" } },
  { name: "土耳其經濟週報", at: "12:05", days: [1], repo: "news", workflow: "period-report.yml", inputs: { period: "week" } },
  { name: "任務追蹤表：每週加密備份", at: "22:15", days: [0], repo: "task", workflow: "weekly-backup.yml" },
  { name: "報帳單據：每日備份", at: "03:10", repo: "receipts-backup", workflow: "backup.yml" },
];

export default {
  // Cron Trigger：每 5 分鐘
  async scheduled(event, env, ctx) {
    const { hhmm, dow, ymd } = localTime(event.scheduledTime);
    const due = JOBS.filter(j => j.at === hhmm && (!j.days || j.days.includes(dow)));
    for (const job of due) {
      const r = await dispatch(env, job);
      console.log(`[${ymd} ${hhmm}] ${job.name}: ${r.ok ? "OK" : "FAILED " + r.status + " " + r.detail}`);
      if (!r.ok) ctx.waitUntil(notify(env, `[排程器] ${job.name} 觸發失敗`,
        `${ymd} ${hhmm}（Türkiye 時間）要觸發 ${OWNER}/${job.repo} 的 ${job.workflow}，但 GitHub 回應 ${r.status}：\n${r.detail}\n\n` +
        `最常見的原因是 GitHub 權杖過期或權限不足：到 GitHub → Settings → Developer settings → Fine-grained tokens 重新產生，` +
        `再更新 Cloudflare 的 ttc-scheduler → Settings → GITHUB_TOKEN。\n\n也可以先到 https://github.com/${OWNER}/${job.repo}/actions 手動 Run workflow。`));
    }
  },

  // 打開網址：顯示排程表，並測試 GitHub 權杖能不能讀這三個 repo 的 Actions（不會觸發任何東西）
  async fetch(req, env) {
    const now = localTime(Date.now());
    const rows = JOBS.map(j => `  ${j.at}  ${j.days ? "週" + j.days.map(d => "日一二三四五六"[d]).join("") : "每天"}  ${j.name}  →  ${j.repo}/${j.workflow}`);
    const checks = [];
    for (const repo of [...new Set(JOBS.map(j => j.repo))]) {
      const r = await gh(env, `/repos/${OWNER}/${repo}/actions/workflows`);
      checks.push(`  ${repo}: ${r.ok ? "✓ 權杖可以使用" : "✗ " + r.status + " " + r.detail}`);
    }
    const body = `ttc-scheduler（現在 Türkiye 時間 ${now.ymd} ${now.hhmm}）\n\n排程表（Türkiye 時間）：\n${rows.join("\n")}\n\nGitHub 權杖檢查：\n${checks.join("\n")}\n`;
    return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  },
};

function localTime(ms) {
  const d = new Date(ms + TZ_OFFSET_MIN * 60000);
  const pad = n => String(n).padStart(2, "0");
  return { hhmm: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`, dow: d.getUTCDay(), ymd: d.toISOString().slice(0, 10) };
}

async function gh(env, path, init = {}) {
  if (!env.GITHUB_TOKEN) return { ok: false, status: 0, detail: "沒有設定 GITHUB_TOKEN" };
  const r = await fetch("https://api.github.com" + path, {
    ...init,
    headers: {
      Authorization: "Bearer " + env.GITHUB_TOKEN,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ttc-scheduler",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  return { ok: r.ok, status: r.status, detail: r.ok ? "" : (await r.text()).slice(0, 300) };
}

function dispatch(env, job) {
  return gh(env, `/repos/${OWNER}/${job.repo}/actions/workflows/${job.workflow}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs: job.inputs || {} }),
  });
}

async function notify(env, subject, message) {
  if (!env.EMAILJS_PRIVATE_KEY) return;
  await fetch("https://api.emailjs.com/api/v1.0/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      service_id: EMAILJS.service, template_id: EMAILJS.template, user_id: EMAILJS.pub,
      accessToken: env.EMAILJS_PRIVATE_KEY,
      template_params: { to_email: NOTIFY_TO, subject, message },
    }),
  }).catch(() => {});
}
