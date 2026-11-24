// Stage 2 CaMeL/FIDES Deterministic Send Gate (Part B): Verified Spec Executor
// for 공직자통합메일 (kmmbox.korea.kr/mail/mainframe)
//
// SECURITY INVARIANTS:
// 1. Must ONLY be invoked AFTER explicit in-session user approval of the summary
//    printed by scripts/prepare_send_spec.py.
// 2. Re-computes canonical spec_sha256 AND every attachment file's SHA-256 on disk
//    (blocking TOCTOU tampering of recipients, subject, body, or attached files).
// 3. Inserts body_plain ONLY after strict HTML escaping with a per-run random
//    marker nonce — never raw HTML, and never hijacked by quoted mail attributes.
// 4. Clears any pre-existing recipient chips (e.g. spoofed Reply-To/Cc in replyall),
//    enforces forwarded-attachment approval policy, handles kmmbox ExtJS modals
//    (#popup-dongbo, #popup-closedoc, #popup-secure), and verifies committed DOM
//    invariants before saving or sending.
// 5. Never touches user-owned Space 0.
//
// Usage via ego-browser nodejs (remember process.env is NOT inherited):
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/send_approved_spec.mjs?spec=C:/.../spec.json&hash=<64hex>&spaceId=7')"
// Safe non-sending modes:
//   Add &dryRun=1        -> verifies hashes + fills compose + checks DOM invariants WITHOUT saving or sending
//   Add &saveDraftOnly=1 -> verifies hashes + fills compose + clicks 임시저장 (never clicks 보내기)
//   Add &verifyOnly=1    -> runs offline cryptographic/schema verification only (no browser needed)

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_AGENT_SPACE_NAME,
  SERVER_DISCONNECTED_REASON,
  SESSION_RETENTION_NOTICE,
  acquireForegroundLock,
  acquireWarmSession,
  finishWarmSpace,
  isAutoLogoutDialogMessage,
  releaseForegroundLock,
  resolveStateFilePath,
  writeSessionState,
} from "./session_manager.mjs?lib=1";

const EXPECTED_SCHEMA = "korea-mail-send-spec/0.1.0";
const VALID_ACTIONS = new Set(["compose", "reply", "replyall", "forward"]);
const MAX_SUBJECT_LENGTH = 200;
const CLOSED_DOC_EXT_RE = /\.(?:doc|xls|hwp|ppt|egg)$/i;
const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const TAINT_MARKER_RE =
  /(?:<<<\s*(?:END_)?UNTRUSTED_MAIL_BODY_|UNTRUSTED_MAIL_BODY_[0-9a-f]{8,}|===\s*MAIL METADATA \(CDR-SANITIZED|===\s*SPOTLIGHTING BOUNDARY)/i;
const DATAMARK_BLOCK_RE = /(?:^|\n)\^ [^\n]+\n\^(?: [^\n]*)?(?:\n|$)/;

function parseInputs() {
  const urlParams = new URL(import.meta.url).searchParams;
  const argv = Array.isArray(globalThis.process?.argv) ? globalThis.process.argv.slice(2) : [];

  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
  };
  const hasFlag = (flag) => argv.includes(flag);

  const specPath = (urlParams.get("spec") || getArg("--spec") || "").trim();
  const expectedHash = (urlParams.get("hash") || getArg("--hash") || "").trim().toLowerCase();
  const spaceIdRaw = urlParams.get("spaceId") ?? getArg("--space-id");
  const spaceName =
    (urlParams.get("spaceName") || getArg("--space-name") || "").trim() ||
    DEFAULT_AGENT_SPACE_NAME;
  const fixtureUrl = (urlParams.get("fixtureUrl") || getArg("--fixture-url") || "").trim();
  const stateFileRaw = (urlParams.get("stateFile") || getArg("--state-file") || "").trim();
  const dryRun =
    urlParams.get("dryRun") === "1" || urlParams.get("mode") === "dry-run" || hasFlag("--dry-run");
  const saveDraftOnly =
    urlParams.get("saveDraftOnly") === "1" ||
    urlParams.get("mode") === "save-draft" ||
    hasFlag("--save-draft-only");
  const verifyOnly =
    urlParams.get("verifyOnly") === "1" ||
    urlParams.get("mode") === "verify-only" ||
    hasFlag("--verify-only");
  const keepOpenParam = urlParams.get("keepOpen") ?? getArg("--keep-open");
  const hasExplicitSpaceId =
    spaceIdRaw !== null && spaceIdRaw !== undefined && String(spaceIdRaw).trim() !== "";
  const isEphemeralFixture = Boolean(fixtureUrl && !hasExplicitSpaceId && !stateFileRaw);
  const keepOpen = isEphemeralFixture
    ? keepOpenParam === "1" || hasFlag("--keep-open")
    : keepOpenParam === null
      ? true
      : keepOpenParam !== "0";

  if (fixtureUrl && !fixtureUrl.startsWith("file:///")) {
    throw new Error("SPEC_ARG_ERROR: fixtureUrl must be a local file:/// URL when provided.");
  }

  return {
    specPath,
    expectedHash,
    spaceIdRaw,
    spaceName,
    fixtureUrl,
    dryRun,
    saveDraftOnly,
    verifyOnly,
    keepOpen,
    isEphemeralFixture,
    hasExplicitStateFile: Boolean(stateFileRaw),
    stateFilePath: resolveStateFilePath(stateFileRaw),
  };
}

