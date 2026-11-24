// Path B Non-Blocking Mobile Civil Servant ID (`모바일 공무원증`) QR Login Script
// for 공직자통합메일 (`https://mail.korea.kr` -> `https://kmmbox.korea.kr/mail/mainframe`)
// — es0-KoreaMail_Handler v0.2.1
//
// Live Operational Guarantees:
// 1. Selector Accuracy (`li.no3 a`): Never uses `text=모바일 공무원증` (which matches 4
//    elements on `mail.korea.kr` and fails with ambiguity/non-interactable errors).
//    Uniquely clicks `li.no3 a` and waits for `#authQrImg` + `#qrLoginButton`.
// 2. Zero Renderer Freeze (`window.alert` Suppression + Hung-Tab Recovery):
//    Overrides `window.alert` immediately on `mail.korea.kr` (`window.__qrAlerts`) so
//    neither the ~2-minute QR countdown expiry alert nor pre-scan `qrCodeLogin()` alerts
//    can freeze Chromium's renderer (`PageUnresponsiveError`) or flicker native dialogs
//    over the QR code. If a pre-existing login tab is already unresponsive, recovers
//    cleanly inside the same `taskSpace` via `task.newPage()` and closes the hung tab.
// 3. Non-Blocking Auto-Watch (`?op=watch`):
//    Polls `window.qrCodeLogin()` every `2000ms` up to `timeoutMs` (`110000ms` default)
//    with zero manual chat confirmation required. Upon redirect to `kmmbox.korea.kr`,
//    dismisses post-redirect informational dialogs and `#login-ipinfo-overlay`, writes
//    `status: "ACTIVE"` to `session-state.json`, and calls `task.finish({ keep: [label] })`
//    to retain the Warm Tab (`"현재 코리아메일 로그인 세션 보유 중"`).
// 4. Ego Lite User Takeover Detection (`ownership === "agentDelegatedToUser"`):
//    Detects user clicks inside the `ego-browser` window gracefully and returns
//    structured `status: "USER_TAKEOVER"` without crashing or overriding user control.
//
// CLI Usage (via ego-browser nodejs — process.env is NOT inherited):
//   Step 1: ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/qr_login.mjs?op=open&qrOut=C:/.../korea-mail-qr.png')"
//   Step 2: ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/qr_login.mjs?op=watch&spaceId=81&timeoutMs=110000')"
//   Refresh: ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/qr_login.mjs?op=refresh&spaceId=81&qrOut=C:/.../korea-mail-qr.png')"
//   Cancel:  ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/qr_login.mjs?op=cancel&spaceId=81')"

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_AGENT_SPACE_NAME,
  SESSION_RETENTION_NOTICE,
  acquireForegroundLock,
  assertSafeAgentSpaceEntry,
  attachToExistingSpaceEntry,
  discoverAgentSessionSpace,
  dismissDialogs,
  dismissLoginIpInfoOverlay,
  extendKmmboxSessionInPage,
  finishWarmSpace,
  isAutoLogoutDialogMessage,
  isValidKmmboxAuthenticatedUrl,
  releaseForegroundLock,
  resetFinishGuardForTests,
  resolveOrAdoptPrimaryPage,
  resolveStateFilePath,
  writeSessionState,
} from "./session_manager.mjs?lib=1";

export const DEFAULT_MAIL_LOGIN_URL = "https://mail.korea.kr/";
export const QR_MENU_BUTTON_SELECTOR = "li.no3 a";
export const QR_IMAGE_SELECTOR = "#authQrImg";
export const QR_CONFIRM_BUTTON_SELECTOR = "#qrLoginButton";
export const QR_CLOSE_BUTTON_SELECTOR = "#qrLoginClose";
export const DEFAULT_WATCH_TIMEOUT_MS = 110_000;
export const DEFAULT_WATCH_POLL_MS = 2_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPageUnresponsiveError(err) {
  if (!err) return false;
  const code = String(err?.code || "");
  const name = String(err?.name || "");
  const msg = String(err?.message || err || "");
  if (
    code === "EGO_PAGE_UNRESPONSIVE" ||
    code === "EGO_PAGE_EVALUATION_TIMED_OUT" ||
    name === "PageUnresponsiveError" ||
    name === "PageEvaluationTimedOutError"
  ) {
    return true;
  }
  return /PageUnresponsiveError|EGO_PAGE_UNRESPONSIVE|EGO_PAGE_EVALUATION_TIMED_OUT|did not answer Runtime\.evaluate|page.*unresponsive/i.test(
    msg
  );
}

export function isUserTakeoverError(err) {
  if (!err) return false;
  const code = String(err?.code || "");
  const name = String(err?.name || "");
  const msg = String(err?.message || err || "");
  if (/USER_CONTROL|TAKEOVER|DELEGATED|NOT_IN_CONTROL/i.test(code + " " + name)) {
    return true;
  }
  return /agentDelegatedToUser|user.*took.*control|control.*with.*user|delegated to user|space.*not in agent control/i.test(
    msg
  );
}

function isTransientNavigationRaceError(err) {
  if (!err) return false;
  const msg = String(err?.message || err || "");
  return /Execution context was destroyed|Cannot find context with specified id|navigat|target closed/i.test(
    msg
  );
}

