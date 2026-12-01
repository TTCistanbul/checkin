/**
 * 打卡伺服器（Cloudflare Worker）
 *
 * 為什麼需要它：
 *   - 原本打卡時間取自手機自己的時鐘，調手機時間就能改打卡時間。
 *   - 原本「必須在公司打卡」是網頁自己查 IP、自己判斷，懂技術的人可以繞過。
 * 現在同事按打卡時，網頁把登入憑證送到這裡，由這個伺服器：
 *   1. 驗證是誰（Firebase 登入憑證，Google 簽章）
 *   2. 用 Cloudflare 看到的真實來源 IP 判斷是不是在公司
 *   3. 用伺服器自己的時鐘決定打卡時間
 *   4. 用服務帳戶寫入 Firestore（資料庫規則不再讓同事自己寫打卡紀錄）
 *
 * 需要的設定（Cloudflare → 這個 Worker → Settings → Variables and Secrets）：
 *   FIREBASE_SERVICE_ACCOUNT  （Secret）Firebase 服務帳戶金鑰 JSON 全文
 *   ALLOWED_IPS               （Text）公司 IP，逗號分隔，可用 *，例：78.168.69.*
 */

const PROJECT_ID = "office-checkin-855a6";
const ALLOWED_ORIGINS = ["https://ttcistanbul.github.io"];
const TZ_OFFSET_MIN = 180; // Türkiye 全年 UTC+3

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const ip = req.headers.get("CF-Connecting-IP") || "";
    const inOffice = ipAllowed(ip, env.ALLOWED_IPS || "");
    const url = new URL(req.url);

    // GET /status：給網頁顯示「目前是否在公司網路」，以及伺服器時間
    if (req.method === "GET" && url.pathname.endsWith("/status")) {
      return json({ ip, inOffice, serverMs: Date.now() });
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/punch")) return json({ error: "not_found" }, 404);

    try {
      const idToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const uid = await verifyIdToken(idToken);
      if (!uid) return json({ error: "bad_token" }, 401);

      const token = await serviceToken(env);
      const emp = await getDoc(token, `employees/${uid}`);
      if (!emp) return json({ error: "no_profile" }, 403);
      const role = emp.fields?.role?.stringValue || "employee";
      if (role !== "admin" && !inOffice) return json({ error: "not_in_office", ip }, 403);

      const now = Date.now();
      const date = localYmd(now);
      const docPath = `attendance/${uid}_${date}`;
      const existing = await getDoc(token, docPath);
      const hasIn = existing?.fields?.inMs && !("nullValue" in existing.fields.inMs);
      const kind = hasIn ? "out" : "in";

      const fields = {
        uid: { stringValue: uid },
        date: { stringValue: date },
        [kind === "in" ? "inMs" : "outMs"]: { integerValue: String(now) },
        [kind === "in" ? "inIp" : "outIp"]: { stringValue: ip },
        [kind === "in" ? "inVia" : "outVia"]: { stringValue: "server" },
      };
      await patchDoc(token, docPath, fields);
      return json({ ok: true, kind, ms: now, date, ip });
    } catch (e) {
      return json({ error: "server_error", detail: String(e && e.message || e).slice(0, 300) }, 500);
    }
  },
};

/* ---------------- IP ---------------- */
function ipAllowed(ip, list) {
  if (!ip) return false;
  return list.split(",").map(s => s.trim()).filter(Boolean).some(pat => {
    if (pat.includes("*")) return new RegExp("^" + pat.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$").test(ip);
    return pat === ip;
  });
}

function localYmd(ms) {
  const d = new Date(ms + TZ_OFFSET_MIN * 60000);
  return d.toISOString().slice(0, 10);
}

/* ---------------- 驗證 Firebase 登入憑證 ---------------- */
let JWKS = null, JWKS_AT = 0;
async function verifyIdToken(tok) {
  const parts = (tok || "").split(".");
  if (parts.length !== 3) return null;
  const header = JSON.parse(b64urlText(parts[0]));
  const payload = JSON.parse(b64urlText(parts[1]));
  const nowS = Math.floor(Date.now() / 1000);
  if (header.alg !== "RS256") return null;
  if (payload.aud !== PROJECT_ID || payload.iss !== `https://securetoken.google.com/${PROJECT_ID}`) return null;
  if (!payload.sub || payload.exp < nowS - 60 || payload.iat > nowS + 300) return null;
  if (!JWKS || Date.now() - JWKS_AT > 3600e3) {
    const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
    JWKS = (await r.json()).keys; JWKS_AT = Date.now();
  }
  const jwk = JWKS.find(k => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1]));
  return ok ? payload.sub : null;
}

/* ---------------- 服務帳戶 → Google 存取權杖 ---------------- */
let SVC = null;
async function serviceToken(env) {
  if (SVC && SVC.exp > Date.now() + 60e3) return SVC.token;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const nowS = Math.floor(Date.now() / 1000);
  const enc = o => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token", iat: nowS, exp: nowS + 3600,
  });
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + unsigned + "." + b64url(new Uint8Array(sig)),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("service token: " + JSON.stringify(j).slice(0, 200));
  SVC = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return SVC.token;
}

/* ---------------- Firestore REST ---------------- */
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/`;
async function getDoc(token, path) {
  const r = await fetch(FS + path, { headers: { Authorization: "Bearer " + token } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`get ${path}: ${r.status}`);
  return r.json();
}
async function patchDoc(token, path, fields) {
  const mask = Object.keys(fields).map(f => "updateMask.fieldPaths=" + encodeURIComponent(f)).join("&");
  const r = await fetch(FS + path + "?" + mask, {
    method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!r.ok) throw new Error(`patch ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
}

/* ---------------- base64url ---------------- */
function b64url(bytes) {
  let s = ""; bytes.forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
function b64urlText(s) { return new TextDecoder().decode(b64urlBytes(s)); }