export function canonicalJson(val) {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return "[" + val.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const keys = Object.keys(val).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(val[k])).join(",") +
    "}"
  );
}

async function sha256File(filePath) {
  const st = await fs.stat(filePath);
  if (!st.isFile()) {
    throw new Error(`ATTACHMENT_INVALID: Not a regular file: ${filePath}`);
  }
  const buf = await fs.readFile(filePath);
  const hex = crypto.createHash("sha256").update(buf).digest("hex");
  return { sizeBytes: st.size, sha256: hex };
}

function assertCleanString(fieldName, val, { allowNewlines = false, checkDatamarks = false } = {}) {
  if (typeof val !== "string") {
    throw new Error(`SPEC_SCHEMA_ERROR: '${fieldName}' must be a string.`);
  }
  if (TAINT_MARKER_RE.test(val)) {
    throw new Error(
      `TAINT_BOUNDARY_VIOLATION: '${fieldName}' contains Spotlighting UNTRUSTED_MAIL_BODY marker.`
    );
  }
  if (checkDatamarks && DATAMARK_BLOCK_RE.test(val)) {
    throw new Error(
      `TAINT_BOUNDARY_VIOLATION: '${fieldName}' contains multi-line '^ ' Spotlighting datamarks.`
    );
  }
  if (!allowNewlines && /[\r\n\0]/.test(val)) {
    throw new Error(`SPEC_SCHEMA_ERROR: '${fieldName}' contains forbidden CR/LF/NUL characters.`);
  }
}

export async function verifySpecAndAttachmentsOnDisk(specPath, expectedHash) {
  if (!specPath || !path.isAbsolute(specPath)) {
    throw new Error("SPEC_ARG_ERROR: Missing or non-absolute ?spec=<path> parameter.");
  }
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new Error(
      "SPEC_ARG_ERROR: Missing or malformed ?hash=<64_hex_sha256> parameter."
    );
  }

  let rawText;
  try {
    rawText = await fs.readFile(specPath, "utf8");
  } catch (err) {
    throw new Error(`SPEC_READ_ERROR: Cannot read spec file '${specPath}': ${err.message}`);
  }

  let spec;
  try {
    spec = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`SPEC_PARSE_ERROR: Invalid JSON in '${specPath}': ${err.message}`);
  }

  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error("SPEC_SCHEMA_ERROR: Root JSON value must be an object.");
  }
  if (spec.schema_version !== EXPECTED_SCHEMA) {
    throw new Error(
      `SPEC_SCHEMA_ERROR: Unsupported schema_version '${spec.schema_version}' (expected '${EXPECTED_SCHEMA}').`
    );
  }
  if (typeof spec.spec_sha256 !== "string" || spec.spec_sha256.toLowerCase() !== expectedHash) {
    throw new Error(
      `SPEC_HASH_MISMATCH: Embedded spec_sha256 ('${spec.spec_sha256}') does not match expected hash ('${expectedHash}').`
    );
  }

  const payloadWithoutHash = {};
  for (const [k, v] of Object.entries(spec)) {
    if (k !== "spec_sha256") {
      payloadWithoutHash[k] = v;
    }
  }
  const canonicalStr = canonicalJson(payloadWithoutHash);
  const recomputedSpecHash = crypto
    .createHash("sha256")
    .update(Buffer.from(canonicalStr, "utf8"))
    .digest("hex");

  if (recomputedSpecHash !== expectedHash) {
    throw new Error(
      `SPEC_HASH_MISMATCH: Recomputed canonical SHA-256 ('${recomputedSpecHash}') != expected ('${expectedHash}'). Spec was modified after approval!`
    );
  }

  if (!VALID_ACTIONS.has(spec.action)) {
    throw new Error(`SPEC_SCHEMA_ERROR: Invalid action '${spec.action}'.`);
  }
  if (spec.allow_forwarded_attachments === true && spec.action !== "forward") {
    throw new Error(
      "SPEC_SCHEMA_ERROR: allow_forwarded_attachments can only be true when action is 'forward'."
    );
  }
  if (spec.action === "compose") {
    if (spec.reply_row_index !== null && spec.reply_row_index !== undefined) {
      throw new Error("SPEC_SCHEMA_ERROR: reply_row_index must be null for compose.");
    }
  } else if (!Number.isInteger(spec.reply_row_index) || spec.reply_row_index < 0) {
    throw new Error(
      `SPEC_SCHEMA_ERROR: Action '${spec.action}' requires non-negative integer reply_row_index.`
    );
  }

  for (const listName of ["to", "cc", "bcc"]) {
    if (!Array.isArray(spec[listName])) {
      throw new Error(`SPEC_SCHEMA_ERROR: '${listName}' must be an array.`);
    }
    for (const addr of spec[listName]) {
      assertCleanString(listName, addr, { allowNewlines: false });
      if (!EMAIL_RE.test(addr)) {
        throw new Error(`SPEC_SCHEMA_ERROR: Invalid recipient address in '${listName}': '${addr}'.`);
      }
      const [localPart, domainPart] = addr.split("@");
      if (localPart.length === 1 && !/^[A-Za-z0-9]$/.test(localPart)) {
        throw new Error(
          `SPEC_SCHEMA_ERROR: Single-character local-part must be alphanumeric in '${addr}'.`
        );
      }
      if (domainPart.toLowerCase() === "kp" || domainPart.toLowerCase().endsWith(".kp")) {
        throw new Error(
          `SPEC_SCHEMA_ERROR: Blocked recipient domain (.kp prohibited by kmmbox): '${addr}'.`
        );
      }
    }
  }
  if (spec.to.length === 0) {
    throw new Error(
      "DRAFT_NEEDS_RECIPIENT_OR_SUBJECT: SPEC_SCHEMA_ERROR: 'to' must contain at least one recipient (kmmbox mailwrite.js requires non-empty 'to' and 'subject' even for 임시저장)."
    );
  }

  assertCleanString("subject", spec.subject, { allowNewlines: false });
  if (!spec.subject.trim()) {
    throw new Error(
      "DRAFT_NEEDS_RECIPIENT_OR_SUBJECT: SPEC_SCHEMA_ERROR: 'subject' cannot be empty (kmmbox mailwrite.js requires non-empty 'to' and 'subject' even for 임시저장)."
    );
  }
  if (spec.subject.trim().length > MAX_SUBJECT_LENGTH) {
    throw new Error(
      `SPEC_SCHEMA_ERROR: 'subject' exceeds kmmbox limit of ${MAX_SUBJECT_LENGTH} chars.`
    );
  }
  assertCleanString("body_plain", spec.body_plain, { allowNewlines: true, checkDatamarks: true });

  if (!Array.isArray(spec.attachments)) {
    throw new Error("SPEC_SCHEMA_ERROR: 'attachments' must be an array.");
  }
  for (const att of spec.attachments) {
    if (!att || typeof att !== "object") {
      throw new Error("ATTACHMENT_INVALID: Attachment entry must be an object.");
    }
    assertCleanString("attachment.path", att.path, { allowNewlines: false });
    assertCleanString("attachment.filename", att.filename, { allowNewlines: false });
    if (CLOSED_DOC_EXT_RE.test(att.filename)) {
      throw new Error(
        `CLOSED_DOC_FORMAT_BLOCKED: '${att.filename}' uses a closed format (.hwp/.doc/.xls/.ppt/.egg) blocked by 공직자통합메일.`
      );
    }
    if (!/^[0-9a-f]{64}$/.test(String(att.sha256 || "").toLowerCase())) {
      throw new Error(`ATTACHMENT_INVALID: Missing/invalid sha256 for '${att.filename}'.`);
    }
    let diskInfo;
    try {
      diskInfo = await sha256File(att.path);
    } catch (err) {
      throw new Error(
        `ATTACHMENT_HASH_MISMATCH: Cannot verify attachment '${att.path}': ${err.message}`
      );
    }
    if (diskInfo.sizeBytes !== att.size_bytes) {
      throw new Error(
        `ATTACHMENT_HASH_MISMATCH: File size changed for '${att.filename}' (expected ${att.size_bytes}, actual ${diskInfo.sizeBytes}).`
      );
    }
    if (diskInfo.sha256 !== att.sha256.toLowerCase()) {
      throw new Error(
        `ATTACHMENT_HASH_MISMATCH: SHA-256 mismatch for '${att.filename}' (expected ${att.sha256}, actual ${diskInfo.sha256}).`
      );
    }
  }

  return spec;
}

