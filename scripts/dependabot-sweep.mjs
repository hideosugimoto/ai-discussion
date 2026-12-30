#!/usr/bin/env node
// The I/O half of the Dependabot sweep. Decisions live in dependabot-policy.mjs.
//
//   node scripts/dependabot-sweep.mjs prs     merge what is safe, announce holds
//   node scripts/dependabot-sweep.mjs daily   remind about anything still open
//
// Env: GITHUB_REPOSITORY (owner/name), GH_TOKEN, OWNER, SLACK_WEBHOOK_URL,
//      RUN_URL, DRY_RUN=true to only print what it would do,
//      MIN_RELEASE_AGE_HOURS (default 24).
//
// Imports nothing from node_modules on purpose: the workflow runs this with a
// write token and never installs dependencies, so no package code — including
// the one being bumped — executes next to that token.

import { execFileSync } from "node:child_process";
import { notify } from "./notify-slack.mjs";
import {
  DEFAULT_MIN_RELEASE_AGE_HOURS,
  MAX_LOCK_CHANGES,
  alertsWithoutPr,
  changedFilesIssue,
  evaluateLockChanges,
  lockChanges,
  alreadyNotified,
  decide,
  holdMarker,
  parseBumpTitle,
  stalePrs,
} from "./dependabot-policy.mjs";

const GRACE_HOURS = 24;
const PR_FIELDS = "number,title,url,createdAt,headRefName,headRefOid,baseRefOid,files,mergeStateStatus,statusCheckRollup,comments";

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

const REPO = env("GITHUB_REPOSITORY");
const REPO_NAME = REPO.split("/")[1];
const OWNER = process.env.OWNER || REPO.split("/")[0];
const RUN_URL = process.env.RUN_URL ?? "";
const DRY_RUN = process.env.DRY_RUN === "true";
const MIN_AGE = Number(process.env.MIN_RELEASE_AGE_HOURS || DEFAULT_MIN_RELEASE_AGE_HOURS);

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

const ghJson = (args) => JSON.parse(gh(args));

function listOpenPrs() {
  return ghJson(["pr", "list", "--repo", REPO, "--author", "app/dependabot", "--state", "open", "--limit", "100", "--json", "number"]);
}

// `pr list` may report mergeStateStatus as UNKNOWN until GitHub is asked for
// that one PR; `pr view` asks.
const viewPr = (number) => ghJson(["pr", "view", String(number), "--repo", REPO, "--json", PR_FIELDS]);