function isAuthenticatedMainframeUrl(urlStr, fixtureSuccessUrl = "") {
  const u = String(urlStr || "");
  if (
    isValidKmmboxAuthenticatedUrl(u) &&
    /^https:\/\/kmmbox\.korea\.kr\/(?:mail|card)(?:\/|$|\?|#)/.test(u)
  ) {
    return true;
  }
  if (fixtureSuccessUrl && u.startsWith(fixtureSuccessUrl) && !u.includes("#expired")) {
    return true;
  }
  return false;
}

function isIntermediateKmmboxRedirectUrl(urlStr) {
  const u = String(urlStr || "");
  return (
    isValidKmmboxAuthenticatedUrl(u) &&
    !isAuthenticatedMainframeUrl(u) &&
    !u.includes("/setting/")
  );
}

function isSecurityInstallAlertMessage(msg) {
  return /(?:개인\s*PC\s*백신|백신\s*프로그램|보안\s*프로그램.*설치|설치페이지로\s*이동|installSecurity)/i.test(
    String(msg || "")
  );
}

function isSafeRedirectResumeUrl(urlStr, fixtureSuccessUrl = "", fixtureUrl = "") {
  const u = String(urlStr || "").trim();
  if (!u) return false;
  if (u.startsWith("https://kmmbox.korea.kr/") || u.startsWith("https://mail.korea.kr/")) {
    return true;
  }
  if (fixtureSuccessUrl && u.startsWith(fixtureSuccessUrl)) {
    return true;
  }
  if (
    (fixtureUrl || fixtureSuccessUrl) &&
    (u.startsWith("file:///") ||
      u.startsWith("http://127.0.0.1:") ||
      u.startsWith("http://localhost:"))
  ) {
    return true;
  }
  return false;
}

function scoreQrCandidateUrl(urlStr) {
  const u = String(urlStr || "");
  if (!u) return 0;
  if (/^https:\/\/kmmbox\.korea\.kr\/(?:mail|card)(?:\/|$|\?|#)/.test(u)) return 5;
  if (u.startsWith("https://kmmbox.korea.kr/") && !u.includes("/setting/")) return 4;
  if (u.startsWith("https://mail.korea.kr/")) return 3;
  if (u.includes("korea.kr")) return 2;
  if (u !== "about:blank") return 1;
  return 0;
}

export async function installQrAlertInterceptor(page) {
  return page.evaluate(() => {
    if (!Array.isArray(window.__qrAlerts)) {
      window.__qrAlerts = [];
    }
    window.alert = (msg) => {
      const text = String(msg ?? "");
      window.__qrAlerts.push(text);
      if (window.__qrAlerts.length > 50) {
        window.__qrAlerts.splice(0, window.__qrAlerts.length - 50);
      }
    };
    window.__qrAlertInstalled = true;
    return { installed: true, count: window.__qrAlerts.length };
  });
}

async function safePageUrl(page, collectedDialogs = null) {
  try {
    return await page.url();
  } catch (err) {
    if (err?.code === "EGO_PAGE_DIALOG_OPENED" || err?.name === "PageDialogOpenedError") {
      const dismissed = await dismissDialogs(page);
      if (Array.isArray(collectedDialogs)) {
        collectedDialogs.push(...dismissed.map((d) => d.message));
      }
      return page.url();
    }
    throw err;
  }
}

async function closeHungPageBestEffort(task, hungPage, fallbackTargetId = null) {
  const targetId = fallbackTargetId || hungPage?.targetId || null;
  if (
    hungPage &&
    hungPage.openedBy !== "unknown" &&
    hungPage.openedBy !== "user" &&
    typeof hungPage.close === "function"
  ) {
    try {
      await Promise.race([hungPage.close(), sleep(2_000)]);
      return true;
    } catch {
      // Fall through to Target.closeTarget if renderer is frozen inside synchronous alert()
    }
  }
  if (targetId && typeof task?.cdp === "function") {
    try {
      await Promise.race([
        task.cdp("Target.closeTarget", { targetId }),
        sleep(1_500),
      ]);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function recoverHungPageWithNewPage(task, hungPage = null, fallbackTargetId = null) {
  if (!task || typeof task.newPage !== "function") {
    throw new Error(
      "PAGE_RECOVERY_UNAVAILABLE: Existing tab is unresponsive and task.newPage() is unavailable."
    );
  }
  const freshPage = await task.newPage();
  await closeHungPageBestEffort(task, hungPage, fallbackTargetId);
  return freshPage;
}

async function resolveResponsivePage(
  task,
  { allowAdoptUserPage = false, preferredLabel = "" } = {}
) {
  const targetByLabel = new Map();
  const urlByLabel = new Map();
  let defaultTargetId = null;
  let tabs = [];

  if (typeof task.tabs === "function") {
    try {
      const rawTabs = await task.tabs();
      if (Array.isArray(rawTabs)) {
        tabs = rawTabs;
        for (const t of tabs) {
          if (t?.label) {
            if (t.targetId) targetByLabel.set(t.label, t.targetId);
            if (typeof t.url === "string") urlByLabel.set(t.label, t.url);
          }
        }
        const sortedTabs = tabs
          .slice()
          .sort((a, b) => scoreQrCandidateUrl(b?.url) - scoreQrCandidateUrl(a?.url));
        const pref = sortedTabs[0] || tabs.find((t) => t?.active) || tabs[0];
        if (pref?.targetId) {
          defaultTargetId = pref.targetId;
        }
      }
    } catch {}
  }

  const candidates = [];
  const seenPages = new Set();
  const pushCandidate = (pg, fallbackTid = null) => {
    if (!pg || seenPages.has(pg)) return;
    if (pg.label && Array.from(seenPages).some((x) => x.label && x.label === pg.label)) {
      return;
    }
    seenPages.add(pg);
    candidates.push({
      page: pg,
      targetId: fallbackTid || pg.targetId || (pg.label ? targetByLabel.get(pg.label) : null) || null,
    });
  };

  try {
    if (allowAdoptUserPage && typeof task.userPage === "function") {
      const up = await task.userPage();
      if (up) {
        const adopted =
          up.label || typeof task.adopt !== "function" ? up : await task.adopt(up);
        pushCandidate(adopted);
      }
    }

    if (typeof task.pages === "function") {
      const managed = await task.pages();
      if (Array.isArray(managed) && managed.length > 0) {
        if (preferredLabel) {
          const exact = managed.find((p) => p?.label === preferredLabel);
          if (exact) pushCandidate(exact);
        }
        const orderedManaged = managed.slice().sort((a, b) => {
          const sa = scoreQrCandidateUrl(a?.label ? urlByLabel.get(a.label) : "");
          const sb = scoreQrCandidateUrl(b?.label ? urlByLabel.get(b.label) : "");
          return sb - sa;
        });
        for (const p of orderedManaged) {
          pushCandidate(p);
        }
      }
    }

    if (candidates.length === 0 && tabs.length > 0) {
      const orderedTabs = tabs.slice().sort((a, b) => {
        if (preferredLabel) {
          const aMatch = a?.label === preferredLabel ? 1 : 0;
          const bMatch = b?.label === preferredLabel ? 1 : 0;
          if (bMatch !== aMatch) return bMatch - aMatch;
        }
        const diff = scoreQrCandidateUrl(b?.url) - scoreQrCandidateUrl(a?.url);
        if (diff !== 0) return diff;
        return (b?.active ? 1 : 0) - (a?.active ? 1 : 0);
      });
      for (const t of orderedTabs) {
        if (t?.label) {
          pushCandidate(task.page(t.label), t.targetId);
        } else if (t?.page && typeof task.adopt === "function") {
          const adopted = await task.adopt(t.page);
          pushCandidate(adopted, t.targetId);
        }
      }
    }

    if (candidates.length === 0) {
      const primary = await resolveOrAdoptPrimaryPage(task);
      pushCandidate(primary, defaultTargetId);
    }
  } catch (err) {
    if (isUserTakeoverError(err)) throw err;
    if (isPageUnresponsiveError(err)) {
      const freshPage = await recoverHungPageWithNewPage(task, null, defaultTargetId);
      return { page: freshPage, recoveredHungPage: true };
    }
    throw err;
  }

  const hungCandidates = [];
  for (const cand of candidates) {
    try {
      await dismissDialogs(cand.page);
      await cand.page.evaluate(() => document.readyState);
      for (const hung of hungCandidates) {
        await closeHungPageBestEffort(task, hung.page, hung.targetId);
      }
      return { page: cand.page, recoveredHungPage: hungCandidates.length > 0 };
    } catch (err) {
      if (isUserTakeoverError(err)) throw err;
      if (isPageUnresponsiveError(err)) {
        hungCandidates.push(cand);
        continue;
      }
      throw err;
    }
  }

  const firstHung = hungCandidates[0] || null;
  const freshPage = await recoverHungPageWithNewPage(
    task,
    firstHung?.page || null,
    firstHung?.targetId || defaultTargetId
  );
  for (let i = 1; i < hungCandidates.length; i++) {
    await closeHungPageBestEffort(task, hungCandidates[i].page, hungCandidates[i].targetId);
  }
  return { page: freshPage, recoveredHungPage: true };
}

function buildUserTakeoverPayload(op, spaceId, extra = {}) {
  return {
    ok: false,
    status: "USER_TAKEOVER",
    error_code: "USER_TAKEOVER",
    op,
    taskSpaceId: spaceId ?? null,
    ownership: "agentDelegatedToUser",
    message:
      "사용자가 ego-browser 창 내부를 클릭하여 브라우저 제어권이 사용자에게 전환(User Takeover)되었습니다. 브라우저 직접 조작을 멈춘 뒤 계속 진행할지 확인하고 &reclaimTakeover=1 옵션으로 재개하십시오.",
    ...extra,
  };
}

async function checkLiveSpaceTakeover(spaceId, task = null) {
  if (task && task.ownership === "agentDelegatedToUser") {
    return true;
  }
  if (typeof globalThis.listTaskSpaces === "function" && Number.isInteger(spaceId)) {
    try {
      const spaces = await globalThis.listTaskSpaces();
      const hit = spaces.find((s) => s.id === spaceId);
      if (hit?.ownership === "agentDelegatedToUser") {
        return true;
      }
    } catch {}
  }
  return false;
}

async function acquireQrTaskSpace({
  op,
  requestedSpaceId,
  stateFilePath,
  spaceName,
  createIfMissing,
  reclaimTakeover,
}) {
  if (typeof globalThis.taskSpace !== "function") {
    throw new Error("BROWSER_RUNTIME_REQUIRED: Run inside `ego-browser nodejs`.");
  }

  const { spaces, matchedEntry } = await discoverAgentSessionSpace({
    requestedSpaceId,
    stateFilePath,
    preferSavedSpace: true,
    spaceName,
  });

  if (matchedEntry) {
    assertSafeAgentSpaceEntry(matchedEntry, matchedEntry.id);
    if (matchedEntry.ownership === "agentDelegatedToUser" && !reclaimTakeover) {
      return {
        takeoverDetected: true,
        takeoverPayload: buildUserTakeoverPayload(op, matchedEntry.id),
      };
    }
    const task = await attachToExistingSpaceEntry(matchedEntry);
    if (task.spaceId === 0) {
      throw new Error("Core Guardrail violation: resolved TaskSpace is 0.");
    }
    return {
      takeoverDetected: false,
      task,
      matchedEntry,
      reclaimedFromUser: matchedEntry.ownership === "agentDelegatedToUser",
    };
  }

  if (!createIfMissing) {
    return { takeoverDetected: false, task: null, matchedEntry: null, reclaimedFromUser: false };
  }

  const targetName = spaceName || DEFAULT_AGENT_SPACE_NAME;
  const existingSameName = spaces.some((s) => s.name === targetName);
  const actualName = existingSameName ? `${targetName}-${Date.now()}` : targetName;
  const task = await globalThis.taskSpace(actualName);
  if (task.spaceId === 0) {
    throw new Error("Core Guardrail violation: resolved TaskSpace is 0.");
  }
  return { takeoverDetected: false, task, matchedEntry: null, reclaimedFromUser: false };
}

async function finalizeAuthenticatedKmmboxSession({
  task,
  page,
  op,
  stateFilePath,
  keepOpen,
  dialogMsgs = [],
  qrAlerts = [],
  alreadyLoggedIn = false,
}) {
  if (typeof page.waitForLoadState === "function") {
    await page.waitForLoadState().catch(() => {});
  }
  if (typeof page.waitForTimeout === "function") {
    await page.waitForTimeout(400);
  }

  const postDialogs = await dismissDialogs(page);
  const allDialogMsgs = [...dialogMsgs, ...postDialogs.map((d) => d.message)];

  const ipOverlay = await dismissLoginIpInfoOverlay(page).catch(() => ({
    dismissed: false,
    stillVisible: false,
  }));
  const extendMeta = await extendKmmboxSessionInPage(page).catch(() => null);
  const afterExtendDialogs = await dismissDialogs(page).catch(() => []);
  allDialogMsgs.push(...afterExtendDialogs.map((d) => d.message));

  const finalUrl = await safePageUrl(page, allDialogMsgs);
  const nowIso = new Date().toISOString();
  const pageLabel = page.label || "p1";

  const state = await writeSessionState(
    {
      status: "ACTIVE",
      spaceId: keepOpen ? task.spaceId : null,
      pageLabel: keepOpen ? pageLabel : null,
      currentUrl: finalUrl,
      lastVerifiedAt: nowIso,
      ...(extendMeta?.extended ? { lastExtendedAt: nowIso } : {}),
      reason: null,
    },
    stateFilePath
  );

  await finishWarmSpace(task, page, { keepOpen });

  return {
    ok: true,
    status: alreadyLoggedIn ? "ALREADY_LOGGED_IN" : "LOGGED_IN",
    sessionStatus: "ACTIVE",
    op,
    taskSpaceId: task.spaceId,
    pageLabel,
    url: finalUrl,
    keptWarmTab: keepOpen,
    extended: Boolean(extendMeta?.extended),
    ipOverlayDismissed: Boolean(ipOverlay?.dismissed),
    dialogMsgs: allDialogMsgs,
    qrAlerts,
    sessionRetentionNotice: keepOpen ? SESSION_RETENTION_NOTICE : null,
    state,
  };
}

async function openOrRefreshQrModal({ cfg, isRefresh }) {
  const fgLock = await acquireForegroundLock(cfg.stateFilePath, `qr_login:${cfg.op}`);
  try {
    const acquired = await acquireQrTaskSpace({
      op: cfg.op,
      requestedSpaceId: cfg.spaceIdRaw,
      stateFilePath: cfg.stateFilePath,
      spaceName: cfg.spaceName,
      createIfMissing: true,
      reclaimTakeover: cfg.reclaimTakeover,
    });

    if (acquired.takeoverDetected) {
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(acquired.takeoverPayload));
      return acquired.takeoverPayload;
    }

    const { task, reclaimedFromUser } = acquired;
    let { page, recoveredHungPage } = await resolveResponsivePage(task, {
      allowAdoptUserPage: reclaimedFromUser,
      preferredLabel: cfg.pageLabel,
    });

    const dialogMsgs = [];
    const initialUrl = await safePageUrl(page, dialogMsgs);

    // Protect already-authenticated Warm Tab unless ?force=1 is explicitly set
    if (!cfg.force && isAuthenticatedMainframeUrl(initialUrl, cfg.fixtureSuccessUrl)) {
      const hasLogoutAlert = dialogMsgs.some((m) => isAutoLogoutDialogMessage(m));
      if (!hasLogoutAlert) {
        const alreadyOut = await finalizeAuthenticatedKmmboxSession({
          task,
          page,
          op: cfg.op,
          stateFilePath: cfg.stateFilePath,
          keepOpen: cfg.keepOpen,
          dialogMsgs,
          alreadyLoggedIn: true,
        });
        console.log(JSON.stringify(alreadyOut));
        return alreadyOut;
      }
    }

    const targetLoginUrl = cfg.fixtureUrl || DEFAULT_MAIL_LOGIN_URL;
    const onTargetLoginDoc = cfg.fixtureUrl
      ? initialUrl === cfg.fixtureUrl
      : initialUrl.startsWith("https://mail.korea.kr/");

    let needFullGoto = !isRefresh || !onTargetLoginDoc || recoveredHungPage;

    if (isRefresh && !needFullGoto) {
      await installQrAlertInterceptor(page);
      const canCloseInPlace = await page.evaluate((closeSel) => {
        if (Array.isArray(window.__qrAlerts)) {
          window.__qrAlerts.length = 0;
        }
        const closeBtn = document.querySelector(closeSel);
        const menuBtn = document.querySelector("li.no3 a");
        if (!menuBtn) return { hasMenu: false, popupWasOpen: false };
        const popup = document.getElementById("layer-popup-qr");
        const cs = closeBtn && window.getComputedStyle ? window.getComputedStyle(closeBtn) : null;
        const popupWasOpen = popup
          ? popup.classList.contains("active")
          : Boolean(closeBtn && (!cs || (cs.display !== "none" && cs.visibility !== "hidden")));
        return { hasMenu: true, popupWasOpen };
      }, QR_CLOSE_BUTTON_SELECTOR);

      if (!canCloseInPlace?.hasMenu) {
        needFullGoto = true;
      } else {
        if (canCloseInPlace.popupWasOpen) {
          try {
            await page.click(QR_CLOSE_BUTTON_SELECTOR, { label: "close expired QR modal" });
          } catch {
            await page.evaluate((sel) => {
              document.querySelector(sel)?.click();
            }, QR_CLOSE_BUTTON_SELECTOR);
          }
          await page.waitForTimeout(300);
        }
        await page.evaluate((imgSel) => {
          if (typeof window.trStatusInfoStop === "function") {
            try {
              window.trStatusInfoStop();
            } catch {}
          }
          const popup = document.getElementById("layer-popup-qr");
          popup?.classList?.remove("active");
          const img = document.querySelector(imgSel);
          if (img) img.setAttribute("src", "");
        }, QR_IMAGE_SELECTOR);
      }
    }

    if (needFullGoto) {
      try {
        await page.goto(targetLoginUrl, { timeout: 20_000 });
      } catch (err) {
        if (isUserTakeoverError(err)) throw err;
        if (isPageUnresponsiveError(err)) {
          page = await recoverHungPageWithNewPage(task, page);
          recoveredHungPage = true;
          await page.goto(targetLoginUrl, { timeout: 20_000 });
        } else {
          throw err;
        }
      }
      if (typeof page.waitForLoadState === "function") {
        await page.waitForLoadState().catch(() => {});
      }
      await page.waitForTimeout(500);
      const navDialogs = await dismissDialogs(page);
      dialogMsgs.push(...navDialogs.map((d) => d.message));

      // Wait up to 3s for $ASTX2.init() to set astx_result=true on live mail.korea.kr
      if (typeof page.waitForFunction === "function") {
        await page
          .waitForFunction(
            () => typeof window.$ASTX2 === "undefined" || Boolean(window.astx_result),
            undefined,
            { timeout: 3_000 }
          )
          .catch(() => {});
      }

      await installQrAlertInterceptor(page);
      await page.evaluate((imgSel) => {
        if (Array.isArray(window.__qrAlerts)) {
          window.__qrAlerts.length = 0;
        }
        const img = document.querySelector(imgSel);
        const curSrc = img?.getAttribute("src") || "";
        if (img && curSrc.includes("/pages/main/qr.png")) {
          img.setAttribute("src", "");
        }
      }, QR_IMAGE_SELECTOR);
    }

    // Bug 1 Fix: Click `li.no3 a` uniquely (NEVER `text=모바일 공무원증`)
    await page.click(QR_MENU_BUTTON_SELECTOR, { label: "open mobile ID QR modal" });

    // Wait for either fresh QR image, security redirect (/installSecurity.jsp), or an error alert
    if (typeof page.waitForFunction === "function") {
      await page
        .waitForFunction(
          () => {
            if (String(window.location?.href || "").includes("installSecurity")) {
              return true;
            }
            if (Array.isArray(window.__qrAlerts) && window.__qrAlerts.length > 0) {
              return true;
            }
            const img = document.querySelector("#authQrImg");
            const src = img?.getAttribute("src") || "";
            if (!src || src.includes("/pages/main/qr.png")) {
              return false;
            }
            const popup = document.getElementById("layer-popup-qr");
            if (popup && popup.classList && typeof popup.classList.contains === "function") {
              return popup.classList.contains("active");
            }
            return true;
          },
          undefined,
          { timeout: 10_000 }
        )
        .catch(() => {});
    } else {
      await page.waitForTimeout(400);
    }

    const emitSecurityHandoff = async (urlHint = "") => {
      let finalSecUrl = urlHint || (await safePageUrl(page, dialogMsgs).catch(() => ""));
      if (!finalSecUrl.includes("installSecurity")) {
        await page.waitForTimeout(500).catch(() => {});
        finalSecUrl = await safePageUrl(page, dialogMsgs).catch(() => finalSecUrl);
      }
      const qrAlerts = await page
        .evaluate(() => (Array.isArray(window.__qrAlerts) ? window.__qrAlerts.slice() : []))
        .catch(() => []);
      const alertMsg = [...dialogMsgs, ...qrAlerts].filter(Boolean).join(" | ") || null;
      const secOut = {
        ok: false,
        status: "SECURITY_HANDOFF",
        error_code: "SECURITY_HANDOFF",
        op: cfg.op,
        taskSpaceId: task.spaceId,
        pageLabel: page.label || "p1",
        url: finalSecUrl,
        alertMsg,
      };
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(secOut));
      return secOut;
    };

    const postClickDialogs = await dismissDialogs(page);
    dialogMsgs.push(...postClickDialogs.map((d) => d.message));
    const postClickUrl = await safePageUrl(page, dialogMsgs);

    const earlyCheck = await page
      .evaluate(() => {
        const img = document.querySelector("#authQrImg");
        const src = img?.getAttribute("src") || "";
        const popup = document.getElementById("layer-popup-qr");
        const modalVisible =
          popup && popup.classList && typeof popup.classList.contains === "function"
            ? popup.classList.contains("active")
            : true;
        const alerts = Array.isArray(window.__qrAlerts) ? window.__qrAlerts.slice() : [];
        return { src, modalVisible, alerts };
      })
      .catch(() => ({ src: "", modalVisible: false, alerts: [] }));

    if (
      postClickUrl.includes("installSecurity") ||
      dialogMsgs.some((m) => isSecurityInstallAlertMessage(m)) ||
      earlyCheck.alerts.some((m) => isSecurityInstallAlertMessage(m))
    ) {
      return emitSecurityHandoff(postClickUrl);
    }

    if (
      earlyCheck.alerts.length > 0 &&
      (!earlyCheck.modalVisible || !earlyCheck.src || earlyCheck.src.includes("/pages/main/qr.png"))
    ) {
      const failOut = {
        ok: false,
        status: "QR_OPEN_FAILED",
        error_code: "QR_OPEN_FAILED",
        op: cfg.op,
        taskSpaceId: task.spaceId,
        pageLabel: page.label || "p1",
        alertMsgs: earlyCheck.alerts,
      };
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(failOut));
      return failOut;
    }

    try {
      await page.waitForSelector(QR_IMAGE_SELECTOR, { state: "visible", timeout: 5_000 });
      await page.waitForSelector(QR_CONFIRM_BUTTON_SELECTOR, {
        state: "visible",
        timeout: 5_000,
      });
    } catch (selErr) {
      if (isUserTakeoverError(selErr)) throw selErr;
      const afterSelUrl = await safePageUrl(page, dialogMsgs).catch(() => "");
      const lateAlerts = await page
        .evaluate(() => (Array.isArray(window.__qrAlerts) ? window.__qrAlerts.slice() : []))
        .catch(() => []);
      if (
        afterSelUrl.includes("installSecurity") ||
        dialogMsgs.some((m) => isSecurityInstallAlertMessage(m)) ||
        lateAlerts.some((m) => isSecurityInstallAlertMessage(m))
      ) {
        return emitSecurityHandoff(afterSelUrl);
      }
      const failOut = {
        ok: false,
        status: "QR_OPEN_FAILED",
        error_code: lateAlerts.length > 0 ? "QR_OPEN_FAILED" : "QR_IMAGE_NOT_READY",
        op: cfg.op,
        taskSpaceId: task.spaceId,
        pageLabel: page.label || "p1",
        alertMsgs: lateAlerts,
        message: String(selErr?.message || selErr),
      };
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(failOut));
      return failOut;
    }

    // Re-ensure window.alert override stays active while space remains open for Step 2
    await installQrAlertInterceptor(page);

    const qrData = await page.evaluate(() => {
      const img = document.querySelector("#authQrImg");
      const src = img?.getAttribute("src") || "";
      const popup = document.getElementById("layer-popup-qr");
      let modalVisible = true;
      if (popup && popup.classList && typeof popup.classList.contains === "function") {
        modalVisible = popup.classList.contains("active");
      } else if (img && typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(img);
        modalVisible = cs?.display !== "none" && cs?.visibility !== "hidden";
      }
      let clipRect = null;
      const clipTarget = popup || img;
      if (clipTarget && typeof clipTarget.getBoundingClientRect === "function") {
        const r = clipTarget.getBoundingClientRect();
        if (r && r.width > 16 && r.height > 16 && r.x >= 0 && r.y >= 0) {
          clipRect = {
            x: Math.floor(r.x),
            y: Math.floor(r.y),
            width: Math.ceil(r.width),
            height: Math.ceil(r.height),
          };
        }
      }
      const elapsedEl = document.getElementById("elapsedTime");
      const elapsedText = elapsedEl?.textContent?.trim() || "";
      const bodyText = document.body?.innerText || "";
      const timerMatch = bodyText.match(/유효시간\s*([0-9]+분\s*[0-9]+초|[0-9]+초)/);
      const alerts = Array.isArray(window.__qrAlerts) ? window.__qrAlerts.slice() : [];
      return {
        src,
        modalVisible,
        clipRect,
        timer: elapsedText || (timerMatch ? timerMatch[1] : null),
        alerts,
      };
    });

    // Fail closed whenever no genuine QR image was loaded (never screenshot a blank/placeholder modal!)
    if (!qrData.modalVisible || !qrData.src || qrData.src.includes("/pages/main/qr.png")) {
      const failOut = {
        ok: false,
        status: "QR_OPEN_FAILED",
        error_code: qrData.alerts.length > 0 ? "QR_OPEN_FAILED" : "QR_IMAGE_NOT_READY",
        op: cfg.op,
        taskSpaceId: task.spaceId,
        pageLabel: page.label || "p1",
        alertMsgs: qrData.alerts,
      };
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(failOut));
      return failOut;
    }

    const normalizedQrOut = path.resolve(cfg.qrOutPath);
    const posixQrOut = normalizedQrOut.replace(/\\/g, "/");
    await fs.mkdir(path.dirname(normalizedQrOut), { recursive: true });

    let captureMethod = "dom-base64";
    const base64Match = qrData.src.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s);
    if (base64Match) {
      await fs.writeFile(normalizedQrOut, Buffer.from(base64Match[1], "base64"));
    } else {
      captureMethod = "page-screenshot";
      await page.screenshot({
        path: posixQrOut,
        ...(qrData.clipRect ? { clip: qrData.clipRect } : {}),
      });
    }

    // Intentionally do NOT call task.finish() here: leave space open for Step 2 (`?op=watch`)!
    const readyOut = {
      ok: true,
      status: "QR_READY",
      op: cfg.op,
      taskSpaceId: task.spaceId,
      pageLabel: page.label || "p1",
      qrPath: posixQrOut,
      captureMethod,
      timer: qrData.timer,
      recoveredHungPage,
      nextStep:
        "Display QR artifact (warning user NOT to click inside ego-browser window) and immediately launch ?op=watch&spaceId=" +
        task.spaceId +
        "&timeoutMs=110000.",
    };
    console.log(JSON.stringify(readyOut));
    return readyOut;
  } catch (err) {
    if (isUserTakeoverError(err)) {
      const takeoverOut = buildUserTakeoverPayload(cfg.op, cfg.spaceIdRaw);
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(takeoverOut));
      return takeoverOut;
    }
    throw err;
  } finally {
    await releaseForegroundLock(fgLock);
  }
}