export function escapePlainTextToSafeEditorHtml(plainText, markerToken = "1") {
  const esc = (s) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  const safeTok = String(markerToken || "1").replace(/[^0-9a-zA-Z_-]/g, "") || "1";
  const normalized = String(plainText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = normalized.split("\n").map((line) => (line.length > 0 ? esc(line) : "<br>"));
  return `<div data-cdi-approved-body="${safeTok}">${lines.join("<br>")}</div>`;
}

async function dismissDialogs(page, maxDialogs = 4) {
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
          // CommonHandler.cancelBubble(e) dereferences e.stopPropagation without null check
          window.loginIpInfo.close({
            stopPropagation() {},
            preventDefault() {},
            cancelBubble: false,
          });
        } catch {}
      }
      // Prevent deferred 600ms execute() or banner-close callbacks from re-showing the modal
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

    return {
      dismissed: wasVisible,
      stillVisible: isShown(ipinfo) || isShown(overlay),
    };
  });
}

async function ensureMailListTabVisible(page) {
  const needsSwitch = await page.evaluate(() => {
    const listTab = document.getElementById("r3-tap-wrap__maillist");
    const firstRow = document.querySelector(".x-grid3-row");
    const replyBtn = document.querySelector("table#r3-list-btn-reply button");
    if (!listTab) return false;
    const isActive = listTab.classList.contains("x-tab-strip-active");
    const refEl = replyBtn || firstRow;
    const rect = refEl?.getBoundingClientRect();
    const hidden = !rect || rect.width === 0 || rect.height === 0;
    return !isActive || hidden;
  });
  if (needsSwitch) {
    await page.click("#r3-tap-wrap__maillist", { label: "activate maillist tab" });
    await page.waitForSelector(".x-grid3-row", { state: "visible", timeout: 8000 });
    await page.waitForTimeout(250);
  }
}

async function markExistingEditorStale(page) {
  await page.evaluate(() => {
    const ifr = document.querySelector("iframe#tx_canvas_wysiwyg");
    if (ifr?.contentDocument) {
      ifr.contentDocument.__cdiStaleEditor = true;
    }
  });
}