// The full packument carries `time`; the abbreviated one does not. Cached per
// package for the run: a lock change can name the same package twice.
const timeCache = new Map();
async function publishTimes(name) {
  if (!timeCache.has(name)) {
    timeCache.set(
      name,
      (async () => {
        try {
          const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}`, {
            headers: { accept: "application/json" },
          });
          return res.ok ? ((await res.json()).time ?? {}) : {};
        } catch {
          return {};
        }
      })(),
    );
  }
  return timeCache.get(name);
}

const releasedAt = async (name, version) => (await publishTimes(name))[version] ?? null;

// Raw media type: the JSON form of the contents API stops at 1 MB.
function lockAt(sha) {
  return JSON.parse(
    gh(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${REPO}/contents/package-lock.json?ref=${sha}`]),
  );
}

// Everything that would ship, not only the package the title names.
async function inspectLock(pr) {
  const filesIssue = changedFilesIssue((pr.files ?? []).map((f) => f.path));
  if (filesIssue) return { hold: [filesIssue], wait: [] };
  const changes = lockChanges(lockAt(pr.baseRefOid), lockAt(pr.headRefOid));
  if (changes.length > MAX_LOCK_CHANGES) return evaluateLockChanges(changes, {}, new Date(), MIN_AGE);
  const times = {};
  for (const c of changes) times[`${c.name}@${c.to}`] = await releasedAt(c.name, c.to);
  return evaluateLockChanges(changes, times, new Date(), MIN_AGE);
}

const slack = (title, lines) => notify(process.env.SLACK_WEBHOOK_URL, title, lines);

async function mergePr(pr, d) {
  const { name, from, to } = d.bump;
  gh(["pr", "merge", String(pr.number), "--repo", REPO, "--squash", "--delete-branch", "--match-head-commit", pr.headRefOid]);
  gh(["pr", "comment", String(pr.number), "--repo", REPO, "--body", `自動マージしました（${d.reason}・CI 通過・lock 内の全変更が npm 由来で公開から ${MIN_AGE} 時間以上）。\n\nラン: ${RUN_URL}`]);
  await slack(`✅ ${REPO_NAME}｜依存の更新：自動マージしました（対応不要）`, [
    `${name} ${from} → ${to}（${d.reason}）`,
    "CI（テスト・ビルド・SRI・Functions）通過済み。main へのマージで本番に反映されます。",
    `PR: ${pr.url}`,
  ]);
}

async function announceHold(pr, d) {
  const body = `@${OWNER} 自動マージしませんでした: ${d.reason}\n\nラン: ${RUN_URL}\n\n${holdMarker(pr.headRefOid, d.code)}`;
  gh(["pr", "comment", String(pr.number), "--repo", REPO, "--body", body]);
  try {
    gh(["pr", "edit", String(pr.number), "--repo", REPO, "--add-assignee", OWNER]);
  } catch {
    console.log(`::warning::could not assign ${OWNER} to #${pr.number}`);
  }
  await slack(`🟡 ${REPO_NAME}｜依存の更新：自動マージしません（要対応）`, [
    `#${pr.number} ${pr.title}`,
    `理由: ${d.reason}`,
    `PR: ${pr.url}`,
  ]);
}

async function sweepPrs() {
  const numbers = listOpenPrs().map((p) => p.number);
  console.log(`[sweep] ${numbers.length} open Dependabot PR(s)${DRY_RUN ? " — dry run" : ""}`);
  let merged = false;
  for (const number of numbers) {
    const pr = viewPr(number);
    const bump = parseBumpTitle(pr.title);
    const released = bump ? await releasedAt(bump.name, bump.to) : null;
    const lockReport = await inspectLock(pr);
    const d = decide(pr, { releasedAt: released, now: new Date(), minAgeHours: MIN_AGE, lockReport });
    console.log(`[sweep] #${number} ${d.action} (${d.code}): ${d.reason}`);
    if (DRY_RUN) continue;
    if (d.action === "merge") {
      // One per run: every bump rewrites package-lock.json, so the next PR's
      // checks ran against a main that no longer exists. Dependabot rebases it
      // and the next run takes it.
      if (merged) {
        console.log(`[sweep] #${number} left for the next run (one merge per run)`);
        continue;
      }
      await mergePr(pr, d);
      merged = true;
    } else if (d.action === "hold" && !alreadyNotified(pr, pr.headRefOid, d.code)) {
      await announceHold(pr, d);
    }
  }
  // A merge made with GITHUB_TOKEN starts no workflow; ask for main's CI run
  // so the merged commit is checked and a failure reaches Slack.
  if (merged) gh(["workflow", "run", "ci.yml", "--repo", REPO, "--ref", "main"]);
}

async function dailyReminder() {
  const now = new Date();
  const prs = listOpenPrs().map((p) => viewPr(p.number));
  const alerts = ghJson(["api", `repos/${REPO}/dependabot/alerts?state=open&per_page=100`]);
  if (alerts.length === 100) console.log("::warning::100 open alerts returned; later pages were not read");
  const oldPrs = stalePrs(prs, now, GRACE_HOURS);
  const orphanAlerts = alertsWithoutPr(alerts, prs, now, GRACE_HOURS);
  console.log(`[daily] ${oldPrs.length} PR(s) open > ${GRACE_HOURS}h, ${orphanAlerts.length} alert(s) without a PR`);
  if (oldPrs.length === 0 && orphanAlerts.length === 0) return;
  const days = (iso) => Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000);
  const lines = [
    "やること: 下の PR／アラートを開いて、マージするか閉じるかを決めてください。",
    ...oldPrs.map((p) => `PR #${p.number}（${days(p.createdAt)}日経過）${p.title} ${p.url}`),
    ...orphanAlerts.map(
      (a) =>
        `アラート #${a.number}（${a.security_advisory?.severity ?? "?"}・${days(a.created_at)}日経過・修正 PR なし）${a.dependency.package.name}: ${a.security_advisory?.summary ?? ""} ${a.html_url}`,
    ),
  ];
  if (DRY_RUN) {
    console.log(lines.join("\n"));
    return;
  }
  await slack(`🟠 ${REPO_NAME}｜依存の脆弱性：未処理が残っています（要対応）`, lines);
}

const mode = process.argv[2];
if (mode === "prs") await sweepPrs();
else if (mode === "daily") await dailyReminder();
else throw new Error(`unknown mode: ${mode ?? "(none)"} — use "prs" or "daily"`);
