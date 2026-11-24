// Session Lifecycle & Warm Tab Manager for es0-KoreaMail_Handler v0.2.2
//
// Core Responsibilities:
// 1. Strict Space 0 / User-Space Protection: NEVER touches Space 0 or any space
//    with `createdBy === "user"`.
// 2. Warm Tab Reuse (~33ms): Finds kept agent space (`ownership === "user" && createdBy === "agent"`),
//    attaches via `claimTaskSpace(id)` + `adopt()`, and finishes turns with
//    `await task.finish({ keep: ["p1"] })` (enforcing at most ONE `finish()` per process).
// 3. Persistent Session Metadata (`session-state.json`, gitignored):
//    Tracks `status` ("ACTIVE" | "DISCONNECTED_BY_SERVER" | "USER_LOGGED_OUT"),
//    `spaceId`, `lastVerifiedAt`, `lastExtendedAt`, and `reason`.
// 4. Explicit-Only Logout (`?op=logout`): Calls `https://kmmbox.korea.kr/logout`,
//    closes the agent's kept `taskSpace` (`finish({ keep: [] })`), and records
//    `status: "USER_LOGGED_OUT"`.
//
// CLI Usage (via ego-browser nodejs — remember process.env is NOT inherited):
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/session_manager.mjs?op=verify')"
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/session_manager.mjs?op=extend')"
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/session_manager.mjs?op=logout')"
//   node ".../scripts/session_manager.mjs" --op read_state

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SESSION_STATE_SCHEMA = "korea-mail-session-state/0.2.0";
export const SESSION_RETENTION_NOTICE = "현재 코리아메일 로그인 세션 보유 중";
export const SERVER_DISCONNECTED_REASON =
  "서버 측 최대 세션 시간 경과 등으로 세션이 종료된 것으로 추정됨";
export const USER_LOGGED_OUT_REASON = "사용자의 명시적 로그아웃 지시에 따라 세션을 종료함";
export const DEFAULT_AGENT_SPACE_NAME = "es0-koreamail-handler";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_FILE = path.resolve(SCRIPT_DIR, "..", "session-state.json");

let finishCalledInProcess = false;

export function resetFinishGuardForTests() {
  finishCalledInProcess = false;
}

export function resolveStateFilePath(customPath) {
  const trimmed = String(customPath || "").trim();
  if (!trimmed) {
    return DEFAULT_STATE_FILE;
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`STATE_FILE_ERROR: stateFile must be an absolute path (got '${trimmed}').`);
  }
  return path.normalize(trimmed);
}

export function resolveLockFilePath(customStatePath) {
  return `${resolveStateFilePath(customStatePath)}.lock`;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function readActiveForegroundLock(customStatePath, maxAgeMs = 120_000) {
  const lockPath = resolveLockFilePath(customStatePath);
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    const pid = Number.parseInt(String(parsed?.pid ?? ""), 10);
    const startedAt = Number(parsed?.startedAt ?? 0);
    const ageMs = Date.now() - startedAt;
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      pid !== process.pid &&
      startedAt > 0 &&
      ageMs >= -5_000 &&
      ageMs < maxAgeMs &&
      isPidAlive(pid)
    ) {
      return {
        active: true,
        pid,
        script: typeof parsed?.script === "string" ? parsed.script : "foreground",
        startedAt,
        lockPath,
      };
    }
  } catch {
    // Missing or stale lock file
  }
  return { active: false, pid: null, script: null, startedAt: null, lockPath };
}

export async function acquireForegroundLock(customStatePath, scriptName = "foreground") {
  const lockPath = resolveLockFilePath(customStatePath);
  const payload = {
    pid: process.pid,
    script: String(scriptName || "foreground"),
    startedAt: Date.now(),
  };
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify(payload) + "\n", "utf8");
  } catch {
    // Best-effort lock write
  }
  return { lockPath, pid: payload.pid };
}

