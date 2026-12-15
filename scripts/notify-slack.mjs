#!/usr/bin/env node
// One Slack message from a workflow step, via an incoming webhook.
//
// Why this exists: the repository owner does not watch this repository
// (`gh api user/subscriptions` listed one repo, and it is not this one), so
// GitHub's default "participating and @mentions" setting sends nothing at all
// for a pull request opened by github-actions[bot]. The 2026-12-14 run failed
// and the 2026-12-15 PR waited, and neither reached anyone. An @mention and an
// assignee fix the GitHub side; this is the push that does not depend on
// anybody reading GitHub mail.
//
// Two rules it must obey:
//   - An unset SLACK_WEBHOOK_URL is NOT an error. The pipeline has to work
//     before the secret exists, and the secret is not available to forks.
//   - A failed notification must never fail the run and strand a merge. It
//     prints a GitHub ::error:: annotation, which shows up in the run summary,
//     and exits 0.
//
// Usage: SLACK_WEBHOOK_URL=... node scripts/notify-slack.mjs <title> [line...]
//        The last argument may be a bare URL; Slack links it by itself.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Slack's mrkdwn reserves these three. Everything this script sends is written
// by the workflow, not by a vendor page, but model ids and prices pass through
// it and `<` in a message silently eats the rest of the line.
function escapeMrkdwn(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Exported for the tests: the formatting is the only part with any logic in it.
export function buildPayload(title, lines) {
  const head = `*${escapeMrkdwn(title)}*`;
  const body = lines.filter((l) => l !== undefined && l !== null && l !== "").map(escapeMrkdwn);
  return { text: [head, ...body].join("\n") };
}

export async function notify(webhookUrl, title, lines, fetchImpl = fetch) {
  if (!webhookUrl) {
    console.log("[notify-slack] SLACK_WEBHOOK_URL is not set — skipping");
    return { sent: false, reason: "no-webhook" };
  }
  let res;
  try {
    res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload(title, lines)),
    });
  } catch (e) {
    console.log(`::error::[notify-slack] could not reach Slack: ${e.message}`);
    return { sent: false, reason: "network" };
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.log(`::error::[notify-slack] Slack returned ${res.status}: ${detail.slice(0, 200)}`);
    return { sent: false, reason: `http-${res.status}` };
  }
  console.log("[notify-slack] sent");
  return { sent: true };
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const [title, ...lines] = process.argv.slice(2);
  if (!title) {
    console.log("::error::[notify-slack] no title given");
    process.exit(0);
  }
  // Always exit 0: see the header. A notification is not a gate.
  await notify(process.env.SLACK_WEBHOOK_URL, title, lines);
  process.exit(0);
}
