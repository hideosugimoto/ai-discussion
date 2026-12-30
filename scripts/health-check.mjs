#!/usr/bin/env node
// Weekly health check of the unattended machinery. Decisions live in
// health-policy.mjs; this file does the I/O.
//
// Reports through a GitHub issue with an @mention (that reaches the owner by
// mail even when Slack is dead) and, when the webhook is alive, Slack. Exits 1
// on any problem so GitHub's own failed-run notification fires as well.
//
// Env: GITHUB_REPOSITORY, GH_TOKEN, OWNER, RUN_URL, SLACK_WEBHOOK_URL,
//      DRY_RUN=true to print instead of acting.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notify } from "./notify-slack.mjs";
import {
  SCHEDULED,
  classifySlackProbe,
  keepaliveProblem,
  probeErrorLabel,
  redactSecret,
  runProblems,
  workflowProblems,
} from "./health-policy.mjs";

const REPO = process.env.GITHUB_REPOSITORY;
if (!REPO) throw new Error("GITHUB_REPOSITORY is not set");
const REPO_NAME = REPO.split("/")[1];
const OWNER = process.env.OWNER || REPO.split("/")[0];
const RUN_URL = process.env.RUN_URL ?? "";
const DRY_RUN = process.env.DRY_RUN === "true";
const LABEL = "health";
const KEEPALIVE_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "../.github/keepalive");

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const ghJson = (args) => JSON.parse(gh(args));

function checkWorkflows() {
  const { workflows } = ghJson(["api", `repos/${REPO}/actions/workflows?per_page=100`]);
  return workflowProblems(workflows).map((p) => {
    if (p.reenable === undefined) return p.text;
    if (DRY_RUN) return `${p.text} → （dry run のため再有効化していません）`;
    try {
      gh(["api", "-X", "PUT", `repos/${REPO}/actions/workflows/${p.reenable}/enable`]);
      return `${p.text} → 再有効化しました。止まっていた間の処理は行われていません`;
    } catch (e) {
      return `${p.text} → 再有効化に失敗しました（${String(e.stderr || e.message).trim().slice(0, 120)}）。Actions タブから手動で有効化してください`;
    }
  });
}

function checkRuns(now) {
  return SCHEDULED.flatMap((s) => {
    const file = s.path.split("/").pop();
    const { workflow_runs: runs } = ghJson(["api", `repos/${REPO}/actions/workflows/${file}/runs?event=schedule&per_page=1`]);
    return runProblems(s, runs[0] ?? null, now);
  });
}

function checkKeepalive(now) {
  let stamp = null;
  try {
    stamp = readFileSync(KEEPALIVE_FILE, "utf8");
  } catch {
    stamp = null;
  }
  const p = keepaliveProblem(stamp, now);
  return p ? [p] : [];
}

// A payload without text: a live webhook refuses it with no_text.
async function probeSlack() {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) return classifySlackProbe({ unset: true });
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    return classifySlackProbe({ status: res.status, body: await res.text() });
  } catch (e) {
    return classifySlackProbe({ error: probeErrorLabel(e) });
  }
}

const openIssue = () => ghJson(["issue", "list", "--repo", REPO, "--label", LABEL, "--state", "open", "--json", "number"])[0]?.number;

function reportOnIssue(problems) {
  const today = new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  const body = [
    `@${OWNER} 無人で動く仕組みに異常があります（${today} JST）。`,
    "",
    ...problems.map((p) => `- ${p}`),
    "",
    `ラン: ${RUN_URL}`,
    "",
    "次回の健康診断で異常がなくなれば、この Issue は自動で閉じます。",
  ].join("\n");
  const existing = openIssue();
  if (existing) {
    gh(["issue", "comment", String(existing), "--repo", REPO, "--body", body]);
    return;
  }
  try {
    gh(["label", "create", LABEL, "--repo", REPO, "--color", "D93F0B", "--description", "Unattended machinery needs attention"]);
  } catch {
    // already exists
  }
  gh(["issue", "create", "--repo", REPO, "--title", "🩺 自動処理の健康診断で異常を検出", "--label", LABEL, "--assignee", OWNER, "--body", body]);
}

async function main() {
  const now = new Date();
  const slack = await probeSlack();
  const found = [...checkWorkflows(), ...checkRuns(now), ...checkKeepalive(now)];
  if (slack.state !== "alive") found.push(slack.text);
  // Defence in depth: nothing below reaches the log, the issue or Slack
  // without the webhook URL removed.
  const problems = found.map((p) => redactSecret(p, process.env.SLACK_WEBHOOK_URL));
  console.log(`[health] slack: ${slack.state} — ${redactSecret(slack.text, process.env.SLACK_WEBHOOK_URL)}`);
  console.log(`[health] ${problems.length} problem(s)${DRY_RUN ? " — dry run" : ""}`);
  for (const p of problems) console.log(`  - ${p}`);

  if (problems.length === 0) {
    const existing = DRY_RUN ? undefined : openIssue();
    if (existing) gh(["issue", "close", String(existing), "--repo", REPO, "--comment", `健康診断で異常がなくなったのでクローズします: ${RUN_URL}`]);
    return;
  }
  if (DRY_RUN) return;
  reportOnIssue(problems);
  if (slack.state === "alive") {
    await notify(process.env.SLACK_WEBHOOK_URL, `🩺 ${REPO_NAME}｜自動処理の健康診断：異常あり（要対応）`, [
      ...problems,
      `ラン: ${RUN_URL}`,
    ]);
  }
  console.log("::error::health check found problems — see the health issue");
  process.exitCode = 1;
}

await main();
