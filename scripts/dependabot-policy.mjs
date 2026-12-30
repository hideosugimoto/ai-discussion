// What the Dependabot sweep may do with one pull request. Pure functions only;
// scripts/dependabot-sweep.mjs does the I/O.
//
// main is production: Cloudflare Pages deploys every push. So the rule is
// "merge only what is plainly safe": a patch, or a minor at 1.x and above,
// whose checks all passed, that merges cleanly, and whose release has been
// public for a while. Everything else is "hold" (a human is told, once) or
// "wait" (look again next run).
//
// Why a minimum release age: a hijacked maintainer account publishes a
// malicious patch release, and such releases have so far been pulled within
// hours. Merging at once would ship one straight to users. Dependabot opens
// security PRs for the first fixed version, which is usually not brand new,
// so the delay rarely costs anything.

export const DEFAULT_MIN_RELEASE_AGE_HOURS = 24;

// Dependabot titles: "chore(deps): bump x from 1.0.0 to 1.0.1", "Bump x from
// ... in /dir". Grouped updates ("bump the npm group ...") name no version.
const BUMP_TITLE = /\bbump (\S+) from (\S+) to (\S+?)(?:\s+in\s+\S+)?\s*$/i;

export function parseBumpTitle(title) {
  const m = String(title ?? "").match(BUMP_TITLE);
  if (!m || m[1].toLowerCase() === "the") return null;
  return { name: m[1], from: m[2], to: m[3] };
}

