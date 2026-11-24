// Standalone 30-Minute Keep-Alive script for 공직자통합메일 (es0-KoreaMail_Handler v0.2.0)
//
// Run via:
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/keepalive.mjs')"
//
// Behavior in v0.2.0:
// 1. Safe for Space 0: never touches Space 0 or user-created spaces.
// 2. Warm Tab Reuse: claims & adopts the agent's kept Warm Tab (`ownership === "user" && createdBy === "agent"`)
//    and extends via `POST /loginextend.json` WITHOUT destroying the Warm Tab (`finish({ keep: ["p1"] })`).
// 3. Server Hard-Cap / Expiry Detection (~10h max life or 60m idle):
//    When `/loginextend.json` returns HTML/non-JSON or `result !== true` (or auto-logout alert fires),
//    writes `status: "DISCONNECTED_BY_SERVER"` and
//    `reason: "서버 측 최대 세션 시간 경과 등으로 세션이 종료된 것으로 추정됨"`
//    to `session-state.json`, closes the expired agent space, and sets `process.exitCode = 2`
//    with `stopCronRecommended: true` so the agent kills the Keep-Alive cron (`manage_task` `kill`).

import {
  DEFAULT_AGENT_SPACE_NAME,
  SERVER_DISCONNECTED_REASON,
  SESSION_RETENTION_NOTICE,
  acquireWarmSession,
  discoverAgentSessionSpace,
  dismissDialogs,
  dismissLoginIpInfoOverlay,
  extendKmmboxSessionInPage,
  finishWarmSpace,
  isAutoLogoutDialogMessage,
  isValidKmmboxAuthenticatedUrl,
  readActiveForegroundLock,
  readSessionState,
  resetFinishGuardForTests,
  resolveStateFilePath,
  writeSessionState,
} from "./session_manager.mjs?lib=1";

function parseKeepAliveInputs() {
  const params = new URL(import.meta.url).searchParams;
  const stateFilePath = resolveStateFilePath(params.get("stateFile") || "");
  const spaceIdRaw = params.get("spaceId");
  const spaceName = (params.get("spaceName") || "").trim() || DEFAULT_AGENT_SPACE_NAME;
  const fixtureUrl = (params.get("fixtureUrl") || "").trim();
  const keepOpenParam = params.get("keepOpen");
  const keepOpen = keepOpenParam === null ? true : keepOpenParam !== "0";
  const force = params.get("force") === "1";
  const noExitCode = params.get("noExitCode") === "1";

  if (fixtureUrl && !fixtureUrl.startsWith("file:///")) {
    throw new Error("FIXTURE_URL_ERROR: fixtureUrl must be a local file:/// URL.");
  }

  return { stateFilePath, spaceIdRaw, spaceName, fixtureUrl, keepOpen, force, noExitCode };
}