async function watchQrAutoLogin(cfg) {
  let fgLock = await acquireForegroundLock(cfg.stateFilePath, "qr_login:watch");
  let lastLockRefreshAt = Date.now();

  try {
    const acquired = await acquireQrTaskSpace({
      op: "watch",
      requestedSpaceId: cfg.spaceIdRaw,
      stateFilePath: cfg.stateFilePath,
      spaceName: cfg.spaceName,
      createIfMissing: false,
      reclaimTakeover: cfg.reclaimTakeover,
    });

    if (acquired.takeoverDetected) {
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(acquired.takeoverPayload));
      return acquired.takeoverPayload;
    }

    if (!acquired.task) {
      const missingOut = {
        ok: false,
        status: "SPACE_NOT_FOUND",
        error_code: "SPACE_NOT_FOUND",
        op: "watch",
        message:
          "활성 QR 로그인 TaskSpace를 찾을 수 없습니다. 먼저 ?op=open&qrOut=<png_path> 를 실행하십시오.",
      };
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      console.log(JSON.stringify(missingOut));
      return missingOut;
    }

    const { task, reclaimedFromUser } = acquired;
    const { page } = await resolveResponsivePage(task, {
      allowAdoptUserPage: reclaimedFromUser,
      preferredLabel: cfg.pageLabel,
    });

    const dialogMsgs = [];
    const collectedQrAlerts = [];
    const deadline = Date.now() + cfg.timeoutMs;
    let consecutiveErrors = 0;
    let consecutiveMissingQrFn = 0;
    let knownRedirectUrl = null;
    let timeoutReason = "TIMEOUT_ELAPSED";
    let lastTimer = null;

    while (Date.now() < deadline) {
      // Refresh foreground lock every 30s so 30m Keep-Alive yields throughout 110s watch
      if (Date.now() - lastLockRefreshAt >= 30_000) {
        fgLock = await acquireForegroundLock(cfg.stateFilePath, "qr_login:watch");
        lastLockRefreshAt = Date.now();
      }

      if (await checkLiveSpaceTakeover(task.spaceId, task)) {
        const takeoverOut = buildUserTakeoverPayload("watch", task.spaceId);
        if (!cfg.noExitCode && globalThis.process) {
          globalThis.process.exitCode = 2;
        }
        console.log(JSON.stringify(takeoverOut));
        return takeoverOut;
      }

      try {
        const stepDialogs = await dismissDialogs(page);
        dialogMsgs.push(...stepDialogs.map((d) => d.message));

        const curUrl = await safePageUrl(page, dialogMsgs);
        if (isAuthenticatedMainframeUrl(curUrl, cfg.fixtureSuccessUrl)) {
          const loggedInOut = await finalizeAuthenticatedKmmboxSession({
            task,
            page,
            op: "watch",
            stateFilePath: cfg.stateFilePath,
            keepOpen: cfg.keepOpen,
            dialogMsgs,
            qrAlerts: collectedQrAlerts.slice(-10),
          });
          console.log(JSON.stringify(loggedInOut));
          return loggedInOut;
        }

        if (curUrl.includes("installSecurity")) {
          const secOut = {
            ok: false,
            status: "SECURITY_HANDOFF",
            error_code: "SECURITY_HANDOFF",
            op: "watch",
            taskSpaceId: task.spaceId,
            pageLabel: page.label || "p1",
            url: curUrl,
            dialogMsgs,
          };
          if (!cfg.noExitCode && globalThis.process) {
            globalThis.process.exitCode = 2;
          }
          console.log(JSON.stringify(secOut));
          return secOut;
        }

        // Wait cleanly if already transiting an intermediate kmmbox SSO redirect
        if (isIntermediateKmmboxRedirectUrl(curUrl)) {
          consecutiveErrors = 0;
          consecutiveMissingQrFn = 0;
          const remSso = deadline - Date.now();
          if (remSso <= 0) break;
          const ssoWait = Math.min(400, cfg.pollIntervalMs, remSso);
          if (typeof page.waitForTimeout === "function") {
            await page.waitForTimeout(ssoWait);
          } else {
            await sleep(ssoWait);
          }
          continue;
        }

        const pollState = await page.evaluate(() => {
          if (!Array.isArray(window.__qrAlerts)) {
            window.__qrAlerts = [];
          }
          window.alert = (msg) => {
            const text = String(msg ?? "");
            window.__qrAlerts.push(text);
            if (window.__qrAlerts.length > 50) {
              window.__qrAlerts.splice(0, window.__qrAlerts.length - 50);
            }
          };
          window.__qrAlertInstalled = true;

          if (!window.__qrHooksInstalled) {
            window.__qrHooksInstalled = true;
            if (typeof window.addEventListener === "function") {
              window.addEventListener("beforeunload", () => {
                window.__qrRedirectStartedAt = Date.now();
              });
            }
            if (
              window.jQuery &&
              typeof window.jQuery === "function" &&
              typeof window.jQuery(document)?.ajaxSuccess === "function"
            ) {
              window.jQuery(document).ajaxSuccess((_evt, _xhr, settings, data) => {
                const reqUrl = String(settings?.url || "");
                if (reqUrl.includes("qrComplete") && data && data.result && data.redirectURL) {
                  window.__qrRedirectUrl = String(data.redirectURL);
                  window.__qrRedirectStartedAt = Date.now();
                }
              });
            }
            if (typeof window.XMLHttpRequest === "function" && window.XMLHttpRequest.prototype) {
              const origOpen = window.XMLHttpRequest.prototype.open;
              const origSend = window.XMLHttpRequest.prototype.send;
              if (typeof origOpen === "function" && typeof origSend === "function") {
                window.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                  this.__qrReqUrl = String(url || "");
                  return origOpen.call(this, method, url, ...rest);
                };
                window.XMLHttpRequest.prototype.send = function (...args) {
                  if (
                    String(this.__qrReqUrl || "").includes("qrComplete") &&
                    typeof this.addEventListener === "function"
                  ) {
                    this.addEventListener("load", () => {
                      try {
                        const parsed = JSON.parse(String(this.responseText || ""));
                        if (parsed && parsed.result && parsed.redirectURL) {
                          window.__qrRedirectUrl = String(parsed.redirectURL);
                          window.__qrRedirectStartedAt = Date.now();
                        }
                      } catch {}
                    });
                  }
                  return origSend.apply(this, args);
                };
              }
            }
          }

          const timer = document.getElementById("elapsedTime")?.textContent?.trim() || null;
          const popup = document.getElementById("layer-popup-qr");
          const popupClosed = Boolean(
            popup &&
              popup.classList &&
              typeof popup.classList.contains === "function" &&
              !popup.classList.contains("active")
          );
          const alerts = window.__qrAlerts.slice(-10);
          const hasCountdownExpiredAlert = alerts.some((m) => /인증시간이\s*초과/.test(m));
          const redirectUrl =
            typeof window.__qrRedirectUrl === "string" && window.__qrRedirectUrl
              ? window.__qrRedirectUrl
              : null;
          const redirectInFlight = Boolean(
            redirectUrl ||
              (typeof window.__qrRedirectStartedAt === "number" &&
                Date.now() - window.__qrRedirectStartedAt < 20_000)
          );

          if (redirectInFlight) {
            return { action: "redirecting", timer, alerts, redirectUrl };
          }
          if (hasCountdownExpiredAlert) {
            return { action: "expired", timer, alerts };
          }
          if (popupClosed) {
            return { action: "modal_closed", timer, alerts };
          }

          const loadingEl = document.getElementById("loading");
          const isLoading = Boolean(
            loadingEl &&
              (window.getComputedStyle
                ? window.getComputedStyle(loadingEl).display !== "none"
                : loadingEl.style?.display && loadingEl.style.display !== "none")
          );
          if (isLoading) {
            return { action: "busy_loading", timer, alerts };
          }
          if (typeof window.qrCodeLogin !== "function") {
            return { action: "missing_qr_fn", timer, alerts };
          }
          window.qrCodeLogin();
          return { action: "polled", timer, alerts, redirectUrl };
        });

        consecutiveErrors = 0;
        if (pollState?.redirectUrl) {
          knownRedirectUrl = pollState.redirectUrl;
        }
        if (pollState?.timer) {
          lastTimer = pollState.timer;
        }
        if (Array.isArray(pollState?.alerts)) {
          for (const a of pollState.alerts) {
            if (!collectedQrAlerts.includes(a)) {
              collectedQrAlerts.push(a);
            }
          }
        }

        if (pollState?.action === "expired") {
          timeoutReason = "QR_COUNTDOWN_EXPIRED";
          break;
        }
        if (pollState?.action === "modal_closed") {
          timeoutReason = "QR_MODAL_CLOSED";
          break;
        }
        if (pollState?.action === "missing_qr_fn") {
          consecutiveMissingQrFn++;
          if (consecutiveMissingQrFn >= 3) {
            const notReadyOut = {
              ok: false,
              status: "QR_PAGE_NOT_READY",
              error_code: "QR_PAGE_NOT_READY",
              op: "watch",
              taskSpaceId: task.spaceId,
              pageLabel: page.label || "p1",
              url: curUrl,
              message:
                "현재 탭에 mail.korea.kr QR 로그인 함수(window.qrCodeLogin)가 존재하지 않습니다. 먼저 ?op=open 으로 QR 모달을 여십시오.",
            };
            if (!cfg.noExitCode && globalThis.process) {
              globalThis.process.exitCode = 2;
            }
            console.log(JSON.stringify(notReadyOut));
            return notReadyOut;
          }
        } else {
          consecutiveMissingQrFn = 0;
        }
      } catch (err) {
        if (isUserTakeoverError(err) || (await checkLiveSpaceTakeover(task.spaceId, task))) {
          const takeoverOut = buildUserTakeoverPayload("watch", task.spaceId);
          if (!cfg.noExitCode && globalThis.process) {
            globalThis.process.exitCode = 2;
          }
          console.log(JSON.stringify(takeoverOut));
          return takeoverOut;
        }

        if (isTransientNavigationRaceError(err) || isPageUnresponsiveError(err)) {
          consecutiveErrors++;
          const navWasStopped = Boolean(
            err?.stopped === true ||
              /navigation had started but not committed/i.test(String(err?.message || ""))
          );

          if (navWasStopped && typeof page.goto === "function") {
            const capturedRedirect =
              knownRedirectUrl ||
              (await page
                .evaluate(() =>
                  typeof window.__qrRedirectUrl === "string" ? window.__qrRedirectUrl : null
                )
                .catch(() => null));
            if (
              capturedRedirect &&
              isSafeRedirectResumeUrl(capturedRedirect, cfg.fixtureSuccessUrl, cfg.fixtureUrl)
            ) {
              knownRedirectUrl = capturedRedirect;
              const gotoBudget = Math.min(45_000, Math.max(20_000, deadline - Date.now()));
              await page.goto(capturedRedirect, { timeout: gotoBudget }).catch(() => {});
              consecutiveErrors = 0;
            }
          } else {
            await sleep(Math.min(1_000, cfg.pollIntervalMs));
          }

          try {
            const afterErrUrl = await safePageUrl(page, dialogMsgs);
            if (isAuthenticatedMainframeUrl(afterErrUrl, cfg.fixtureSuccessUrl)) {
              const loggedInOut = await finalizeAuthenticatedKmmboxSession({
                task,
                page,
                op: "watch",
                stateFilePath: cfg.stateFilePath,
                keepOpen: cfg.keepOpen,
                dialogMsgs,
                qrAlerts: collectedQrAlerts.slice(-10),
              });
              console.log(JSON.stringify(loggedInOut));
              return loggedInOut;
            }
          } catch {}

          if (consecutiveErrors >= 3 && isPageUnresponsiveError(err)) {
            const unrespOut = {
              ok: false,
              status: "PAGE_UNRESPONSIVE",
              error_code: "PAGE_UNRESPONSIVE",
              op: "watch",
              taskSpaceId: task.spaceId,
              pageLabel: page.label || "p1",
              message: String(err?.message || err),
            };
            if (!cfg.noExitCode && globalThis.process) {
              globalThis.process.exitCode = 2;
            }
            console.log(JSON.stringify(unrespOut));
            return unrespOut;
          }
          continue;
        }
        throw err;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const waitStep = Math.min(cfg.pollIntervalMs, remainingMs);
      if (typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(waitStep);
      } else {
        await sleep(waitStep);
      }
    }

    // Final URL check right at deadline in case redirect completed during the last sleep
    try {
      const endDialogs = await dismissDialogs(page);
      dialogMsgs.push(...endDialogs.map((d) => d.message));
      const finalCheckUrl = await safePageUrl(page, dialogMsgs);
      if (isAuthenticatedMainframeUrl(finalCheckUrl, cfg.fixtureSuccessUrl)) {
        const loggedInOut = await finalizeAuthenticatedKmmboxSession({
          task,
          page,
          op: "watch",
          stateFilePath: cfg.stateFilePath,
          keepOpen: cfg.keepOpen,
          dialogMsgs,
          qrAlerts: collectedQrAlerts.slice(-10),
        });
        console.log(JSON.stringify(loggedInOut));
        return loggedInOut;
      }

      // Leave window.alert suppression installed so post-watch countdown expiry never freezes renderer!
      const tailState = await page
        .evaluate(() => {
          if (!Array.isArray(window.__qrAlerts)) window.__qrAlerts = [];
          window.alert = (msg) => {
            window.__qrAlerts.push(String(msg ?? ""));
          };
          return {
            timer: document.getElementById("elapsedTime")?.textContent?.trim() || null,
            alerts: window.__qrAlerts.slice(-10),
          };
        })
        .catch(() => null);
      if (tailState?.timer) lastTimer = tailState.timer;
      if (Array.isArray(tailState?.alerts)) {
        for (const a of tailState.alerts) {
          if (!collectedQrAlerts.includes(a)) collectedQrAlerts.push(a);
        }
      }
    } catch {}

    const endUrl = await safePageUrl(page, dialogMsgs).catch(() => null);
    if (cfg.closeOnTimeout) {
      await finishWarmSpace(task, page, { keepOpen: false });
    }

    const timeoutOut = {
      ok: false,
      status: "QR_TIMEOUT",
      error_code: "QR_TIMEOUT",
      op: "watch",
      reason: timeoutReason,
      taskSpaceId: task.spaceId,
      pageLabel: page.label || "p1",
      url: endUrl,
      timer: lastTimer,
      qrAlerts: collectedQrAlerts.slice(-10),
      dialogMsgs,
      keptOpenForRefresh: !cfg.closeOnTimeout,
      nextStep:
        `QR 유효시간 내에 로그인이 완료되지 않았습니다. 같은 TaskSpace(${task.spaceId})에서 ?op=refresh&spaceId=${task.spaceId}&qrOut=<png> 로 새 QR을 발급하거나 ?op=cancel&spaceId=${task.spaceId} 로 취소하십시오.`,
    };
    if (!cfg.noExitCode && globalThis.process) {
      globalThis.process.exitCode = 2;
    }
    console.log(JSON.stringify(timeoutOut));
    return timeoutOut;
  } finally {
    await releaseForegroundLock(fgLock);
  }
}

