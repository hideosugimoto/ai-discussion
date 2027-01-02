// What the weekly health check considers broken. Pure functions only;
// scripts/health-check.mjs does the I/O.
//
// Why this exists: GitHub disables every scheduled workflow in a public
// repository after 60 days without repository activity, and documents no
// warning before or after. This repository went 42 days without a commit
// (2026-10-25 -> 2026-12-06). When that happens the Dependabot sweep, the
// model update and the key canary all stop, silently. A dead Slack webhook is
// just as silent, because a failed notification never fails a run.

// Scheduled workflows and how stale their last scheduled run may be. The
// margins absorb GitHub's schedule delays and the odd dropped run.
//
// dependabot-sweep: measured 2026-12-30 14:33 UTC to 2027-01-02 06:50 UTC,
// the hourly cron fired 13 times, 0.9 to 9.0 h apart (mostly 5-6 h). 12 h
// is the longest observed gap plus margin; 3 h would have alarmed most days.
export const SCHEDULED = [
  { path: ".github/workflows/dependabot-sweep.yml", label: "Dependabot 自動処理（毎時）", maxAgeHours: 12 },
  { path: ".github/workflows/key-canary.yml", label: "API キー死活監視（毎日）", maxAgeHours: 30 },
  { path: ".github/workflows/model-autoupdate.yml", label: "モデル自動更新（毎週月曜）", maxAgeHours: 7 * 24 + 6 },
];

// keepalive runs on the 1st of each month; 40 days allows one late run.
export const KEEPALIVE_MAX_DAYS = 40;

const STATE_TEXT = {
  disabled_inactivity: "60日間アクティビティが無かったため GitHub に無効化されています",
  disabled_manually: "手動で無効化されています（意図したものか確認してください）",
  disabled_fork: "fork のため無効化されています",
};

export function workflowProblems(workflows) {
  const problems = [];
  for (const w of workflows) {
    if (w.state === "active") continue;
    problems.push({
      text: `${w.path}: ${STATE_TEXT[w.state] ?? `状態が ${w.state} です`}`,
      // Only GitHub's own disable is undone; a human's is reported.
      reenable: w.state === "disabled_inactivity" ? w.id : undefined,
    });
  }
  const listed = new Set(workflows.map((w) => w.path));
  for (const s of SCHEDULED) {
    if (!listed.has(s.path)) problems.push({ text: `${s.path}: ワークフローが見つかりません（${s.label}）` });
  }
  return problems;
}

export function runProblems(schedule, lastRun, now) {
  if (!lastRun) return [`${schedule.label}: スケジュール実行が一度も記録されていません`];
  const problems = [];
  const ageHours = (now.getTime() - new Date(lastRun.created_at).getTime()) / 3_600_000;
  if (!(ageHours <= schedule.maxAgeHours)) {
    problems.push(`${schedule.label}: 最後のスケジュール実行から ${Math.floor(ageHours)} 時間経っています（上限 ${schedule.maxAgeHours} 時間）`);
  }
  if (lastRun.status === "completed" && lastRun.conclusion !== "success") {
    problems.push(`${schedule.label}: 最後のスケジュール実行が ${lastRun.conclusion} で終わっています`);
  }
  return problems;
}

export function keepaliveProblem(stamp, now) {
  const t = stamp ? new Date(String(stamp).trim()) : null;
  if (!t || Number.isNaN(t.getTime())) return ".github/keepalive の日時を読めません（生存コミットが動いていない可能性）";
  const days = Math.floor((now.getTime() - t.getTime()) / 86_400_000);
  return days > KEEPALIVE_MAX_DAYS ? `最後の生存コミットから ${days}日経っています（上限 ${KEEPALIVE_MAX_DAYS}日）` : null;
}

// Slack's documented webhook errors (docs.slack.dev, "Handling errors").
const DEAD_BODIES = new Set([
  "no_service",
  "no_active_hooks",
  "invalid_token",
  "team_disabled",
  "channel_not_found",
  "channel_is_archived",
  "action_prohibited",
  "posting_to_general_channel_denied",
  "no_team",
  "no_service_id",
]);

// The probe sends `{}`, which cannot post anything. Measured on 2026-12-30:
// the live webhook answered 400 invalid_payload, and a made-up hook answered
// 404 no_team whatever the payload, so Slack rejects a bad hook before it
// looks at the payload. A payload error therefore means the hook is good.
// (The docs name no_text for a missing text; it was not what came back.)
// Anything that is neither a payload error nor a documented "dead" answer is
// reported as unknown rather than guessed.
const ALIVE_BODIES = new Set(["invalid_payload", "no_text"]);

export function classifySlackProbe(r) {
  if (r.unset) return { state: "dead", text: "SLACK_WEBHOOK_URL が設定されていません" };
  if (r.error) return { state: "unknown", text: `Slack に接続できませんでした（${r.error}）` };
  const body = String(r.body ?? "").trim();
  if (r.status === 400 && ALIVE_BODIES.has(body)) return { state: "alive", text: "Slack webhook は有効です" };
  // Slack's error bodies are short snake_case tokens; anything else is not
  // echoed on any path.
  const token = /^[a-z_]{1,40}$/.test(body) ? body : "(本文は省略)";
  if (DEAD_BODIES.has(body) || r.status === 404 || r.status === 410) {
    return { state: "dead", text: `Slack webhook が無効です（HTTP ${r.status} ${token}）。Slack で作り直して Secret を更新してください` };
  }
  return { state: "unknown", text: `Slack webhook の応答を判定できません（HTTP ${r.status} ${token}）` };
}

// The issue and the run log are public, and the webhook URL is the secret. A
// fetch error message can contain the URL ("Failed to parse URL from ..."),
// so only a code or the error class is kept.
export function probeErrorLabel(e) {
  return String(e?.cause?.code ?? e?.name ?? "Error");
}

// The full URL, its path, and its last segment (the token) are each secret.
// Longest first, so the URL is not half-replaced by its own path.
export function redactSecret(text, secret) {
  let out = String(text);
  if (!secret) return out;
  const parts = [secret];
  try {
    const { pathname } = new URL(secret);
    const last = pathname.split("/").filter(Boolean).pop();
    if (pathname.length > 1) parts.push(pathname);
    if (last && last.length >= 4) parts.push(last);
  } catch {
    // not a URL: the whole value is all there is to remove
  }
  for (const p of parts) out = out.split(p).join("[REDACTED]");
  return out;
}