export async function runKeepAlive(overrides = null) {
  const cfg = overrides ? { ...parseKeepAliveInputs(), ...overrides } : parseKeepAliveInputs();
  const nowIso = new Date().toISOString();

  // Respect explicit user logout: do not resurrect session or open tabs after USER_LOGGED_OUT
  const priorState = await readSessionState(cfg.stateFilePath);
  if (!cfg.force && priorState.status === "USER_LOGGED_OUT") {
    const out = {
      status: "USER_LOGGED_OUT",
      sessionStatus: "USER_LOGGED_OUT",
      extended: false,
      action: "none",
      reason: priorState.reason,
      stopCronRecommended: true,
      url: priorState.currentUrl,
      alertMsg: null,
      sessionTime: null,
      timestamp: nowIso,
    };
    console.log(JSON.stringify(out));
    if (!cfg.noExitCode && globalThis.process) {
      globalThis.process.exitCode = 2;
    }
    return out;
  }

  // Concurrency guard 1: yield immediately if a foreground script holds an active PID lock
  if (!cfg.force) {
    const activeLock = await readActiveForegroundLock(cfg.stateFilePath);
    if (activeLock.active) {
      const out = {
        status: "SKIPPED_BUSY",
        sessionStatus: priorState.status === "UNKNOWN" ? "ACTIVE" : priorState.status,
        extended: false,
        action: "deferred_foreground_lock",
        lockHolderPid: activeLock.pid,
        lockHolderScript: activeLock.script,
        stopCronRecommended: false,
        timestamp: nowIso,
      };
      console.log(JSON.stringify(out));
      return out;
    }
  }

  // Concurrency guard 2: inspect TaskSpace ownership BEFORE claiming/attaching so we never
  // crash an in-flight foreground round (`ownership === "agent"`) or hijack user login/handOff!
  if (!cfg.force && typeof globalThis.listTaskSpaces === "function") {
    const { matchedEntry } = await discoverAgentSessionSpace({
      requestedSpaceId: cfg.spaceIdRaw,
      stateFilePath: cfg.stateFilePath,
      preferSavedSpace: true,
      spaceName: cfg.spaceName || DEFAULT_AGENT_SPACE_NAME,
    });
    if (
      matchedEntry &&
      (matchedEntry.ownership === "agent" ||
        matchedEntry.ownership === "agentDelegatedToUser")
    ) {
      const out = {
        status: "SKIPPED_BUSY",
        sessionStatus: priorState.status === "UNKNOWN" ? "ACTIVE" : priorState.status,
        extended: false,
        action: "deferred_space_busy",
        taskSpaceId: matchedEntry.id,
        ownership: matchedEntry.ownership,
        stopCronRecommended: false,
        timestamp: nowIso,
      };
      console.log(JSON.stringify(out));
      return out;
    }
    if (
      !matchedEntry &&
      !cfg.fixtureUrl &&
      !cfg.spaceIdRaw &&
      priorState.status === "DISCONNECTED_BY_SERVER"
    ) {
      const out = {
        status: "EXPIRED",
        sessionStatus: "DISCONNECTED_BY_SERVER",
        extended: false,
        action: "none",
        keptWarmTab: false,
        reason: priorState.reason || SERVER_DISCONNECTED_REASON,
        stopCronRecommended: true,
        url: priorState.currentUrl,
        alertMsg: null,
        sessionTime: null,
        timestamp: nowIso,
      };
      console.log(JSON.stringify(out));
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      return out;
    }
  }

  const { task, page, reusedWarmTab } = await acquireWarmSession({
    requestedSpaceId: cfg.spaceIdRaw,
    stateFilePath: cfg.stateFilePath,
    spaceName: cfg.spaceName || DEFAULT_AGENT_SPACE_NAME,
    createIfMissing: true,
    preferSavedSpace: true,
  });

  let shouldKeepWarm = false;
  try {
    const dialogMsgs = [];

    if (cfg.fixtureUrl) {
      const preFixtureDialogs = await dismissDialogs(page);
      dialogMsgs.push(...preFixtureDialogs.map((x) => x.message));
      const cur = await page.url();
      if (cur !== cfg.fixtureUrl) {
        await page.goto(cfg.fixtureUrl, { timeout: 15000 });
        await page.waitForLoadState();
        await page.waitForTimeout(200);
      }
      const d = await dismissDialogs(page);
      dialogMsgs.push(...d.map((x) => x.message));
    } else {
      const preDialogs = await dismissDialogs(page);
      dialogMsgs.push(...preDialogs.map((x) => x.message));
      const hadPreLogoutAlert = preDialogs.some((x) => isAutoLogoutDialogMessage(x.message));

      const currentUrl = await page.url();
      if (!hadPreLogoutAlert && !isValidKmmboxAuthenticatedUrl(currentUrl)) {
        await page.goto("https://kmmbox.korea.kr/mail/mainframe", { timeout: 20000 });
        await page.waitForTimeout(1500);
        const navDialogs = await dismissDialogs(page);
        dialogMsgs.push(...navDialogs.map((x) => x.message));
      }
    }

    const activeUrl = await page.url();
    const alertMsg = dialogMsgs.length > 0 ? dialogMsgs.join(" | ") : null;
    const hasAutoLogoutAlert = dialogMsgs.some((m) => isAutoLogoutDialogMessage(m));

    const onValidPage = cfg.fixtureUrl
      ? !hasAutoLogoutAlert && !activeUrl.includes("#expired")
      : !hasAutoLogoutAlert && isValidKmmboxAuthenticatedUrl(activeUrl);

    if (!onValidPage) {
      shouldKeepWarm = false;
      await writeSessionState(
        {
          status: "DISCONNECTED_BY_SERVER",
          spaceId: null,
          pageLabel: null,
          currentUrl: activeUrl,
          lastVerifiedAt: nowIso,
          reason: SERVER_DISCONNECTED_REASON,
        },
        cfg.stateFilePath
      );
      const out = {
        status: "EXPIRED",
        sessionStatus: "DISCONNECTED_BY_SERVER",
        extended: false,
        action: "none",
        taskSpaceId: task.spaceId,
        reusedWarmTab,
        keptWarmTab: false,
        reason: SERVER_DISCONNECTED_REASON,
        stopCronRecommended: true,
        nextStep:
          "서버 측 세션 종료가 감지되어 session-state.json에 DISCONNECTED_BY_SERVER를 기록했습니다. 활성 Keep-Alive 스케줄을 manage_task(Action='kill')로 중지하십시오.",
        url: activeUrl,
        alertMsg,
        sessionTime: null,
        timestamp: nowIso,
      };
      console.log(JSON.stringify(out));
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      return out;
    }

    await dismissLoginIpInfoOverlay(page);
    const meta = await extendKmmboxSessionInPage(page);
    const postDialogs = await dismissDialogs(page);
    const postAlert = postDialogs.length > 0 ? postDialogs.map((x) => x.message).join(" | ") : null;
    const hasPostLogoutAlert = postDialogs.some((x) => isAutoLogoutDialogMessage(x.message));
    const finalUrl = await page.url();

    const isAlive = cfg.fixtureUrl
      ? Boolean(meta.extended) && !hasPostLogoutAlert && !finalUrl.includes("#expired")
      : Boolean(meta.extended) && !hasPostLogoutAlert && isValidKmmboxAuthenticatedUrl(finalUrl);

    if (!isAlive) {
      shouldKeepWarm = false;
      await writeSessionState(
        {
          status: "DISCONNECTED_BY_SERVER",
          spaceId: null,
          pageLabel: null,
          currentUrl: finalUrl,
          lastVerifiedAt: nowIso,
          reason: SERVER_DISCONNECTED_REASON,
        },
        cfg.stateFilePath
      );
      const out = {
        status: "EXPIRED",
        sessionStatus: "DISCONNECTED_BY_SERVER",
        extended: false,
        action: "none",
        taskSpaceId: task.spaceId,
        reusedWarmTab,
        keptWarmTab: false,
        reason: SERVER_DISCONNECTED_REASON,
        stopCronRecommended: true,
        nextStep:
          "서버 측 세션 종료가 감지되어 session-state.json에 DISCONNECTED_BY_SERVER를 기록했습니다. 활성 Keep-Alive 스케줄을 manage_task(Action='kill')로 중지하십시오.",
        url: finalUrl,
        alertMsg: postAlert,
        sessionTime: meta.sessionTime ?? null,
        httpStatus: meta.httpStatus ?? null,
        timestamp: nowIso,
      };
      console.log(JSON.stringify(out));
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      return out;
    }

    shouldKeepWarm = cfg.keepOpen;
    await writeSessionState(
      {
        status: "ACTIVE",
        spaceId: shouldKeepWarm ? task.spaceId : null,
        pageLabel: shouldKeepWarm ? page.label || "p1" : null,
        currentUrl: finalUrl,
        lastVerifiedAt: nowIso,
        lastExtendedAt: nowIso,
        reason: null,
      },
      cfg.stateFilePath
    );

    const out = {
      status: "ALIVE",
      sessionStatus: "ACTIVE",
      extended: true,
      action: "loginextend",
      taskSpaceId: task.spaceId,
      reusedWarmTab,
      keptWarmTab: shouldKeepWarm,
      sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
      stopCronRecommended: false,
      url: finalUrl,
      alertMsg: null,
      sessionTime: meta.sessionTime ?? null,
      timestamp: nowIso,
    };
    console.log(JSON.stringify(out));
    return out;
  } finally {
    await finishWarmSpace(task, page, { keepOpen: shouldKeepWarm });
  }
}

export { resetFinishGuardForTests };

if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  await runKeepAlive();
}