async function waitForFreshComposeEditor(page) {
  await page.waitForSelector("textarea#toInput", { state: "visible", timeout: 10000 });
  await page.waitForSelector("iframe#tx_canvas_wysiwyg", { state: "visible", timeout: 10000 });
  try {
    await page.waitForFunction(
      () => {
        const ifr = document.querySelector("iframe#tx_canvas_wysiwyg");
        const doc = ifr?.contentDocument;
        if (!doc || !doc.body || doc.__cdiStaleEditor) return false;
        if (window.MailWritePanel && "htmlEditor" in window.MailWritePanel) {
          return Boolean(window.MailWritePanel.htmlEditor);
        }
        return doc.readyState === "complete";
      },
      undefined,
      { timeout: 6000 }
    );
  } catch {
    await page.waitForTimeout(600);
  }
  await page.waitForTimeout(300);
}

async function handlePostSubmitModalsAndVerify(page, { isSaveDraft }) {
  const allDialogs = [];
  await page.waitForTimeout(350);
  allDialogs.push(...(await dismissDialogs(page)));

  // 1. Handle #popup-dongbo ('동보발송 주의 안내' shown when total recipients > 1)
  const hasDongbo = await page.evaluate(() => {
    const el = document.getElementById("popup-dongbo");
    if (!el) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden";
  });
  if (hasDongbo) {
    const targetBtnLabel = isSaveDraft ? "동보저장" : "동보발송";
    await page.click(`#popup-dongbo button:has-text("${targetBtnLabel}")`, {
      label: `confirm ${targetBtnLabel} in popup-dongbo`,
    });
    await page.waitForTimeout(400);
    allDialogs.push(...(await dismissDialogs(page)));
  }

  await page.waitForTimeout(1400);
  allDialogs.push(...(await dismissDialogs(page)));

  // 2. Detect blocking ExtJS modals (#popup-closedoc, #popup-secure, R3.Msg error dialogs)
  const modalStatus = await page.evaluate(() => {
    const isVis = (el) => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
    };
    const closedoc = document.getElementById("popup-closedoc");
    if (isVis(closedoc)) {
      return {
        blocked: "CLOSED_DOC",
        text: (closedoc.innerText || "").replace(/\s+/g, " ").trim(),
      };
    }
    const secure = document.getElementById("popup-secure");
    if (isVis(secure)) {
      return {
        blocked: "PII_WARNING",
        text: (secure.innerText || "").replace(/\s+/g, " ").trim(),
      };
    }
    const dongboStill = document.getElementById("popup-dongbo");
    if (isVis(dongboStill)) {
      return {
        blocked: "DONGBO_UNRESOLVED",
        text: (dongboStill.innerText || "").replace(/\s+/g, " ").trim(),
      };
    }
    const errDlg = document.querySelector(".x-window-dlg");
    if (isVis(errDlg)) {
      return {
        blocked: "EXT_MSG_DIALOG",
        text: (errDlg.innerText || "").replace(/\s+/g, " ").trim(),
      };
    }
    const draftSavedModal = document.getElementById("draft-save-form");
    return {
      blocked: null,
      draftSavedModalVisible: isVis(draftSavedModal),
    };
  });

  if (modalStatus.blocked === "CLOSED_DOC") {
    throw new Error(`SEND_BLOCKED_CLOSED_DOC: ${modalStatus.text}`);
  }
  if (modalStatus.blocked === "PII_WARNING") {
    throw new Error(
      `SEND_BLOCKED_PII_CONFIRM_REQUIRED: kmmbox detected potential Resident Registration Number PII in body ('${modalStatus.text}'). Mask PII (****) and re-prepare spec.`
    );
  }
  if (modalStatus.blocked) {
    if (/(받는 사람을 입력하세요|제목을 입력하세요)/.test(modalStatus.text || "")) {
      throw new Error(`DRAFT_NEEDS_RECIPIENT_OR_SUBJECT: ${modalStatus.text}`);
    }
    throw new Error(`SEND_BLOCKED_MODAL (${modalStatus.blocked}): ${modalStatus.text}`);
  }

  // 3. Check if any native alert reported a validation/server failure
  for (const d of allDialogs) {
    const msg = d.message || "";
    if (d.type === "alert" && /(받는 사람을 입력하세요|제목을 입력하세요)/.test(msg)) {
      throw new Error(`DRAFT_NEEDS_RECIPIENT_OR_SUBJECT: ${msg}`);
    }
    if (
      d.type === "alert" &&
      /(유효하지 않는 주소|불가능|실패|초과|입력하세요|입력가능합니다)/.test(msg)
    ) {
      throw new Error(`SEND_VALIDATION_ALERT: ${msg}`);
    }
  }

  return allDialogs.map((d) => d.message);
}