async function cancelQrLogin(cfg) {
  const fgLock = await acquireForegroundLock(cfg.stateFilePath, "qr_login:cancel");
  try {
    const acquired = await acquireQrTaskSpace({
      op: "cancel",
      requestedSpaceId: cfg.spaceIdRaw,
      stateFilePath: cfg.stateFilePath,
      spaceName: cfg.spaceName,
      createIfMissing: false,
      reclaimTakeover: true,
    });

    if (!acquired.task) {
      const noopOut = {
        ok: true,
        status: "QR_CANCELLED",
        op: "cancel",
        closedTaskSpaceId: null,
        keptWarmTab: false,
      };
      console.log(JSON.stringify(noopOut));
      return noopOut;
    }

    const { task } = acquired;
    let page = null;
    try {
      const resolved = await resolveResponsivePage(task, { preferredLabel: cfg.pageLabel });
      page = resolved.page;
      const curUrl = await safePageUrl(page);
      if (!cfg.force && isAuthenticatedMainframeUrl(curUrl, cfg.fixtureSuccessUrl)) {
        // Never destroy an already-logged-in Warm Tab via qr_login cancel
        const keepOut = await finalizeAuthenticatedKmmboxSession({
          task,
          page,
          op: "cancel",
          stateFilePath: cfg.stateFilePath,
          keepOpen: true,
          alreadyLoggedIn: true,
        });
        console.log(JSON.stringify(keepOut));
        return keepOut;
      }
    } catch {
      // Even if page is hung, task.finish({ keep: [] }) closes the space cleanly
    }

    await finishWarmSpace(task, page, { keepOpen: false });
    const cancelOut = {
      ok: true,
      status: "QR_CANCELLED",
      op: "cancel",
      closedTaskSpaceId: task.spaceId,
      keptWarmTab: false,
    };
    console.log(JSON.stringify(cancelOut));
    return cancelOut;
  } finally {
    await releaseForegroundLock(fgLock);
  }
}