export async function releaseForegroundLock(lockHandle) {
  if (!lockHandle?.lockPath) return;
  try {
    const raw = await fs.readFile(lockHandle.lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.pid === lockHandle.pid) {
      await fs.unlink(lockHandle.lockPath);
    }
  } catch {
    // Already removed or overwritten by newer process
  }
}

export async function readSessionState(customPath) {
  const filePath = resolveStateFilePath(customPath);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return {
        schema: SESSION_STATE_SCHEMA,
        status: parsed.status || "UNKNOWN",
        spaceId: Number.isInteger(parsed.spaceId) && parsed.spaceId > 0 ? parsed.spaceId : null,
        pageLabel: typeof parsed.pageLabel === "string" ? parsed.pageLabel : null,
        currentUrl: typeof parsed.currentUrl === "string" ? parsed.currentUrl : null,
        lastVerifiedAt: typeof parsed.lastVerifiedAt === "string" ? parsed.lastVerifiedAt : null,
        lastExtendedAt: typeof parsed.lastExtendedAt === "string" ? parsed.lastExtendedAt : null,
        reason: typeof parsed.reason === "string" ? parsed.reason : null,
        sessionRetentionNotice:
          parsed.status === "ACTIVE" ? SESSION_RETENTION_NOTICE : null,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    }
  } catch {
    // Missing or unreadable state file -> return clean default state
  }
  return {
    schema: SESSION_STATE_SCHEMA,
    status: "UNKNOWN",
    spaceId: null,
    pageLabel: null,
    currentUrl: null,
    lastVerifiedAt: null,
    lastExtendedAt: null,
    reason: null,
    sessionRetentionNotice: null,
    updatedAt: null,
  };
}

export async function writeSessionState(patch, customPath) {
  const filePath = resolveStateFilePath(customPath);
  const prev = await readSessionState(filePath);
  const nowIso = new Date().toISOString();
  const nextStatus = patch.status ?? prev.status ?? "UNKNOWN";

  const nextState = {
    schema: SESSION_STATE_SCHEMA,
    status: nextStatus,
    spaceId:
      patch.spaceId !== undefined
        ? patch.spaceId
        : nextStatus === "ACTIVE"
          ? prev.spaceId
          : null,
    pageLabel:
      patch.pageLabel !== undefined
        ? patch.pageLabel
        : nextStatus === "ACTIVE"
          ? prev.pageLabel
          : null,
    currentUrl: patch.currentUrl !== undefined ? patch.currentUrl : prev.currentUrl,
    lastVerifiedAt:
      patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : prev.lastVerifiedAt,
    lastExtendedAt:
      patch.lastExtendedAt !== undefined ? patch.lastExtendedAt : prev.lastExtendedAt,
    reason:
      patch.reason !== undefined
        ? patch.reason
        : nextStatus === "ACTIVE"
          ? null
          : prev.reason,
    sessionRetentionNotice: nextStatus === "ACTIVE" ? SESSION_RETENTION_NOTICE : null,
    updatedAt: patch.updatedAt || nowIso,
  };

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(nextState, null, 2) + "\n";
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmpPath, serialized, "utf8");
    await fs.rename(tmpPath, filePath);
  } catch {
    try {
      await fs.unlink(tmpPath);
    } catch {}
    await fs.writeFile(filePath, serialized, "utf8");
  }
  return nextState;
}

export function assertSafeAgentSpaceEntry(entry, requestedId = null) {
  if (!entry || typeof entry !== "object") {
    throw new Error(
      `SPACE_NOT_FOUND: TaskSpace ${requestedId ?? "(unknown)"} does not exist.`
    );
  }
  if (entry.id === 0) {
    throw new Error("Core Guardrail violation: refusing to access user-owned Space 0.");
  }
  if (entry.createdBy === "user") {
    throw new Error(
      `Core Guardrail violation: refusing to touch user-created TaskSpace ${entry.id}.`
    );
  }
}

