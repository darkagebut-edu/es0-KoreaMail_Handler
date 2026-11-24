// Stage 2 CaMeL/FIDES Deterministic Send Gate (Part B): Verified Spec Executor
// for 공직자통합메일 (kmmbox.korea.kr/mail/mainframe)
//
// SECURITY INVARIANTS:
// 1. Must ONLY be invoked AFTER explicit in-session user approval of the summary
//    printed by scripts/prepare_send_spec.py.
// 2. Re-computes canonical spec_sha256 AND every attachment file's SHA-256 on disk
//    (blocking TOCTOU tampering of recipients, subject, body, or attached files).
// 3. Inserts body_plain ONLY after strict HTML escaping — never raw HTML.
// 4. Clears any pre-existing recipient chips (e.g. spoofed Reply-To/Cc in replyall)
//    and verifies committed input[name="to"|"cc"|"bcc"] DOM chips match the spec
//    before clicking save or send.
// 5. Never touches user-owned Space 0.
//
// Usage via ego-browser nodejs (remember process.env is NOT inherited):
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/korea-mail-handling/scripts/send_approved_spec.mjs?spec=C:/.../spec.json&hash=<64hex>&spaceId=7')"
// Safe non-sending modes:
//   Add &dryRun=1        -> verifies hashes + fills compose + checks DOM invariants WITHOUT saving or sending
//   Add &saveDraftOnly=1 -> verifies hashes + fills compose + clicks 임시저장 (never clicks 보내기)
//   Add &verifyOnly=1    -> runs offline cryptographic/schema verification only (no browser needed)

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const EXPECTED_SCHEMA = "korea-mail-send-spec/0.1.0";
const VALID_ACTIONS = new Set(["compose", "reply", "replyall", "forward"]);
const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const TAINT_MARKER_RE =
  /(?:<<<\s*(?:END_)?UNTRUSTED_MAIL_BODY_|UNTRUSTED_MAIL_BODY_[0-9a-f]{8,})/i;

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
  const dryRun = urlParams.get("dryRun") === "1" || urlParams.get("mode") === "dry-run" || hasFlag("--dry-run");
  const saveDraftOnly =
    urlParams.get("saveDraftOnly") === "1" ||
    urlParams.get("mode") === "save-draft" ||
    hasFlag("--save-draft-only");
  const verifyOnly =
    urlParams.get("verifyOnly") === "1" ||
    urlParams.get("mode") === "verify-only" ||
    hasFlag("--verify-only");
  const keepOpen = urlParams.get("keepOpen") === "1" || hasFlag("--keep-open");

  return { specPath, expectedHash, spaceIdRaw, dryRun, saveDraftOnly, verifyOnly, keepOpen };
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