function parseVersion(v) {
  const m = String(v).match(/^(\d+)\.(\d+)\.(\d+)$/);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

// semver: below 1.0 a minor may break, below 0.1 anything may.
export function classifyBump(from, to) {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (!a || !b) return { kind: "unsupported", reason: `版の形式を判定できません（${from} → ${to}）` };
  const cmp = b.major - a.major || b.minor - a.minor || b.patch - a.patch;
  if (cmp <= 0) return { kind: "unsupported", reason: `版が上がっていません（${from} → ${to}）` };
  if (b.major !== a.major) return { kind: "major", reason: "メジャー更新です" };
  if (a.major === 0 && (b.minor !== a.minor || a.minor === 0)) {
    return { kind: "major", reason: "1.0 未満の破壊的になりうる更新です（メジャー扱い）" };
  }
  if (b.minor !== a.minor) return { kind: "minor", reason: "マイナー更新です" };
  return { kind: "patch", reason: "パッチ更新です" };
}

const DONE_OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function checkState(c) {
  if (c.__typename === "StatusContext") {
    if (c.state === "SUCCESS") return "success";
    if (c.state === "PENDING" || c.state === "EXPECTED") return "pending";
    return "failure";
  }
  if (c.status !== "COMPLETED") return "pending";
  return DONE_OK.has(c.conclusion) ? "success" : "failure";
}

// "test" is ci.yml's job: tests, build, SRI and Functions checks. Until it has
// reported there is nothing to trust, however many other checks are green.
export function summarizeChecks(rollup) {
  const checks = rollup ?? [];
  const states = checks.map(checkState);
  if (states.includes("failure")) return "failure";
  if (states.includes("pending")) return "pending";
  const test = checks.find((c) => c.__typename !== "StatusContext" && c.name === "test");
  return test ? "success" : "pending";
}

// A major bump can move dozens of lock entries; Slack needs the first few.
function summarize(items, max = 5) {
  const head = items.slice(0, max).join(" / ");
  return items.length > max ? `${head} ほか ${items.length - max} 件` : head;
}

const LOCK_HINT =
  "lock の再生成で直ることがあります: git switch --detach origin/<branch> → git merge origin/main → npm install --package-lock-only --ignore-scripts";

export function decide(pr, { releasedAt, now, minAgeHours = DEFAULT_MIN_RELEASE_AGE_HOURS, lockReport }) {
  if (!String(pr.headRefName ?? "").startsWith("dependabot/npm_and_yarn/")) {
    return { action: "hold", code: "ecosystem", reason: "npm 以外の更新は自動マージの対象外です" };
  }
  const bump = parseBumpTitle(pr.title);
  if (!bump) return { action: "hold", code: "title", reason: "タイトルから版を読めません（グループ更新など）" };
  const kind = classifyBump(bump.from, bump.to);
  if (kind.kind !== "patch" && kind.kind !== "minor") {
    return { action: "hold", code: kind.kind, reason: `${kind.reason}。変更内容を確認してからマージしてください` };
  }

  const checks = summarizeChecks(pr.statusCheckRollup);
  if (checks === "failure") return { action: "hold", code: "checks-failed", reason: `CI が失敗しています。${LOCK_HINT}` };
  if (checks === "pending") return { action: "wait", code: "checks-pending", reason: "CI の完了待ち" };

  if (pr.mergeStateStatus === "DIRTY") {
    return { action: "hold", code: "conflict", reason: "main と衝突しています。PR に `@dependabot rebase` とコメントしてください" };
  }
  if (pr.mergeStateStatus !== "CLEAN") {
    return { action: "wait", code: "merge-state", reason: `マージ可否が未確定（${pr.mergeStateStatus}）` };
  }

  // The title names one package; the lock may move many. Every one of them is
  // what ships, so every one is checked (lockChanges / evaluateLockChanges).
  if (!lockReport) return { action: "hold", code: "lock", reason: "package-lock.json の差分を検査できていません" };
  if (lockReport.hold.length > 0) {
    return { action: "hold", code: "lock", reason: `lock の検査で保留: ${summarize(lockReport.hold)}` };
  }

  const released = releasedAt ? new Date(releasedAt) : null;
  if (!released || Number.isNaN(released.getTime())) {
    return { action: "hold", code: "release-time", reason: `${bump.name}@${bump.to} の公開日時を npm から取得できません` };
  }
  const ageHours = (now.getTime() - released.getTime()) / 3_600_000;
  if (ageHours < minAgeHours) {
    return {
      action: "wait",
      code: "release-age",
      reason: `公開から ${Math.floor(ageHours)} 時間。${minAgeHours} 時間経ってからマージします`,
    };
  }
  if (lockReport.wait.length > 0) {
    return { action: "wait", code: "lock-age", reason: `lock 内の新しい版の経過待ち: ${summarize(lockReport.wait)}` };
  }
  return { action: "merge", code: kind.kind, reason: kind.reason, bump };
}

const ALLOWED_FILES = new Set(["package.json", "package-lock.json"]);

// A security bump touches the manifest and the lock, nothing else.
export function changedFilesIssue(paths) {
  if (!paths || paths.length === 0) return "変更ファイルの一覧を取得できません";
  const others = paths.filter((p) => !ALLOWED_FILES.has(p));
  return others.length > 0 ? `package.json / package-lock.json 以外も変更されています: ${others.join(", ")}` : null;
}

export const MAX_LOCK_CHANGES = 40;
const NPM_REGISTRY = "https://registry.npmjs.org/";

function lockName(path, entry) {
  if (entry.name) return entry.name;
  const i = path.lastIndexOf("node_modules/");
  return i === -1 ? path : path.slice(i + "node_modules/".length);
}

// Entries added or changed between two lockfileVersion 2/3 locks. A changed
// `resolved` with the same version counts: it is a different tarball.
export function lockChanges(baseLock, headLock) {
  const before = baseLock?.packages ?? {};
  const after = headLock?.packages ?? {};
  const changes = [];
  for (const [path, h] of Object.entries(after)) {
    if (path === "") continue;
    const b = before[path];
    if (b && b.version === h.version && b.resolved === h.resolved && Boolean(b.link) === Boolean(h.link)) continue;
    changes.push({
      path,
      name: lockName(path, h),
      from: b?.version ?? null,
      to: h.version,
      resolved: h.resolved,
      link: Boolean(h.link),
    });
  }
  return changes;
}

// `times` maps "name@version" to its npm publish time (or nothing if unknown).
export function evaluateLockChanges(changes, times, now, minAgeHours) {
  if (changes.length > MAX_LOCK_CHANGES) {
    return { hold: [`lock の変更が ${changes.length} 件あり、上限 ${MAX_LOCK_CHANGES} 件を超えています`], wait: [] };
  }
  const hold = [];
  const wait = [];
  for (const c of changes) {
    const id = `${c.name}@${c.to}`;
    if (c.link || !c.resolved) {
      hold.push(`${id} は取得元がありません（リンク等）`);
      continue;
    }
    if (!c.resolved.startsWith(NPM_REGISTRY)) {
      hold.push(`${id} の取得元が npm レジストリ以外です（${c.resolved}）`);
      continue;
    }
    if (c.from) {
      const k = classifyBump(c.from, c.to);
      if (k.kind !== "patch" && k.kind !== "minor") {
        hold.push(`${c.name} ${c.from} → ${c.to}: ${k.reason}`);
        continue;
      }
    }
    const t = times[id] ? new Date(times[id]) : null;
    if (!t || Number.isNaN(t.getTime())) {
      hold.push(`${id} の公開日時を取得できません`);
      continue;
    }
    const age = (now.getTime() - t.getTime()) / 3_600_000;
    if (age < minAgeHours) wait.push(`${id}（公開から ${Math.floor(age)} 時間）`);
  }
  return { hold, wait };
}

export function holdMarker(sha, code) {
  return `<!-- dependabot-sweep:hold:${code}:${sha} -->`;
}

export function alreadyNotified(pr, sha, code) {
  const marker = holdMarker(sha, code);
  return (pr.comments ?? []).some((c) => String(c.body ?? "").includes(marker));
}

// A hold is announced once per head commit. #48 then sat for nine days, so the
// daily run repeats every PR that is still open after a day.
export function stalePrs(prs, now, graceHours) {
  return prs.filter((p) => (now.getTime() - new Date(p.createdAt).getTime()) / 3_600_000 >= graceHours);
}

// An alert with no open PR means Dependabot could not open one (no fixed
// version yet, or the lock would not resolve). Give it a day first.
export function alertsWithoutPr(alerts, prs, now, graceHours) {
  const covered = new Set(prs.map((p) => parseBumpTitle(p.title)?.name).filter(Boolean));
  return alerts.filter((a) => {
    const name = a.dependency?.package?.name;
    const age = (now.getTime() - new Date(a.created_at).getTime()) / 3_600_000;
    return name && !covered.has(name) && age >= graceHours;
  });
}