export function validateRequestedSpaceId(spaceIdRaw) {
  if (spaceIdRaw === null || spaceIdRaw === undefined || String(spaceIdRaw).trim() === "") {
    return null;
  }
  const parsed = Number.parseInt(String(spaceIdRaw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid spaceId '${spaceIdRaw}': expected positive integer.`);
  }
  if (parsed === 0) {
    throw new Error("Core Guardrail violation: refusing to access user-owned Space 0.");
  }
  return parsed;
}

function isCustomSpaceScope(spaceName) {
  const trimmed = String(spaceName || "").trim();
  return (
    Boolean(trimmed) &&
    trimmed !== DEFAULT_AGENT_SPACE_NAME &&
    trimmed !== "korea-mail-handling" &&
    trimmed !== "es0-KoreaMail_Handler" &&
    trimmed !== "korea-mail-logout"
  );
}

function isAgentKoreaMailSpace(entry, targetSpaceName = DEFAULT_AGENT_SPACE_NAME) {
  if (!entry || entry.id === 0 || entry.createdBy !== "agent") {
    return false;
  }
  const name = String(entry.name || "");
  if (isCustomSpaceScope(targetSpaceName)) {
    const scope = String(targetSpaceName).trim();
    return name === scope || name.startsWith(`${scope}-`);
  }
  return (
    name === DEFAULT_AGENT_SPACE_NAME ||
    name === "es0-KoreaMail_Handler" ||
    name.startsWith("es0-koreamail") ||
    name.startsWith("korea-mail")
  );
}

export async function attachToExistingSpaceEntry(entry) {
  assertSafeAgentSpaceEntry(entry, entry.id);

  if (entry.ownership === "user") {
    // Space finished earlier with kept Pages (`finish({ keep: ["p1"] })`) has
    // `ownership === "user"` and `createdBy === "agent"`. Must claim before adopting!
    if (typeof globalThis.claimTaskSpace !== "function") {
      throw new Error("BROWSER_RUNTIME_ERROR: claimTaskSpace is unavailable in runtime.");
    }
    return globalThis.claimTaskSpace(entry.id);
  }
  if (entry.ownership === "agentDelegatedToUser") {
    if (typeof globalThis.takeOverTaskSpace !== "function") {
      throw new Error("BROWSER_RUNTIME_ERROR: takeOverTaskSpace is unavailable in runtime.");
    }
    return globalThis.takeOverTaskSpace(entry.id);
  }
  return globalThis.taskSpace(entry.id);
}

function scoreKoreaMailTabUrl(urlStr) {
  const u = String(urlStr || "");
  if (!u) return 0;
  if (/^https:\/\/kmmbox\.korea\.kr\/(?:mail|card)(?:\/|$|\?|#)/.test(u)) return 4;
  if (u.startsWith("https://kmmbox.korea.kr/") && !u.includes("/setting/")) return 3;
  if (u.startsWith("https://mail.korea.kr/")) return 2;
  if (u.includes("korea.kr")) return 1;
  return 0;
}

export async function resolveOrAdoptPrimaryPage(task) {
  if (typeof task.pages === "function") {
    const managed = await task.pages();
    if (Array.isArray(managed) && managed.length > 0) {
      let bestPage = managed[0];
      let bestScore = -1;
      for (const p of managed) {
        try {
          const u = await p.url();
          const score = scoreKoreaMailTabUrl(u);
          if (score > bestScore) {
            bestScore = score;
            bestPage = p;
          }
        } catch {}
      }
      return bestPage;
    }
  }

  if (typeof task.tabs === "function") {
    const tabs = await task.tabs();
    if (Array.isArray(tabs) && tabs.length > 0) {
      const scored = tabs
        .map((t, idx) => ({ t, idx, score: scoreKoreaMailTabUrl(t?.url) }))
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          const aActive = a.t?.active ? 1 : 0;
          const bActive = b.t?.active ? 1 : 0;
          if (bActive !== aActive) return bActive - aActive;
          return a.idx - b.idx;
        });
      const preferred = scored[0]?.t;
      if (preferred) {
        if (preferred.label) {
          return task.page(preferred.label);
        }
        if (typeof task.adopt === "function") {
          return task.adopt(preferred.page);
        }
      }
    } else if (typeof task.newPage === "function") {
      return task.newPage();
    }
  }

  return task.page("p1");
}

export async function discoverAgentSessionSpace({
  requestedSpaceId = null,
  stateFilePath = DEFAULT_STATE_FILE,
  preferSavedSpace = true,
  spaceName = DEFAULT_AGENT_SPACE_NAME,
} = {}) {
  const explicitId = validateRequestedSpaceId(requestedSpaceId);
  const spaces =
    typeof globalThis.listTaskSpaces === "function" ? await globalThis.listTaskSpaces() : [];
  const exactTargetName = isCustomSpaceScope(spaceName)
    ? String(spaceName).trim()
    : DEFAULT_AGENT_SPACE_NAME;

  let matchedEntry = null;
  if (explicitId !== null) {
    matchedEntry = spaces.find((s) => s.id === explicitId) || null;
    if (!matchedEntry) {
      throw new Error(`SPACE_NOT_FOUND: TaskSpace ${explicitId} does not exist.`);
    }
    assertSafeAgentSpaceEntry(matchedEntry, explicitId);
  } else {
    if (preferSavedSpace) {
      const saved = await readSessionState(stateFilePath);
      if (saved.spaceId && saved.spaceId > 0) {
        const bySavedId = spaces.find((s) => s.id === saved.spaceId);
        if (
          bySavedId &&
          bySavedId.id !== 0 &&
          bySavedId.createdBy === "agent" &&
          (!isCustomSpaceScope(spaceName) || isAgentKoreaMailSpace(bySavedId, spaceName))
        ) {
          matchedEntry = bySavedId;
        }
      }
    }
    if (!matchedEntry) {
      const candidates = spaces
        .filter((s) => isAgentKoreaMailSpace(s, spaceName))
        .sort((a, b) => {
          const aExact = a.name === exactTargetName ? 1 : 0;
          const bExact = b.name === exactTargetName ? 1 : 0;
          if (aExact !== bExact) return bExact - aExact;
          return (b.id || 0) - (a.id || 0);
        });
      if (candidates.length > 0) {
        matchedEntry = candidates[0];
      }
    }
  }

  return { spaces, matchedEntry, explicitId };
}

export async function acquireWarmSession({
  requestedSpaceId = null,
  stateFilePath = DEFAULT_STATE_FILE,
  spaceName = DEFAULT_AGENT_SPACE_NAME,
  createIfMissing = true,
  preferSavedSpace = true,
} = {}) {
  if (typeof globalThis.taskSpace !== "function") {
    throw new Error(
      "BROWSER_RUNTIME_REQUIRED: Run inside `ego-browser nodejs`."
    );
  }

  const { spaces, matchedEntry } = await discoverAgentSessionSpace({
    requestedSpaceId,
    stateFilePath,
    preferSavedSpace,
    spaceName,
  });

  let task;
  let reusedWarmTab = false;
  if (matchedEntry) {
    task = await attachToExistingSpaceEntry(matchedEntry);
    reusedWarmTab = true;
  } else {
    if (!createIfMissing) {
      return { task: null, page: null, reusedWarmTab: false, spaceEntry: null };
    }
    const existingSameName = spaces.some((s) => s.name === spaceName);
    const actualName = existingSameName ? `${spaceName}-${Date.now()}` : spaceName;
    task = await globalThis.taskSpace(actualName);
  }

  if (task.spaceId === 0) {
    throw new Error("Core Guardrail violation: resolved TaskSpace is 0.");
  }

  const page = await resolveOrAdoptPrimaryPage(task);
  return {
    task,
    page,
    reusedWarmTab,
    spaceEntry: matchedEntry,
  };
}

export async function finishWarmSpace(task, page, { keepOpen = true } = {}) {
  if (!task || typeof task.finish !== "function") {
    return { finished: false, kept: [] };
  }
  if (finishCalledInProcess) {
    return { finished: false, kept: [], skippedDuplicateFinish: true };
  }
  finishCalledInProcess = true;
  if (keepOpen) {
    const keepLabel = typeof page?.label === "string" && page.label ? page.label : "p1";
    await task.finish({ keep: [keepLabel] });
    return { finished: true, kept: [keepLabel] };
  }
  await task.finish({ keep: [] });
  return { finished: true, kept: [] };
}

export async function dismissDialogs(page, maxDialogs = 4) {
  const dialogs = [];
  for (let i = 0; i < maxDialogs; i++) {
    try {
      const info = await page.info();
      if (info?.dialog) {
        dialogs.push({
          type: info.dialog.type || "dialog",
          message: info.dialog.message || "",
        });
        await page.acceptDialog();
        await page.waitForTimeout(500);
        continue;
      }
    } catch (err) {
      if (err?.code === "EGO_PAGE_DIALOG_OPENED" || err?.name === "PageDialogOpenedError") {
        dialogs.push({
          type: err.dialog?.type || "dialog",
          message: err.dialog?.message || "dialog",
        });
        await page.acceptDialog();
        await page.waitForTimeout(500);
        continue;
      }
      throw err;
    }
    break;
  }
  return dialogs;
}

export async function dismissLoginIpInfoOverlay(page) {
  return page.evaluate(() => {
    const ipinfo = document.getElementById("login-ipinfo");
    const overlay = document.getElementById("login-ipinfo-overlay");
    const isShown = (el) => {
      if (!el) return false;
      const cs = window.getComputedStyle ? window.getComputedStyle(el) : el.style;
      return (
        cs?.display !== "none" &&
        cs?.visibility !== "hidden" &&
        !el.classList?.contains("x-hidden")
      );
    };
    const wasVisible = isShown(ipinfo) || isShown(overlay);

    if (window.loginIpInfo && typeof window.loginIpInfo === "object") {
      window.loginIpInfo.hold = false;
      if (typeof window.loginIpInfo.close === "function") {
        try {
          window.loginIpInfo.close({
            stopPropagation() {},
            preventDefault() {},
            cancelBubble: false,
          });
        } catch {}
      }
      window.loginIpInfo.show = () => {};
      window.loginIpInfo.execute = () => {};
    }

    for (const el of [ipinfo, overlay]) {
      if (!el) continue;
      el.classList?.remove("false");
      el.classList?.add("x-hidden");
      if (el.style) {
        el.style.display = "none";
      }
    }

    // Also close 55-minute timeout warning modal if open so Warm Tab stays unobstructed
    if (window.timeOutConfirm && typeof window.timeOutConfirm.close === "function") {
      try {
        window.timeOutConfirm.close();
      } catch {}
    }

    return {
      dismissed: wasVisible,
      stillVisible: isShown(ipinfo) || isShown(overlay),
    };
  });
}

export async function extendKmmboxSessionInPage(page) {
  return page.evaluate(async () => {
    const timeEl = document.querySelector("#session-time-view");
    const sessionTime = timeEl ? (timeEl.textContent || "").trim() || null : null;

    try {
      const res = await fetch("/loginextend.json", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
        },
      });
      const contentType = res.headers.get("content-type") || "";
      const text = await res.text();
      let extended = false;
      let parsed = null;
      if (res.ok) {
        try {
          parsed = JSON.parse(text.trim());
          extended = parsed?.result === true;
        } catch {
          extended = false;
        }
      }
      if (extended) {
        if (typeof window.resetTimeout === "function") {
          try {
            window.resetTimeout();
          } catch {}
        }
        if (window.timeOutConfirm && typeof window.timeOutConfirm.close === "function") {
          try {
            window.timeOutConfirm.close();
          } catch {}
        }
      }
      return {
        extended,
        sessionTime,
        httpStatus: res.status,
        contentType,
        redirectedUrl: res.url || null,
      };
    } catch (err) {
      return {
        extended: false,
        sessionTime,
        httpStatus: null,
        error: String(err?.message || err),
      };
    }
  });
}

export function isAutoLogoutDialogMessage(msg) {
  const s = String(msg || "");
  return /(자동\s*로그아웃|재로그인|세션.*만료|로그인.*필요)/.test(s);
}

export function isValidKmmboxAuthenticatedUrl(urlStr) {
  const u = String(urlStr || "");
  return (
    u.startsWith("https://kmmbox.korea.kr/") &&
    !u.includes("/login") &&
    !u.includes("/logout") &&
    !u.includes("installSecurity")
  );
}

export async function ensureActiveKmmboxPage(
  page,
  {
    fixtureUrl = "",
    targetUrl = "https://kmmbox.korea.kr/mail/mainframe",
    extend = false,
  } = {}
) {
  if (fixtureUrl) {
    if (!fixtureUrl.startsWith("file:///")) {
      throw new Error("FIXTURE_URL_ERROR: fixtureUrl must be a local file:/// URL.");
    }
    const cur = await page.url();
    if (cur !== fixtureUrl) {
      await page.goto(fixtureUrl, { timeout: 15000 });
      await page.waitForLoadState();
      await page.waitForTimeout(200);
    }
    const initDialogs = await dismissDialogs(page);
    const postUrl = await page.url();
    const hasLogoutAlert = initDialogs.some((d) => isAutoLogoutDialogMessage(d.message));
    if (hasLogoutAlert || postUrl.includes("#expired")) {
      return {
        ok: false,
        isLoggedIn: false,
        url: postUrl,
        dialogMsgs: initDialogs.map((d) => d.message),
        extendMeta: null,
      };
    }
    await dismissLoginIpInfoOverlay(page);
    let extendMeta = null;
    if (extend) {
      extendMeta = await extendKmmboxSessionInPage(page);
      if (!extendMeta.extended) {
        return {
          ok: false,
          isLoggedIn: false,
          url: await page.url(),
          dialogMsgs: initDialogs.map((d) => d.message),
          extendMeta,
        };
      }
    }
    return {
      ok: true,
      isLoggedIn: true,
      url: await page.url(),
      dialogMsgs: initDialogs.map((d) => d.message),
      extendMeta,
    };
  }

  const dialogMsgs = [];
  const preDialogs = await dismissDialogs(page);
  dialogMsgs.push(...preDialogs.map((d) => d.message));

  let currentUrl = await page.url();
  const hadPreLogoutDialog = preDialogs.some((d) => isAutoLogoutDialogMessage(d.message));

  if (!hadPreLogoutDialog && !isValidKmmboxAuthenticatedUrl(currentUrl)) {
    await page.goto(targetUrl, { timeout: 20000 });
    await page.waitForTimeout(1200);
    const navDialogs = await dismissDialogs(page);
    dialogMsgs.push(...navDialogs.map((d) => d.message));
    currentUrl = await page.url();
  }

  const anyLogoutAlert = dialogMsgs.some((m) => isAutoLogoutDialogMessage(m));
  if (anyLogoutAlert || !isValidKmmboxAuthenticatedUrl(currentUrl)) {
    return {
      ok: false,
      isLoggedIn: false,
      url: currentUrl,
      dialogMsgs,
      extendMeta: null,
    };
  }

  await dismissLoginIpInfoOverlay(page);

  let extendMeta = null;
  if (extend) {
    extendMeta = await extendKmmboxSessionInPage(page);
    const postExtDialogs = await dismissDialogs(page);
    dialogMsgs.push(...postExtDialogs.map((d) => d.message));
    currentUrl = await page.url();
    if (!extendMeta.extended || !isValidKmmboxAuthenticatedUrl(currentUrl)) {
      return {
        ok: false,
        isLoggedIn: false,
        url: currentUrl,
        dialogMsgs,
        extendMeta,
      };
    }
  }

  return {
    ok: true,
    isLoggedIn: true,
    url: currentUrl,
    dialogMsgs,
    extendMeta,
  };
}

function parseCliInputs() {
  const urlParams = new URL(import.meta.url).searchParams;
  const argv = Array.isArray(globalThis.process?.argv) ? globalThis.process.argv.slice(2) : [];

  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
  };
  const hasFlag = (flag) => argv.includes(flag);

  const op = (urlParams.get("op") || getArg("--op") || "verify").trim().toLowerCase();
  const spaceIdRaw = urlParams.get("spaceId") ?? getArg("--space-id");
  const spaceName = (urlParams.get("spaceName") || getArg("--space-name") || "").trim();
  const stateFileRaw = urlParams.get("stateFile") || getArg("--state-file") || "";
  const fixtureUrl = (urlParams.get("fixtureUrl") || getArg("--fixture-url") || "").trim();
  const logoutUrl = (urlParams.get("logoutUrl") || getArg("--logout-url") || "").trim();
  const extend =
    op === "extend" || urlParams.get("extend") === "1" || hasFlag("--extend");
  const keepOpenParam = urlParams.get("keepOpen") ?? getArg("--keep-open");
  const keepOpen = keepOpenParam === null ? true : keepOpenParam !== "0";
  const createIfMissing =
    (urlParams.get("createIfMissing") ?? getArg("--create-if-missing")) !== "0";
  const skipBrowser = urlParams.get("skipBrowser") === "1" || hasFlag("--skip-browser");

  return {
    op,
    spaceIdRaw,
    spaceName,
    stateFilePath: resolveStateFilePath(stateFileRaw),
    fixtureUrl,
    logoutUrl,
    extend,
    keepOpen,
    createIfMissing,
    skipBrowser,
  };
}

export async function runSessionManagerCli(overrides = null) {
  const cfg = overrides ? { ...parseCliInputs(), ...overrides } : parseCliInputs();

  if (cfg.op === "read_state") {
    const state = await readSessionState(cfg.stateFilePath);
    let agentSpaces = null;
    if (typeof globalThis.listTaskSpaces === "function") {
      const all = await globalThis.listTaskSpaces();
      agentSpaces = all
        .filter((s) => s.id !== 0 && s.createdBy === "agent")
        .map((s) => ({ id: s.id, name: s.name, ownership: s.ownership, createdBy: s.createdBy }));
    }
    const out = {
      ok: true,
      op: "read_state",
      stateFile: cfg.stateFilePath,
      state,
      agentSpaces,
    };
    console.log(JSON.stringify(out));
    return out;
  }

  if (cfg.op === "logout") {
    let closedSpaceId = null;
    let finalLogoutUrl = null;
    if (!cfg.skipBrowser) {
      const fgLock = await acquireForegroundLock(cfg.stateFilePath, "session_manager:logout");
      try {
        const { task, page } = await acquireWarmSession({
          requestedSpaceId: cfg.spaceIdRaw,
          stateFilePath: cfg.stateFilePath,
          spaceName: cfg.spaceName || "korea-mail-logout",
          createIfMissing: true,
          preferSavedSpace: true,
        });
        try {
          const targetLogout = cfg.logoutUrl || cfg.fixtureUrl || "https://kmmbox.korea.kr/logout";
          if (cfg.logoutUrl && !cfg.logoutUrl.startsWith("file:///") && !cfg.logoutUrl.startsWith("https://kmmbox.korea.kr/")) {
            throw new Error("LOGOUT_URL_ERROR: Invalid logoutUrl.");
          }
          await dismissDialogs(page);
          await page.goto(targetLogout, { timeout: 15000 });
          await page.waitForTimeout(500);
          await dismissDialogs(page);
          finalLogoutUrl = await page.url();
          closedSpaceId = task.spaceId;
        } finally {
          await finishWarmSpace(task, page, { keepOpen: false });
        }
      } finally {
        await releaseForegroundLock(fgLock);
      }
    }

    const updatedState = await writeSessionState(
      {
        status: "USER_LOGGED_OUT",
        spaceId: null,
        pageLabel: null,
        currentUrl: finalLogoutUrl,
        reason: USER_LOGGED_OUT_REASON,
      },
      cfg.stateFilePath
    );

    const out = {
      ok: true,
      status: "USER_LOGGED_OUT",
      op: "logout",
      closedTaskSpaceId: closedSpaceId,
      keptWarmTab: false,
      state: updatedState,
      nextStep:
        "활성화된 30분 Keep-Alive 스케줄이 있다면 manage_task(Action='list' -> 'kill')로 즉시 해제하십시오.",
    };
    console.log(JSON.stringify(out));
    return out;
  }

  if (cfg.op === "verify" || cfg.op === "status" || cfg.op === "extend" || cfg.op === "record_login") {
    const fgLock = await acquireForegroundLock(cfg.stateFilePath, `session_manager:${cfg.op}`);
    try {
      const { task, page, reusedWarmTab } = await acquireWarmSession({
        requestedSpaceId: cfg.spaceIdRaw,
        stateFilePath: cfg.stateFilePath,
        spaceName: cfg.spaceName || DEFAULT_AGENT_SPACE_NAME,
        createIfMissing: cfg.createIfMissing,
        preferSavedSpace: true,
      });

      if (!task || !page) {
        const saved = await readSessionState(cfg.stateFilePath);
        const out = {
          ok: false,
          status: "NO_WARM_SESSION",
          op: cfg.op,
          sessionStatus: saved.status,
          state: saved,
        };
        console.log(JSON.stringify(out));
        return out;
      }

      let shouldKeepWarm = false;
      try {
        const check = await ensureActiveKmmboxPage(page, {
          fixtureUrl: cfg.fixtureUrl,
          extend: cfg.extend || cfg.op === "record_login",
        });
        const nowIso = new Date().toISOString();

        if (!check.isLoggedIn) {
          shouldKeepWarm = false;
          const expiredState = await writeSessionState(
            {
              status: "DISCONNECTED_BY_SERVER",
              spaceId: null,
              pageLabel: null,
              currentUrl: check.url,
              lastVerifiedAt: nowIso,
              reason: SERVER_DISCONNECTED_REASON,
            },
            cfg.stateFilePath
          );
          const out = {
            ok: false,
            status: "SESSION_EXPIRED",
            error_code: "SESSION_EXPIRED",
            op: cfg.op,
            sessionStatus: "DISCONNECTED_BY_SERVER",
            reason: SERVER_DISCONNECTED_REASON,
            url: check.url,
            dialogMsgs: check.dialogMsgs,
            keptWarmTab: false,
            state: expiredState,
          };
          console.log(JSON.stringify(out));
          return out;
        }

        shouldKeepWarm = cfg.keepOpen;
        const activeState = await writeSessionState(
          {
            status: "ACTIVE",
            spaceId: shouldKeepWarm ? task.spaceId : null,
            pageLabel: shouldKeepWarm ? page.label || "p1" : null,
            currentUrl: check.url,
            lastVerifiedAt: nowIso,
            ...(check.extendMeta?.extended ? { lastExtendedAt: nowIso } : {}),
            reason: null,
          },
          cfg.stateFilePath
        );

        const out = {
          ok: true,
          status: "ACTIVE",
          op: cfg.op,
          taskSpaceId: task.spaceId,
          pageLabel: page.label || "p1",
          reusedWarmTab,
          keptWarmTab: shouldKeepWarm,
          extended: Boolean(check.extendMeta?.extended),
          url: check.url,
          dialogMsgs: check.dialogMsgs,
          sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
          state: activeState,
        };
        console.log(JSON.stringify(out));
        return out;
      } finally {
        await finishWarmSpace(task, page, { keepOpen: shouldKeepWarm });
      }
    } finally {
      await releaseForegroundLock(fgLock);
    }
  }

  throw new Error(
    `UNSUPPORTED_SESSION_OP: Unknown op '${cfg.op}' (expected read_state, verify, status, extend, record_login, or logout).`
  );
}

if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  const isDirectNodeRun =
    Array.isArray(globalThis.process?.argv) &&
    globalThis.process.argv[1] &&
    path.resolve(globalThis.process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  const hasUrlOp = new URL(import.meta.url).searchParams.has("op");
  if (hasUrlOp || isDirectNodeRun || typeof globalThis.taskSpace === "function") {
    await runSessionManagerCli();
  }
}