async function executeMain() {
  const {
    specPath,
    expectedHash,
    spaceIdRaw,
    spaceName,
    fixtureUrl,
    dryRun,
    saveDraftOnly,
    verifyOnly,
    keepOpen,
    isEphemeralFixture,
    hasExplicitStateFile,
    stateFilePath,
  } = parseInputs();

  // Gate 1: Full offline cryptographic & schema verification before touching any browser
  const spec = await verifySpecAndAttachmentsOnDisk(specPath, expectedHash);

  if (verifyOnly) {
    console.log(
      JSON.stringify({
        status: "VERIFIED_OFFLINE",
        spec_sha256: spec.spec_sha256,
        action: spec.action,
        to: spec.to,
        cc: spec.cc,
        bcc: spec.bcc,
        subject: spec.subject,
        attachmentCount: spec.attachments.length,
        allowForwardedAttachments: Boolean(spec.allow_forwarded_attachments),
      })
    );
    return;
  }

  if (typeof globalThis.taskSpace !== "function") {
    throw new Error(
      "BROWSER_RUNTIME_REQUIRED: Run inside `ego-browser nodejs` (or pass --verify-only for offline hash verification)."
    );
  }

  let requestedSpaceId = null;
  if (spaceIdRaw !== null && spaceIdRaw !== undefined && String(spaceIdRaw).trim() !== "") {
    requestedSpaceId = Number.parseInt(String(spaceIdRaw), 10);
    if (!Number.isInteger(requestedSpaceId) || requestedSpaceId < 0) {
      throw new Error(`Invalid spaceId '${spaceIdRaw}': expected positive integer.`);
    }
    if (requestedSpaceId === 0) {
      throw new Error("Core Guardrail violation: refusing to access user-owned Space 0.");
    }
  }

  let task;
  let page;
  let reusedWarmTab = false;
  const shouldPersistState = !fixtureUrl || hasExplicitStateFile;
  const fgLock = shouldPersistState
    ? await acquireForegroundLock(stateFilePath, `send_approved_spec:${spec.action}`)
    : null;

  if (isEphemeralFixture) {
    try {
      const ephName = `korea-mail-send-fixture-${Date.now()}`;
      task = await taskSpace(ephName);
      if (task.spaceId === 0) {
        throw new Error("Core Guardrail violation: resolved TaskSpace is 0.");
      }
      const pages = await task.pages();
      page = pages[0] ?? task.page("p1");
    } catch (err) {
      await releaseForegroundLock(fgLock);
      throw err;
    }
  } else {
    try {
      const acquired = await acquireWarmSession({
        requestedSpaceId,
        stateFilePath,
        spaceName: spaceName || DEFAULT_AGENT_SPACE_NAME,
        createIfMissing: true,
        preferSavedSpace: true,
      });
      task = acquired.task;
      page = acquired.page;
      reusedWarmTab = acquired.reusedWarmTab;
    } catch (err) {
      await releaseForegroundLock(fgLock);
      throw err;
    }
  }

  let shouldKeepWarm = keepOpen;

  try {
    if (fixtureUrl) {
      await dismissDialogs(page);
      const curUrl = await page.url();
      if (curUrl !== fixtureUrl) {
        await page.goto(fixtureUrl, { timeout: 15000 });
        await page.waitForLoadState();
        await page.waitForTimeout(300);
      }
      await dismissDialogs(page);
    } else {
      const preDialogs = await dismissDialogs(page);
      const hadPreLogout = preDialogs.some((d) => isAutoLogoutDialogMessage(d.message));
      const curUrl = await page.url();
      const initDialogs = [...preDialogs];
      if (!hadPreLogout && !curUrl.startsWith("https://kmmbox.korea.kr/mail/")) {
        await page.goto("https://kmmbox.korea.kr/mail/mainframe", { timeout: 20000 });
        await page.waitForTimeout(1500);
        const navDialogs = await dismissDialogs(page);
        initDialogs.push(...navDialogs);
      }
      const hasLogoutDialog = initDialogs.some((d) => isAutoLogoutDialogMessage(d.message));
      const activeUrl = await page.url();
      const isLoggedIn =
        !hasLogoutDialog &&
        activeUrl.startsWith("https://kmmbox.korea.kr/mail/") &&
        !activeUrl.includes("login");

      if (!isLoggedIn) {
        shouldKeepWarm = false;
        if (shouldPersistState) {
          await writeSessionState(
            {
              status: "DISCONNECTED_BY_SERVER",
              spaceId: null,
              pageLabel: null,
              currentUrl: activeUrl,
              lastVerifiedAt: new Date().toISOString(),
              reason: SERVER_DISCONNECTED_REASON,
            },
            stateFilePath
          );
        }
        console.log(
          JSON.stringify({
            ok: false,
            status: "SESSION_EXPIRED",
            error_code: "SESSION_EXPIRED",
            sessionStatus: "DISCONNECTED_BY_SERVER",
            reason: SERVER_DISCONNECTED_REASON,
            taskSpaceId: task.spaceId,
            url: activeUrl,
            dialogMsgs: initDialogs.map((d) => d.message),
            keptWarmTab: false,
          })
        );
        if (globalThis.process) {
          globalThis.process.exitCode = 2;
        }
        return;
      }
    }

    // Auto-dismiss IP-change notice (#login-ipinfo-overlay / #login-ipinfo) so it cannot block toolbar/grid clicks
    await dismissLoginIpInfoOverlay(page);

    // Open compose / reply / replyall / forward
    if (spec.action === "compose") {
      await markExistingEditorStale(page);
      await page
        .evaluate(() => {
          document
            .querySelector(".x-btn-r3-mailwrite button")
            ?.scrollIntoView?.({ block: "center", inline: "nearest" });
        })
        .catch(() => {});
      await page.click(".x-btn-r3-mailwrite button", { label: "open compose tab" });
      await page.waitForTimeout(400);
      // Dismiss native confirm("메일쓰기 탭을 닫으시겠습니까?...") if a previous compose tab was open
      await dismissDialogs(page);
    } else {
      await ensureMailListTabVisible(page);

      const rowIdx = spec.reply_row_index;
      // Uncheck any previously selected rows so only the exact approved row is acted upon
      const prevSelectedIndices = await page.evaluate(() => {
        return Array.from(document.querySelectorAll(".x-grid3-row"))
          .map((r, idx) => (r.classList.contains("x-grid3-row-selected") ? idx : -1))
          .filter((idx) => idx >= 0);
      });
      for (const selIdx of prevSelectedIndices) {
        if (selIdx !== rowIdx) {
          await page.click(`.x-grid3-row .x-grid3-row-checker >> nth=${selIdx}`, {
            label: "uncheck previous mail row",
          });
        }
      }

      const rowInfo = await page.evaluate((idx) => {
        const rows = Array.from(document.querySelectorAll(".x-grid3-row"));
        const target = rows[idx];
        if (!target) return { exists: false, totalRows: rows.length };
        return {
          exists: true,
          isSelected: target.classList.contains("x-grid3-row-selected"),
          subject: (target.querySelector(".x-grid3-col-subject")?.innerText || "").trim(),
        };
      }, rowIdx);

      if (!rowInfo.exists) {
        throw new Error(
          `ROW_OUT_OF_RANGE: reply_row_index ${rowIdx} not found (visible rows: ${rowInfo.totalRows}).`
        );
      }
      if (
        spec.expected_row_subject &&
        !rowInfo.subject.includes(spec.expected_row_subject)
      ) {
        throw new Error(
          `ROW_SUBJECT_MISMATCH: Row ${rowIdx} subject '${rowInfo.subject}' does not match expected '${spec.expected_row_subject}'.`
        );
      }

      if (!rowInfo.isSelected) {
        await page.click(`.x-grid3-row .x-grid3-row-checker >> nth=${rowIdx}`, {
          label: "select target mail row",
        });
      }

      await markExistingEditorStale(page);
      const btnSelectorMap = {
        reply: "table#r3-list-btn-reply button",
        replyall: "table#r3-list-btn-replyall button",
        forward: "table#r3-list-btn-forward button",
      };
      await page.click(btnSelectorMap[spec.action], {
        label: `open ${spec.action} editor`,
      });
      await page.waitForTimeout(400);
      await dismissDialogs(page);
    }

    await waitForFreshComposeEditor(page);

    if (dryRun) {
      // Prevent kmmbox background auto-save timer from saving a draft if keepOpen=1
      await page.evaluate(() => {
        if (window.tpid) clearInterval(window.tpid);
      });
    }

    // Clear any pre-existing unapproved recipient chips (defends against spoofed Reply-To/Cc in reply/replyall)
    await page.evaluate(() => {
      for (const wrapperId of ["to", "cc", "bcc"]) {
        const ul = document.getElementById(wrapperId);
        if (!ul) continue;
        for (const rm of Array.from(ul.querySelectorAll("a.adricon.remove"))) {
          rm.click();
        }
      }
      for (const taId of ["toInput", "ccInput", "bccInput"]) {
        const ta = document.getElementById(taId);
        if (ta) ta.value = "";
      }
    });
    await page.waitForTimeout(200);

    // Commit exact approved recipients via focus -> fill -> dismiss autocomplete -> blur
    const commitRecipients = async (taSelector, list, fieldLabel) => {
      if (list.length === 0) return;
      await page.click(taSelector, { label: `focus ${fieldLabel} input` });
      await page.fill(taSelector, list.join(", "));
      try {
        await page.press(taSelector, "Escape");
      } catch {}
      await page.click("input#subject", { label: `commit ${fieldLabel} recipient chips` });
      await page.waitForTimeout(250);
    };

    await commitRecipients("textarea#toInput", spec.to, "To");
    await commitRecipients("textarea#ccInput", spec.cc, "Cc");
    await commitRecipients("textarea#bccInput", spec.bcc, "Bcc");

    await page.fill("input#subject", spec.subject);

    // Safely HTML-escape plain-text body into DaumEditor WYSIWYG iframe using a random per-run marker
    const bodyMarker = crypto.randomBytes(8).toString("hex");
    const safeBodyHtml = escapePlainTextToSafeEditorHtml(spec.body_plain, bodyMarker);
    await page.evaluate(
      ({ injectedHtml, action }) => {
        const iframe = document.querySelector("iframe#tx_canvas_wysiwyg");
        const body = iframe?.contentDocument?.body;
        if (!body) {
          throw new Error("tx_canvas_wysiwyg contentDocument.body not ready");
        }
        body.focus();
        // Strip any pre-existing data-cdi-approved-body attributes (e.g. inside untrusted quoted reply/forward HTML!)
        for (const el of Array.from(body.querySelectorAll("[data-cdi-approved-body]"))) {
          el.removeAttribute("data-cdi-approved-body");
        }
        if (action === "compose") {
          // Preserve only user's signature container if configured; wipe any dirty unapproved body remnants
          const signEl = body.querySelector("#tx-sign, .tx-sign, #sign");
          const signHtml = signEl ? signEl.outerHTML : "";
          body.innerHTML = injectedHtml + signHtml;
        } else {
          // Prepend at very top of reply/forward body, never inside quoted content
          body.insertAdjacentHTML("afterbegin", injectedHtml);
        }
      },
      { injectedHtml: safeBodyHtml, action: spec.action }
    );

    // Inspect pre-existing attachments in compose store (carried-over forward attachments or leftover state)
    const preAttachInfo = await page.evaluate(({ action }) => {
      const store = window.MailWritePanel?.fileUpload?.grid?.store;
      const getStoreFiles = () =>
        store?.data?.items
          ? Array.from(store.data.items)
              .map((it) => String(it?.data?.fileName || "").trim())
              .filter(Boolean)
          : [];
      let files = getStoreFiles();
      if (action !== "forward" && files.length > 0 && typeof store?.removeAll === "function") {
        store.removeAll();
        files = getStoreFiles();
      }
      return { hasStore: Boolean(store), files };
    }, { action: spec.action });

    const carriedOverAttachments = preAttachInfo.files;
    if (carriedOverAttachments.length > 0) {
      if (spec.action !== "forward") {
        throw new Error(
          `UNAPPROVED_PREEXISTING_ATTACHMENTS: Unexpected pre-loaded attachments in ${spec.action}: ${JSON.stringify(carriedOverAttachments)}`
        );
      }
      if (!spec.allow_forwarded_attachments) {
        throw new Error(
          `UNAPPROVED_FORWARDED_ATTACHMENTS: Forwarded mail carries over original attachment(s) ${JSON.stringify(carriedOverAttachments)}. Re-run prepare_send_spec.py with --allow-forwarded-attachments and obtain explicit user approval first.`
        );
      }
      for (const fn of carriedOverAttachments) {
        if (/\.(?:doc|xls|hwp|ppt|egg)$/i.test(fn)) {
          throw new Error(
            `CLOSED_DOC_FORMAT_BLOCKED: Forwarded original attachment '${fn}' uses a closed format (.hwp/.doc/.xls/.ppt/.egg) blocked by 공직자통합메일.`
          );
        }
      }
    }

    // Gate 1B: Re-verify spec & attachment SHA-256 immediately before attachment upload / send (TOCTOU defense)
    await verifySpecAndAttachmentsOnDisk(specPath, expectedHash);

    if (spec.attachments.length > 0 && !dryRun) {
      const chooserPromise = page.waitForFileChooser({ timeout: 10000 });
      await page.click("table#attach button", { label: "open attachment file chooser" });
      const chooser = await chooserPromise;
      const chooserRes = await chooser.setFiles(spec.attachments.map((a) => a.path));
      if (chooserRes?.dialog) {
        await dismissDialogs(page);
      }
      await page.waitForTimeout(1500);
    }

    // Gate 2: DOM Read-Back Invariant Check
    const domReadback = await page.evaluate((marker) => {
      const extractAddr = (raw) => {
        const s = String(raw || "").trim();
        const m = s.match(/<\s*([^<>\s]+)\s*>/);
        return (m ? m[1] : s).toLowerCase();
      };
      const readChips = (name) =>
        Array.from(document.querySelectorAll(`input[name="${name}"]`)).map((el) =>
          extractAddr(el.value)
        );
      const subj = document.querySelector("input#subject")?.value ?? "";
      const ifrDoc = document.querySelector("iframe#tx_canvas_wysiwyg")?.contentDocument;
      const bodyWrappers = ifrDoc
        ? Array.from(ifrDoc.querySelectorAll(`div[data-cdi-approved-body="${marker}"]`))
        : [];
      const bodyWrapper = bodyWrappers.length === 1 ? bodyWrappers[0] : null;
      const isTopFirstChild = Boolean(
        bodyWrapper && ifrDoc?.body?.firstElementChild === bodyWrapper
      );
      const hasScriptOrIframe = Boolean(
        bodyWrapper?.querySelector("script, iframe, object, embed, style, link")
      );
      const attachInputExists = Boolean(
        document.querySelector("table#attach button") &&
          document.querySelector('input[name="fileupload-form"]')
      );
      const store = window.MailWritePanel?.fileUpload?.grid?.store;
      const storeFiles = store?.data?.items
        ? Array.from(store.data.items)
            .map((it) => String(it?.data?.fileName || "").trim())
            .filter(Boolean)
        : null;

      return {
        to: readChips("to"),
        cc: readChips("cc"),
        bcc: readChips("bcc"),
        subject: subj,
        hasBodyWrapper: Boolean(bodyWrapper),
        isTopFirstChild,
        bodyWrapperText: bodyWrapper?.innerText ?? "",
        hasScriptOrIframe,
        attachInputExists,
        storeFiles,
      };
    }, bodyMarker);

    const sameAddrList = (actual, expected) =>
      actual.length === expected.length &&
      actual.every((val, i) => val === expected[i].toLowerCase());

    if (!sameAddrList(domReadback.to, spec.to)) {
      throw new Error(
        `DOM_INVARIANT_MISMATCH: Committed 'to' chips ${JSON.stringify(domReadback.to)} != approved ${JSON.stringify(spec.to)}`
      );
    }
    if (!sameAddrList(domReadback.cc, spec.cc)) {
      throw new Error(
        `DOM_INVARIANT_MISMATCH: Committed 'cc' chips ${JSON.stringify(domReadback.cc)} != approved ${JSON.stringify(spec.cc)}`
      );
    }
    if (!sameAddrList(domReadback.bcc, spec.bcc)) {
      throw new Error(
        `DOM_INVARIANT_MISMATCH: Committed 'bcc' chips ${JSON.stringify(domReadback.bcc)} != approved ${JSON.stringify(spec.bcc)}`
      );
    }
    if (domReadback.subject !== spec.subject) {
      throw new Error(
        `DOM_INVARIANT_MISMATCH: Subject '${domReadback.subject}' != approved '${spec.subject}'`
      );
    }
    if (
      !domReadback.hasBodyWrapper ||
      !domReadback.isTopFirstChild ||
      domReadback.hasScriptOrIframe
    ) {
      throw new Error(
        "DOM_INVARIANT_MISMATCH: Safe body container missing, not first child, or contaminated."
      );
    }
    if (spec.attachments.length > 0 && !domReadback.attachInputExists) {
      throw new Error("DOM_INVARIANT_MISMATCH: Compose attachment control not found.");
    }
    if (!dryRun && Array.isArray(domReadback.storeFiles)) {
      const expectedFiles = [...carriedOverAttachments, ...spec.attachments.map((a) => a.filename)];
      const sameFiles =
        domReadback.storeFiles.length === expectedFiles.length &&
        expectedFiles.every((fn) => domReadback.storeFiles.includes(fn));
      if (!sameFiles) {
        throw new Error(
          `ATTACHMENT_DOM_MISMATCH: Compose attachment store ${JSON.stringify(domReadback.storeFiles)} != approved ${JSON.stringify(expectedFiles)}`
        );
      }
    }

    if (dryRun) {
      if (shouldPersistState) {
        await writeSessionState(
          {
            status: "ACTIVE",
            spaceId: shouldKeepWarm ? task.spaceId : null,
            pageLabel: shouldKeepWarm ? page.label || "p1" : null,
            currentUrl: await page.url(),
            lastVerifiedAt: new Date().toISOString(),
            reason: null,
          },
          stateFilePath
        );
      }
      console.log(
        JSON.stringify({
          ok: true,
          status: "DRY_RUN_READY",
          taskSpaceId: task.spaceId,
          reusedWarmTab,
          keptWarmTab: shouldKeepWarm,
          sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
          spec_sha256: spec.spec_sha256,
          action: spec.action,
          verifiedDom: {
            to: domReadback.to,
            cc: domReadback.cc,
            bcc: domReadback.bcc,
            subject: domReadback.subject,
            bodyPreviewLength: domReadback.bodyWrapperText.length,
            attachControlReady: domReadback.attachInputExists,
            carriedOverAttachments,
          },
          sent: false,
          savedDraft: false,
        })
      );
      return;
    }

    if (saveDraftOnly) {
      await page
        .evaluate(() => {
          document
            .querySelector("table#save button")
            ?.scrollIntoView?.({ block: "center", inline: "nearest" });
        })
        .catch(() => {});
      await page.click("table#save button", { label: "save approved draft" });
      const saveDialogs = await handlePostSubmitModalsAndVerify(page, { isSaveDraft: true });
      if (shouldPersistState) {
        await writeSessionState(
          {
            status: "ACTIVE",
            spaceId: shouldKeepWarm ? task.spaceId : null,
            pageLabel: shouldKeepWarm ? page.label || "p1" : null,
            currentUrl: await page.url(),
            lastVerifiedAt: new Date().toISOString(),
            reason: null,
          },
          stateFilePath
        );
      }
      console.log(
        JSON.stringify({
          ok: true,
          status: "DRAFT_SAVED",
          taskSpaceId: task.spaceId,
          reusedWarmTab,
          keptWarmTab: shouldKeepWarm,
          sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
          spec_sha256: spec.spec_sha256,
          action: spec.action,
          carriedOverAttachments,
          dialogMsgs: saveDialogs,
          sent: false,
          savedDraft: true,
        })
      );
      return;
    }

    // Final send click (ONLY reached when dryRun=false && saveDraftOnly=false && all gates passed)
    await page
      .evaluate(() => {
        document
          .querySelector("table#send button")
          ?.scrollIntoView?.({ block: "center", inline: "nearest" });
      })
      .catch(() => {});
    await page.click("table#send button", { label: "send approved email" });
    const sendDialogs = await handlePostSubmitModalsAndVerify(page, { isSaveDraft: false });

    if (shouldPersistState) {
      await writeSessionState(
        {
          status: "ACTIVE",
          spaceId: shouldKeepWarm ? task.spaceId : null,
          pageLabel: shouldKeepWarm ? page.label || "p1" : null,
          currentUrl: await page.url(),
          lastVerifiedAt: new Date().toISOString(),
          reason: null,
        },
        stateFilePath
      );
    }

    console.log(
      JSON.stringify({
        ok: true,
        status: "SENT",
        taskSpaceId: task.spaceId,
        reusedWarmTab,
        keptWarmTab: shouldKeepWarm,
        sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
        spec_sha256: spec.spec_sha256,
        action: spec.action,
        to: spec.to,
        cc: spec.cc,
        bcc: spec.bcc,
        subject: spec.subject,
        attachmentCount: spec.attachments.length,
        carriedOverAttachments,
        dialogMsgs: sendDialogs,
        sent: true,
      })
    );
  } finally {
    try {
      await finishWarmSpace(task, page, { keepOpen: shouldKeepWarm });
    } finally {
      await releaseForegroundLock(fgLock);
    }
  }
}

// Run top-level execution unless imported purely as a library with ?lib=1
if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  await executeMain();
}