function assertCleanString(fieldName, val, { allowNewlines = false } = {}) {
  if (typeof val !== "string") {
    throw new Error(`SPEC_SCHEMA_ERROR: '${fieldName}' must be a string.`);
  }
  if (TAINT_MARKER_RE.test(val)) {
    throw new Error(
      `TAINT_BOUNDARY_VIOLATION: '${fieldName}' contains Spotlighting UNTRUSTED_MAIL_BODY marker.`
    );
  }
  if (!allowNewlines && (/[\r\n\0]/.test(val))) {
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
    }
  }
  if (spec.to.length === 0) {
    throw new Error("SPEC_SCHEMA_ERROR: 'to' must contain at least one recipient.");
  }

  assertCleanString("subject", spec.subject, { allowNewlines: false });
  if (!spec.subject.trim()) {
    throw new Error("SPEC_SCHEMA_ERROR: 'subject' cannot be empty.");
  }
  assertCleanString("body_plain", spec.body_plain, { allowNewlines: true });

  if (!Array.isArray(spec.attachments)) {
    throw new Error("SPEC_SCHEMA_ERROR: 'attachments' must be an array.");
  }
  for (const att of spec.attachments) {
    if (!att || typeof att !== "object") {
      throw new Error("ATTACHMENT_INVALID: Attachment entry must be an object.");
    }
    assertCleanString("attachment.path", att.path, { allowNewlines: false });
    assertCleanString("attachment.filename", att.filename, { allowNewlines: false });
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

export function escapePlainTextToSafeEditorHtml(plainText) {
  const esc = (s) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  const normalized = String(plainText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = normalized.split("\n").map((line) => (line.length > 0 ? esc(line) : "<br>"));
  return `<div data-cdi-approved-body="1">${lines.join("<br>")}</div>`;
}

async function dismissDialogs(page, maxDialogs = 3) {
  const msgs = [];
  for (let i = 0; i < maxDialogs; i++) {
    try {
      const info = await page.info();
      if (info?.dialog) {
        msgs.push(info.dialog.message || "");
        await page.acceptDialog();
        await page.waitForTimeout(800);
        continue;
      }
    } catch (err) {
      if (err?.code === "EGO_PAGE_DIALOG_OPENED") {
        msgs.push(err.dialog?.message || "dialog");
        await page.acceptDialog();
        await page.waitForTimeout(800);
        continue;
      }
      throw err;
    }
    break;
  }
  return msgs;
}

async function executeMain() {
  const { specPath, expectedHash, spaceIdRaw, dryRun, saveDraftOnly, verifyOnly, keepOpen } =
    parseInputs();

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
  let createdEphemeralDryRunSpace = false;

  if (requestedSpaceId !== null) {
    const spaces = await listTaskSpaces();
    const entry = spaces.find((s) => s.id === requestedSpaceId);
    if (!entry) {
      throw new Error(`TaskSpace ${requestedSpaceId} does not exist.`);
    }
    if (entry.id === 0 || (entry.ownership === "user" && entry.createdBy === "user")) {
      throw new Error(
        `Core Guardrail violation: refusing to touch user-owned TaskSpace ${requestedSpaceId}.`
      );
    }
    task = await taskSpace(requestedSpaceId);
  } else if (dryRun) {
    task = await taskSpace("korea-mail-send-dryrun");
    createdEphemeralDryRunSpace = true;
  } else {
    task = await taskSpace("korea-mail-handling");
  }

  if (task.spaceId === 0) {
    throw new Error("Core Guardrail violation: resolved TaskSpace is 0.");
  }

  const pages = await task.pages();
  const page = pages[0] ?? task.page("p1");

  try {
    const curUrl = await page.url();
    if (!curUrl.startsWith("https://kmmbox.korea.kr/mail/")) {
      await page.goto("https://kmmbox.korea.kr/mail/mainframe", { timeout: 20000 });
      await page.waitForTimeout(1500);
    }
    const initDialogs = await dismissDialogs(page);
    const activeUrl = await page.url();
    const isLoggedIn =
      initDialogs.length === 0 &&
      activeUrl.startsWith("https://kmmbox.korea.kr/mail/") &&
      !activeUrl.includes("login");

    if (!isLoggedIn) {
      console.log(
        JSON.stringify({
          status: "SESSION_EXPIRED",
          taskSpaceId: task.spaceId,
          url: activeUrl,
          dialogMsgs: initDialogs,
        })
      );
      return;
    }

    // Open compose / reply / replyall / forward
    if (spec.action === "compose") {
      await page.click(".x-btn-r3-mailwrite button", { label: "open compose tab" });
      await page.waitForTimeout(500);
      // Dismiss native confirm("작성중인 메일이 있습니다...") if a previous compose tab was open
      await dismissDialogs(page);
    } else {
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

      const btnSelectorMap = {
        reply: "table#r3-list-btn-reply button",
        replyall: "table#r3-list-btn-replyall button",
        forward: "table#r3-list-btn-forward button",
      };
      await page.click(btnSelectorMap[spec.action], {
        label: `open ${spec.action} editor`,
      });
      await page.waitForTimeout(500);
      await dismissDialogs(page);
    }

    await page.waitForSelector("textarea#toInput", { state: "visible", timeout: 10000 });
    await page.waitForSelector("iframe#tx_canvas_wysiwyg", { state: "visible", timeout: 10000 });
    await page.waitForTimeout(600);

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

    // Commit exact approved recipients via focus -> fill -> blur
    await page.click("textarea#toInput", { label: "focus To input" });
    await page.fill("textarea#toInput", spec.to.join(", "));
    await page.click("input#subject", { label: "commit To recipient chips" });
    await page.waitForTimeout(250);

    if (spec.cc.length > 0) {
      await page.click("textarea#ccInput", { label: "focus Cc input" });
      await page.fill("textarea#ccInput", spec.cc.join(", "));
      await page.click("input#subject", { label: "commit Cc recipient chips" });
      await page.waitForTimeout(250);
    }

    if (spec.bcc.length > 0) {
      await page.click("textarea#bccInput", { label: "focus Bcc input" });
      await page.fill("textarea#bccInput", spec.bcc.join(", "));
      await page.click("input#subject", { label: "commit Bcc recipient chips" });
      await page.waitForTimeout(250);
    }

    await page.fill("input#subject", spec.subject);

    // Safely HTML-escape plain-text body into DaumEditor WYSIWYG iframe (NEVER raw HTML!)
    const safeBodyHtml = escapePlainTextToSafeEditorHtml(spec.body_plain);
    await page.evaluate((injectedHtml) => {
      const iframe = document.querySelector("iframe#tx_canvas_wysiwyg");
      const body = iframe?.contentDocument?.body;
      if (!body) {
        throw new Error("tx_canvas_wysiwyg contentDocument.body not ready");
      }
      body.focus();
      const existingApproved = body.querySelector('div[data-cdi-approved-body="1"]');
      if (existingApproved) {
        existingApproved.outerHTML = injectedHtml;
      } else {
        body.innerHTML = injectedHtml + body.innerHTML;
      }
    }, safeBodyHtml);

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
    const domReadback = await page.evaluate(() => {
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
      const bodyWrapper = ifrDoc?.querySelector('div[data-cdi-approved-body="1"]');
      const hasScriptOrIframe = Boolean(
        bodyWrapper?.querySelector("script, iframe, object, embed, style, link")
      );
      const attachInputExists = Boolean(
        document.querySelector("table#attach button") &&
          document.querySelector('input[name="fileupload-form"]')
      );
      return {
        to: readChips("to"),
        cc: readChips("cc"),
        bcc: readChips("bcc"),
        subject: subj,
        hasBodyWrapper: Boolean(bodyWrapper),
        bodyWrapperText: bodyWrapper?.innerText ?? "",
        hasScriptOrIframe,
        attachInputExists,
      };
    });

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
    if (!domReadback.hasBodyWrapper || domReadback.hasScriptOrIframe) {
      throw new Error("DOM_INVARIANT_MISMATCH: Safe body container missing or contaminated.");
    }
    if (spec.attachments.length > 0 && !domReadback.attachInputExists) {
      throw new Error("DOM_INVARIANT_MISMATCH: Compose attachment control not found.");
    }

    if (dryRun) {
      console.log(
        JSON.stringify({
          status: "DRY_RUN_READY",
          taskSpaceId: task.spaceId,
          spec_sha256: spec.spec_sha256,
          action: spec.action,
          verifiedDom: {
            to: domReadback.to,
            cc: domReadback.cc,
            bcc: domReadback.bcc,
            subject: domReadback.subject,
            bodyPreviewLength: domReadback.bodyWrapperText.length,
            attachControlReady: domReadback.attachInputExists,
          },
          sent: false,
          savedDraft: false,
        })
      );
      return;
    }

    if (saveDraftOnly) {
      await page.click("table#save button", { label: "save approved draft" });
      await page.waitForTimeout(1500);
      const saveDialogs = await dismissDialogs(page);
      console.log(
        JSON.stringify({
          status: "DRAFT_SAVED",
          taskSpaceId: task.spaceId,
          spec_sha256: spec.spec_sha256,
          action: spec.action,
          dialogMsgs: saveDialogs,
          sent: false,
          savedDraft: true,
        })
      );
      return;
    }

    // Final send click (ONLY reached when dryRun=false && saveDraftOnly=false && all gates passed)
    await page.click("table#send button", { label: "send approved email" });
    await page.waitForTimeout(2200);
    const sendDialogs = await dismissDialogs(page);

    console.log(
      JSON.stringify({
        status: "SENT",
        taskSpaceId: task.spaceId,
        spec_sha256: spec.spec_sha256,
        action: spec.action,
        to: spec.to,
        cc: spec.cc,
        bcc: spec.bcc,
        subject: spec.subject,
        attachmentCount: spec.attachments.length,
        dialogMsgs: sendDialogs,
        sent: true,
      })
    );
  } finally {
    if (createdEphemeralDryRunSpace && !keepOpen) {
      await task.finish({ keep: [] });
    }
  }
}

// Run top-level execution unless imported purely as a library with ?lib=1
if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  await executeMain();
}
