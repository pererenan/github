// GitHub Radar notifier — runs in GitHub Actions every 30 min.
// Pings Telegram for: new repos matching your keywords, new repos/releases
// from followed users (instant), and a daily digest of their commit activity.
// Save in your repo at: scripts/notify.mjs
import fs from "fs";

const TOKEN = process.env.GITHUB_TOKEN;
const TG = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
if (!TG || !CHAT) { console.error("Missing TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID secrets"); process.exit(1); }

const cfg = JSON.parse(fs.readFileSync("watch-config.json", "utf8"));
const STATE_FILE = "state/state.json";
let state = { notified: [], lastDigestDate: "" };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }; } catch {}
const notified = new Set(state.notified);

const gh = async (path) => {
  const r = await fetch("https://api.github.com" + path, { headers: {
    "Accept": "application/vnd.github+json",
    "Authorization": "Bearer " + TOKEN,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ghradar-notify" } });
  if (!r.ok) throw new Error("GitHub " + r.status + " on " + path);
  return r.json();
};
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
async function send(text) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }) });
  if (!r.ok) console.error("Telegram error", r.status, await r.text());
}

const now = new Date();
// 40-min lookback = 30-min cron + buffer for delayed runs; dedupe set prevents repeats
const since = new Date(now.getTime() - 40 * 60 * 1000);
const sinceIso = since.toISOString().slice(0, 19) + "+00:00";
const messages = [];

// ---- 1) New repos matching keywords ----
const found = new Map();
for (const kw of (cfg.keywords || []).slice(0, 10)) {
  try {
    const q = encodeURIComponent(`"${kw}" in:name,description,topics created:>${sinceIso}`);
    const j = await gh(`/search/repositories?q=${q}&sort=stars&order=desc&per_page=10`);
    for (const it of j.items || []) {
      if (!found.has(it.full_name)) found.set(it.full_name, { repo: it, kws: [] });
      found.get(it.full_name).kws.push(kw);
    }
  } catch (e) { console.error("keyword", kw, e.message); }
}
for (const { repo, kws } of found.values()) {
  const id = "kw:" + repo.full_name;
  if (notified.has(id)) continue;
  notified.add(id);
  messages.push(`🆕 <b>${esc(repo.full_name)}</b>\n${esc(repo.description || "(no description)")}\n⭐ ${repo.stargazers_count} · matched: <i>${esc(kws.join(", "))}</i>\n${repo.html_url}`);
}

// ---- 2) Followed users: new repos & releases (instant) ----
for (const user of (cfg.follow || []).slice(0, 20)) {
  try {
    const ev = await gh(`/users/${encodeURIComponent(user)}/events/public?per_page=30`);
    for (const e of ev) {
      if (new Date(e.created_at) < since) continue;
      if (e.type === "CreateEvent" && e.payload?.ref_type === "repository") {
        const id = "cr:" + e.repo.name;
        if (notified.has(id)) continue;
        notified.add(id);
        messages.push(`👤 <b>${esc(user)}</b> created a new repo:\n<b>${esc(e.repo.name)}</b>\nhttps://github.com/${e.repo.name}`);
      }
      if (e.type === "ReleaseEvent" && e.payload?.action === "published") {
        const id = "rel:" + e.repo.name + "#" + (e.payload.release?.tag_name || "");
        if (notified.has(id)) continue;
        notified.add(id);
        messages.push(`🚀 <b>${esc(user)}</b> published <b>${esc(e.payload.release?.tag_name || "a release")}</b> of ${esc(e.repo.name)}\nhttps://github.com/${e.repo.name}/releases`);
      }
    }
  } catch (e) { console.error("follow", user, e.message); }
}

// ---- 3) Daily digest of commit pushes from followed users ----
const digestHour = cfg.digestHourUTC ?? 23; // 23 UTC = 6 AM GMT+7
const today = now.toISOString().slice(0, 10);
if (now.getUTCHours() === digestHour && state.lastDigestDate !== today && (cfg.follow || []).length) {
  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000);
  const lines = [];
  for (const user of cfg.follow.slice(0, 20)) {
    try {
      const ev = await gh(`/users/${encodeURIComponent(user)}/events/public?per_page=100`);
      const pushes = ev.filter(e => e.type === "PushEvent" && new Date(e.created_at) >= dayAgo);
      if (pushes.length) {
        const repos = [...new Set(pushes.map(e => e.repo.name))];
        const commits = pushes.reduce((n, e) => n + (e.payload?.size || 0), 0);
        lines.push(`👤 <b>${esc(user)}</b> — ${commits} commit${commits === 1 ? "" : "s"} to ${repos.map(esc).join(", ")}`);
      }
    } catch (e) { console.error("digest", user, e.message); }
  }
  if (lines.length) messages.push(`📋 <b>Daily activity digest</b>\n${lines.join("\n")}`);
  state.lastDigestDate = today;
}

// ---- 4) Twice-daily 12-hour report (default 00:00 & 12:00 UTC = 7AM & 7PM GMT+7) ----
const reportHours = cfg.reportHoursUTC ?? [0, 12];
const hourKey = today + "@" + now.getUTCHours();
if (reportHours.includes(now.getUTCHours()) && state.lastReportKey !== hourKey) {
  try {
    const sinceR = new Date(now.getTime() - 12 * 3600 * 1000).toISOString().slice(0, 19) + "+00:00";
    const q = encodeURIComponent(`created:>${sinceR}`);
    const j = await gh(`/search/repositories?q=${q}&sort=stars&order=desc&per_page=10`);
    const total = j.total_count || 0;
    const localLabel = now.getUTCHours() === (reportHours[0] ?? 0) ? "Morning" : "Evening";
    const lines = (j.items || []).map((it, i) =>
      `${i + 1}. <b>${esc(it.full_name)}</b> ⭐${it.stargazers_count}${it.language ? " · " + esc(it.language) : ""}${it.description ? "\n   " + esc(it.description.slice(0, 100)) : ""}\n   ${it.html_url}`);
    messages.push(`📊 <b>${localLabel} report — last 12 hours</b>\n${total.toLocaleString()} new repos created on GitHub.\nTop 10 by stars:\n\n${lines.join("\n\n")}`);
  } catch (e) { console.error("report", e.message); }
  state.lastReportKey = hourKey;
}

// ---- send & persist ----
for (const m of messages) await send(m);
state.notified = [...notified].slice(-500);
fs.mkdirSync("state", { recursive: true });
fs.writeFileSync(STATE_FILE, JSON.stringify(state));
console.log("Done. Messages sent:", messages.length);