function parsePositiveIntOrDefault(raw, defaultVal, minVal, maxVal, paramName) {
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return defaultVal;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < minVal || parsed > maxVal) {
    throw new Error(
      `QR_ARG_ERROR: Invalid ${paramName} '${raw}' (expected integer in ${minVal}..${maxVal}).`
    );
  }
  return parsed;
}

function parseQrCliInputs(overrides = null) {
  const urlParams = new URL(import.meta.url).searchParams;
  const argv = Array.isArray(globalThis.process?.argv) ? globalThis.process.argv.slice(2) : [];

  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
  };
  const hasFlag = (flag) => argv.includes(flag);

  const op = String(
    overrides?.op ?? urlParams.get("op") ?? getArg("--op") ?? "open"
  )
    .trim()
    .toLowerCase();

  const qrOutPath = String(
    overrides?.qrOutPath ?? overrides?.qrOut ?? urlParams.get("qrOut") ?? getArg("--qr-out") ?? ""
  ).trim();

  if (op === "open" || op === "refresh") {
    if (!qrOutPath || !path.isAbsolute(qrOutPath)) {
      throw new Error(
        `QR_ARG_ERROR: ?op=${op} requires an absolute ?qrOut=<absolute_png_path> parameter.`
      );
    }
  }

  const spaceIdRaw = overrides?.spaceIdRaw ?? overrides?.spaceId ?? urlParams.get("spaceId") ?? getArg("--space-id");
  const pageLabel = String(
    overrides?.pageLabel ?? urlParams.get("pageLabel") ?? getArg("--page-label") ?? ""
  ).trim();
  const spaceName =
    String(
      overrides?.spaceName ?? urlParams.get("spaceName") ?? getArg("--space-name") ?? ""
    ).trim() || DEFAULT_AGENT_SPACE_NAME;

  const stateFileRaw =
    overrides?.stateFilePath ?? overrides?.stateFile ?? urlParams.get("stateFile") ?? getArg("--state-file") ?? "";
  const stateFilePath = resolveStateFilePath(stateFileRaw);

  const isAllowedLocalFixtureUrl = (u) =>
    u.startsWith("file:///") || u.startsWith("http://127.0.0.1:");

  const fixtureUrl = String(
    overrides?.fixtureUrl ?? urlParams.get("fixtureUrl") ?? getArg("--fixture-url") ?? ""
  ).trim();
  if (fixtureUrl && !isAllowedLocalFixtureUrl(fixtureUrl)) {
    throw new Error("QR_ARG_ERROR: fixtureUrl must be a local file:/// or http://127.0.0.1 URL.");
  }

  const fixtureSuccessUrl = String(
    overrides?.fixtureSuccessUrl ??
      urlParams.get("fixtureSuccessUrl") ??
      getArg("--fixture-success-url") ??
      ""
  ).trim();
  if (fixtureSuccessUrl && !isAllowedLocalFixtureUrl(fixtureSuccessUrl)) {
    throw new Error(
      "QR_ARG_ERROR: fixtureSuccessUrl must be a local file:/// or http://127.0.0.1 URL."
    );
  }

  const timeoutMs = parsePositiveIntOrDefault(
    overrides?.timeoutMs ?? urlParams.get("timeoutMs") ?? getArg("--timeout-ms"),
    DEFAULT_WATCH_TIMEOUT_MS,
    200,
    300_000,
    "timeoutMs"
  );
  const pollIntervalMs = parsePositiveIntOrDefault(
    overrides?.pollIntervalMs ?? urlParams.get("pollIntervalMs") ?? getArg("--poll-interval-ms"),
    DEFAULT_WATCH_POLL_MS,
    50,
    30_000,
    "pollIntervalMs"
  );

  const keepOpenRaw = overrides?.keepOpen ?? urlParams.get("keepOpen") ?? getArg("--keep-open");
  const keepOpen =
    keepOpenRaw === undefined || keepOpenRaw === null
      ? true
      : keepOpenRaw !== "0" && keepOpenRaw !== false;

  const closeOnTimeout =
    overrides?.closeOnTimeout === true ||
    urlParams.get("closeOnTimeout") === "1" ||
    hasFlag("--close-on-timeout");
  const reclaimTakeover =
    overrides?.reclaimTakeover === true ||
    urlParams.get("reclaimTakeover") === "1" ||
    hasFlag("--reclaim-takeover");
  const force =
    overrides?.force === true || urlParams.get("force") === "1" || hasFlag("--force");
  const noExitCode =
    overrides?.noExitCode === true ||
    urlParams.get("noExitCode") === "1" ||
    hasFlag("--no-exit-code");

  return {
    op,
    qrOutPath,
    spaceIdRaw,
    pageLabel,
    spaceName,
    stateFilePath,
    fixtureUrl,
    fixtureSuccessUrl,
    timeoutMs,
    pollIntervalMs,
    keepOpen,
    closeOnTimeout,
    reclaimTakeover,
    force,
    noExitCode,
  };
}

export async function runQrLoginCli(overrides = null) {
  const cfg = parseQrCliInputs(overrides);

  if (cfg.op === "open") {
    return openOrRefreshQrModal({ cfg, isRefresh: false });
  }
  if (cfg.op === "refresh") {
    return openOrRefreshQrModal({ cfg, isRefresh: true });
  }
  if (cfg.op === "watch") {
    return watchQrAutoLogin(cfg);
  }
  if (cfg.op === "cancel") {
    return cancelQrLogin(cfg);
  }

  throw new Error(
    `UNSUPPORTED_QR_OP: Unknown op '${cfg.op}' (expected open, watch, refresh, or cancel).`
  );
}

export { resetFinishGuardForTests };

if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  const isDirectNodeRun =
    Array.isArray(globalThis.process?.argv) &&
    globalThis.process.argv[1] &&
    path.resolve(globalThis.process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  const hasUrlOp = new URL(import.meta.url).searchParams.has("op");
  if (hasUrlOp || isDirectNodeRun || typeof globalThis.taskSpace === "function") {
    await runQrLoginCli();
  }
}
