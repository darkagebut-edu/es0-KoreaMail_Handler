---
name: korea-mail-handling
description: Automate and manage 공직자통합메일 (https://mail.korea.kr / https://kmmbox.korea.kr/mail/mainframe) via ego-browser entirely inside Antigravity (including smartphone Web Remote, zero external channels). Uses hybrid session reuse + Keep-Alive as the 1st line of defense, dual-path in-session re-authentication when expired (ID/OTP for single-smartphone Web Remote and 모바일 공무원증 QR for secondary screens), and tiered user approval guardrails. Use when the user asks to check, search, summarize, draft, send, reply, forward, delete, organize, or keep alive 공직자통합메일.
---

# korea-mail-handling (공직자통합메일)

Automate `공직자통합메일` (`https://mail.korea.kr` / `https://kmmbox.korea.kr/mail/mainframe`) through `ego-browser` entirely within the Antigravity conversation session — including when the user connects remotely from a smartphone via Antigravity Web Remote. Zero external channels (no Discord, Telegram, Make, n8n, webhooks, or external bots).

## Core Guardrails (Non-Negotiable)

1. **Never disturb Space 0 (User's open tab):**
   - Never claim, navigate, modify, log out, or close the user's space (`id: 0`, `ownership: "user"`, or any user-owned space containing `공직자통합메일`).
   - Always create or reuse a dedicated agent `taskSpace("korea-mail-handling")` (or `taskSpace("korea-mail-keepalive")` for Keep-Alive). It automatically shares the Ego Lite profile session cookies without touching space 0.
2. **Tiered Approval Policy:**
   - **Auto-execute (Read-only):** List folders/inbox, check unread counts, search messages, read email bodies, inspect attachment metadata, summarize threads, and run session Keep-Alive.
   - **Explicit Confirmation Required (State-changing / Irreversible):**
     - **Compose / Send / Reply / Forward:** Show a clear draft preview (`받는 사람`, `참조`, `제목`, `본문`, `첨부파일`) and obtain explicit user approval in-session before clicking Send.
     - **Delete / Permanent Delete / Empty Trash:** List exact target emails (`제목`, `보낸 사람`, `날짜`) and obtain explicit user approval in-session before deleting.
     - **Bulk Move / Organize / Mark Spam:** List affected emails and destination folder, then obtain explicit user approval in-session before executing.
3. **Security & Compliance:**
   - Never attempt to solve or bypass CAPTCHA or keyboard security modules (TouchEn/nProtect/ASTx). If a CAPTCHA, `/installSecurity.jsp` redirect, or browser-owned security prompt appears, stop immediately and hand off cleanly to the user.
   - Never store passwords, certificate passphrases, or OTP codes/secrets in plaintext files or logs. One-time OTP numbers provided by the user in-session are used only in-memory for the immediate login call.

## Execution Pattern (`ego-browser` on Windows PowerShell)

Follow the `ego-browser` skill (`ego-browser skill` if needed):
- **Never** pass multi-line or double-quoted scripts to `-e` in PowerShell.
- Write each round as a standalone UTF-8 `.mjs` file (using the file tool, not PowerShell `Set-Content`/`Out-File`) under `<ARTIFACT_DIR>/scratch/korea-mail/` (e.g. `<ARTIFACT_DIR>/scratch/korea-mail/round-01.mjs`), and run:
  ```powershell
  ego-browser nodejs -e "await import('file:///<ARTIFACT_DIR>/scratch/korea-mail/round-01.mjs')"
  ```
- **Do NOT use `process.env` to pass values to `ego-browser nodejs`:** `ego-browser nodejs` runs inside the Ego Lite daemon process and does **not** inherit shell environment variables (`process.env.*` will be `undefined`). Pass ephemeral values (mail ID, 6-digit OTP) via ESM URL query parameters (`?id=...` or `?otp=...`) and read them with `new URL(import.meta.url).searchParams.get(...)` so secrets are never written into `.mjs` files on disk.
- Reuse the printed `taskSpaceId` across rounds in the same conversation.
- Do **not** call `task.finish()` while waiting for the user to scan a QR code, enter an OTP, or approve a draft/delete action (closing the page loses the QR session, hidden `#encVal` token, or draft state); call `await task.finish({ keep: [] })` only when the mail task is complete or cancelled.

---

## Defense Layer 1: Existing Session Reuse & Keep-Alive

### 1A. Hybrid Session Check (Always Run First)

Always check whether the shared Ego Lite profile already has an active `공직자통합메일` session before triggering login.

**Important behavior on `kmmbox.korea.kr/mail/mainframe`:**
When a session has expired (60+ minutes idle), loading `https://kmmbox.korea.kr/mail/mainframe` fires a synchronous JS `alert` (`"개인정보보호를 위하여 아래의 경우 자동 로그아웃되니 재로그인 하여 주십시오. (60분이상 미사용등)"`), which throws `EGO_PAGE_DIALOG_OPENED` on subsequent calls unless dismissed with `await page.acceptDialog()`.

```js
async function dismissDialogIfPresent(page) {
  try {
    const info = await page.info();
    if (info?.dialog) {
      const msg = info.dialog.message || "";
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return msg;
    }
  } catch (err) {
    if (err?.code === "EGO_PAGE_DIALOG_OPENED") {
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return err.dialog?.message || "dialog";
    }
    throw err;
  }
  return null;
}

const task = await taskSpace("korea-mail-handling");
const page = task.page("p1");

await page.goto("https://kmmbox.korea.kr/mail/mainframe", { timeout: 20000 });
await page.waitForTimeout(1500);
const alertMsg = await dismissDialogIfPresent(page);
const currentUrl = await page.url();

const isLoggedIn =
  !alertMsg &&
  currentUrl.startsWith("https://kmmbox.korea.kr/mail/") &&
  !currentUrl.includes("login");

console.log(
  JSON.stringify({
    status: isLoggedIn ? "LOGGED_IN" : "SESSION_EXPIRED",
    taskSpaceId: task.spaceId,
    url: currentUrl,
    alertMsg,
  })
);
if (isLoggedIn) {
  console.log(await page.snapshot());
}
```

If `LOGGED_IN`, proceed directly to **Step 3: Mail Operations & Cleanup**.

### 1B. Session Keep-Alive (For Smartphone Remote Access While Away from PC)

Because `공직자통합메일` automatically logs out after **60 minutes of inactivity**, keep a PC-logged-in session alive using the bundled script [`scripts/keepalive.mjs`](scripts/keepalive.mjs) paired with Antigravity's `schedule` tool:

1. **One-shot Keep-Alive run:**
   ```powershell
   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/korea-mail-handling/scripts/keepalive.mjs')"
   ```
   - Opens a dedicated `taskSpace("korea-mail-keepalive")` (never touches space 0).
   - Loads `https://kmmbox.korea.kr/mail/mainframe`, checks for the 60-minute expiry alert, and calls the official session-extension endpoint `POST /loginextend.json` (the same endpoint invoked by `timeoutChecker.js`'s `logoutExtend()` and 55-minute `timeOutConfirm` modal, returning `{"result":true}` when active and HTML when expired).
   - Prints JSON `{ status: "ALIVE" | "EXPIRED", extended, action, url, alertMsg, sessionTime, timestamp }`, and always closes its own `taskSpace` in `finally`.
2. **Recurring Keep-Alive via `schedule` (recommended when the user is going out with only their smartphone):**
   - Create a cron schedule every 25–30 minutes (safely under the 60-minute idle timeout):
     - `CronExpression`: `"*/25 * * * *"` (or `"*/30 * * * *"`)
     - `IsDaemon`: `true` if the user wants it to persist after the current turn; otherwise omit.
     - `Prompt`: Instruct yourself to run `scripts/keepalive.mjs` and report silently if `ALIVE`, or notify the user and stop the cron (`manage_task` `kill`) if `EXPIRED` is returned.
   - When the user returns or asks to stop Keep-Alive, cancel the schedule via `manage_task` (`Action: "list"` → `Action: "kill"`).

---

## Defense Layer 2: Dual-Path Re-Authentication When Expired

When Step 1A returns `SESSION_EXPIRED`, do **not** assume the user has a second screen to scan a QR code. Choose the login path matching the user's current device:

- If the user has not stated their device situation, ask in-session via `ask_question`:
  - `(Recommended) ID / OTP 로그인 — 스마트폰 1대로 원격 접속 중일 때`
  - `모바일 공무원증 QR 로그인 — PC·태블릿 등 보조화면이 있을 때`
  - `로그인 취소`
- If the user cancels, resume `taskSpace(SPACE_ID)` and call `await task.finish({ keep: [] })`.

---

### Path A: Single-Smartphone Web Remote (`ID / OTP` Login)

Use this when the user is controlling Antigravity solely from their smartphone (Web Remote), where they cannot photograph a QR code displayed on the same phone's screen. `ID / OTP` sends a **6-digit SMS one-time OTP (`여섯 자리 숫자`)** to the user's registered smartphone; the user reads the 6 digits and replies in-session, and Antigravity submits it to complete login.

**Prerequisite (one-time setup on `mail.korea.kr`):**
- `ID / OTP` requires prior mobile device registration (`* 모바일 기기 등록 → 모바일 앱 설치후 사용가능`, official setup guide: `https://mail.korea.kr/otphelp?mode=1`).
- Note: `#emailId` and `#otpNumber` both have `npkencrypt="off"` (no keyboard encryption on these fields) and no separate password field is used. However, `loginEtc()` checks `astx_result` (PC security program), which is already satisfied on the user's PC running `ego-browser`. If redirected to `/installSecurity.jsp` or if a CAPTCHA/security prompt appears, **stop and hand off to the user**.

#### Path A — Round 1: Request 6-Digit SMS OTP

Ask the user for their lowercase `공직자통합메일` ID (without `@korea.kr`, lowercase required by `mail.korea.kr`'s `/[A-Z]/` check) if not already provided in this conversation. Pass it via an ephemeral ESM URL query parameter (`?id=...`) rather than hardcoding it into the `.mjs` file (never use `process.env` — `ego-browser nodejs` does not inherit shell env vars):

```powershell
ego-browser nodejs -e "await import('file:///<ARTIFACT_DIR>/scratch/korea-mail/round-01.mjs?id=<lowercase_mail_id>')"
```

```js
const SPACE_ID = <taskSpaceId>;
const EMAIL_ID = (new URL(import.meta.url).searchParams.get("id") || "").trim().toLowerCase();
if (!EMAIL_ID) throw new Error("Missing ?id=<lowercase_mail_id> query param");

async function dismissDialogIfPresent(page) {
  try {
    const info = await page.info();
    if (info?.dialog) {
      const msg = info.dialog.message || "";
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return msg;
    }
  } catch (err) {
    if (err?.code === "EGO_PAGE_DIALOG_OPENED") {
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return err.dialog?.message || "dialog";
    }
    throw err;
  }
  return null;
}

const task = await taskSpace(SPACE_ID);
const page = task.page("p1");

await page.goto("https://mail.korea.kr/", { timeout: 20000 });
await page.waitForTimeout(1000);
await dismissDialogIfPresent(page);

await page.click("text=ID / OTP", { label: "open ID / OTP panel" });
await page.waitForTimeout(800);
const secAlert = await dismissDialogIfPresent(page);
if ((await page.url()).includes("installSecurity")) {
  console.log(JSON.stringify({ status: "SECURITY_HANDOFF", url: await page.url(), alertMsg: secAlert }));
} else {
  await page.waitForSelector("#emailId", { state: "visible", timeout: 10000 });
  await page.fill("#emailId", EMAIL_ID);
  await page.click("#emailIdButton button", { label: "request OTP auth check" });
  await page.waitForTimeout(2000);

  const authAlert = await dismissDialogIfPresent(page);
  const readOtpModal = () =>
    page.evaluate(() => {
      const modal = document.querySelector("#otpInfo");
      const visible = Boolean(modal && getComputedStyle(modal).display !== "none");
      const title = document.querySelector("#otpInfo-title")?.innerText?.trim() || "";
      const message = document.querySelector("#otpInfo-message")?.innerText?.trim() || "";
      const hasEncVal = Boolean(document.querySelector("#encVal")?.value?.trim());
      const hasGuideLink = Boolean(document.querySelector('#otpInfo-message a[onclick*="otpHelp"]'));
      const phones = Array.from(document.querySelectorAll('input[name="sendPhone"]')).map(el => ({
        id: el.id,
        type: el.type,
        value: el.value,
        checked: el.checked,
        label: document.querySelector(`label[for="${el.id}"]`)?.innerText?.trim() || "",
      }));
      return { visible, title, message, hasEncVal, hasGuideLink, phones };
    });

  const modalState = await readOtpModal();

  if (authAlert) {
    console.log(JSON.stringify({ status: "OTP_AUTH_ALERT", taskSpaceId: task.spaceId, alertMsg: authAlert, modalState }));
  } else if (modalState.visible && (!modalState.hasEncVal || modalState.hasGuideLink)) {
    // notRegistMobileOtp returned by ./otpAuth.json (no #encVal set, guide link shown)
    console.log(JSON.stringify({ status: "OTP_NOT_REGISTERED", taskSpaceId: task.spaceId, modalState }));
  } else if (modalState.visible && modalState.phones.length === 1) {
    // Single registered phone -> click send immediately, then verify #otpInfo actually closed
    await page.click('#otpInfo a[onclick="otpNumberSend();"]', { label: "confirm send OTP" });
    await page.waitForTimeout(1500);
    const sendAlert = await dismissDialogIfPresent(page);
    const postModal = await readOtpModal();
    if (postModal.visible && postModal.hasGuideLink) {
      // notRegistMobileOtp returned by ./otpsend.json (no alert fired, modal stays visible)
      console.log(JSON.stringify({ status: "OTP_NOT_REGISTERED", taskSpaceId: task.spaceId, modalState: postModal }));
    } else if (!postModal.visible && postModal.hasEncVal) {
      // Keep taskSpace open! Hidden #encVal in DOM is required for Round 2.
      console.log(JSON.stringify({ status: "OTP_SENT", taskSpaceId: task.spaceId, alertMsg: sendAlert }));
    } else {
      console.log(JSON.stringify({ status: "OTP_SEND_INCOMPLETE", taskSpaceId: task.spaceId, alertMsg: sendAlert, modalState: postModal }));
    }
  } else {
    // Multiple phones (ask user which one) or unexpected modal state
    console.log(JSON.stringify({ status: "OTP_MODAL_NEEDS_USER", taskSpaceId: task.spaceId, modalState }));
  }
}
```

- If `OTP_MODAL_NEEDS_USER` shows multiple `phones`, ask the user which masked phone number to send to, select that radio (`input[name="sendPhone"][value="..."]`), click `#otpInfo a[onclick="otpNumberSend();"]`, dismiss the sent alert, and verify `#otpInfo` closed (otherwise treat `hasGuideLink` as `OTP_NOT_REGISTERED`).
- If `OTP_NOT_REGISTERED` or `OTP_AUTH_ALERT` indicates OTP is not registered (`notRegistMobileOtp` / `isNotsignedMsg`), inform the user clearly, provide the setup guide URL (`https://mail.korea.kr/otphelp?mode=1`), and offer to switch to `모바일 공무원증 QR` if a second screen is available.
- Once `OTP_SENT`, ask the user in-session for the **6-digit SMS OTP (`여섯 자리 숫자`)** they received on their smartphone.

#### Path A — Round 2: Validate 6-Digit OTP, Submit & Verify Login

Never write the user's OTP code into a `.mjs` file on disk, and never use `process.env` (`ego-browser nodejs` ignores shell env vars). Pass the OTP only in-memory via an ephemeral ESM URL query parameter (`?otp=...`), strip whitespace/hyphens, and validate `/^\d{6}$/` before submitting `#otpNumber`:

```powershell
ego-browser nodejs -e "await import('file:///<ARTIFACT_DIR>/scratch/korea-mail/round-02.mjs?otp=<6digit_otp>')"
```

```js
const SPACE_ID = <taskSpaceId>;
const RAW_OTP = new URL(import.meta.url).searchParams.get("otp") || "";
const OTP_CODE = RAW_OTP.replace(/[\s-]+/g, "");
if (!/^\d{6}$/.test(OTP_CODE)) {
  throw new Error("Invalid OTP: expected exactly 6 digits after stripping whitespace/hyphens");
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

const task = await taskSpace(SPACE_ID);
const page = task.page("p1");

await page.fill("#otpNumber", OTP_CODE);
await page.click("#otpNumberButton", { label: "submit ID/OTP login" });
await page.waitForTimeout(2500);

const dialogMsgs = await dismissDialogs(page);
await page.waitForTimeout(1000);
const url = await page.url();
const loggedIn = url.startsWith("https://kmmbox.korea.kr/mail/") && !url.includes("login");

console.log(
  JSON.stringify({
    status: loggedIn ? "LOGGED_IN" : "LOGIN_INCOMPLETE",
    taskSpaceId: task.spaceId,
    url,
    dialogMsgs,
  })
);
if (loggedIn) {
  console.log(await page.snapshot());
}
```

If `LOGIN_INCOMPLETE`, report the exact `dialogMsgs` to the user and offer to retry OTP entry, resend OTP, or cancel.

---

### Path B: Multi-Device / Secondary Screen (`모바일 공무원증` QR Login)

Use this when the user can view Antigravity on a PC, tablet, or secondary display and scan the QR code using the `모바일 공무원증` app on their smartphone.

#### Path B — Round 1: Open QR Modal & Capture Image

Replace `<ARTIFACT_DIR>` with the current conversation's artifact directory using forward slashes (e.g. `C:/Users/<user>/.gemini/antigravity/brain/<conversation-id>`).

```js
import fs from "node:fs/promises";

const SPACE_ID = <taskSpaceId>;
const QR_OUTPUT_PATH = "<ARTIFACT_DIR>/korea-mail-qr.png";

async function dismissDialogIfPresent(page) {
  try {
    const info = await page.info();
    if (info?.dialog) {
      const msg = info.dialog.message || "";
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return msg;
    }
  } catch (err) {
    if (err?.code === "EGO_PAGE_DIALOG_OPENED") {
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return err.dialog?.message || "dialog";
    }
    throw err;
  }
  return null;
}

const task = await taskSpace(SPACE_ID);
const page = task.page("p1");

await page.goto("https://mail.korea.kr/", { timeout: 20000 });
await page.waitForTimeout(1000);
await dismissDialogIfPresent(page);

await page.click("text=모바일 공무원증", { label: "open mobile ID QR modal" });
await page.waitForTimeout(800);
const secAlert = await dismissDialogIfPresent(page);
if ((await page.url()).includes("installSecurity")) {
  console.log(JSON.stringify({ status: "SECURITY_HANDOFF", url: await page.url(), alertMsg: secAlert }));
} else {
  await page.waitForSelector("#authQrImg", { state: "visible", timeout: 10000 });
  await page.waitForSelector("#qrLoginButton", { state: "visible", timeout: 10000 });

  const qrData = await page.evaluate(() => {
    const img = document.querySelector("#authQrImg");
    const src = img?.getAttribute("src") || "";
    const bodyText = document.body.innerText || "";
    const timerMatch = bodyText.match(/유효시간\s*([0-9]+분\s*[0-9]+초|[0-9]+초)/);
    return { src, timer: timerMatch ? timerMatch[1] : null };
  });

  let captureMethod = "dom-base64";
  if (qrData.src.startsWith("data:image/png;base64,")) {
    const b64 = qrData.src.slice("data:image/png;base64,".length);
    await fs.writeFile(QR_OUTPUT_PATH, Buffer.from(b64, "base64"));
  } else {
    captureMethod = "page-screenshot";
    await page.screenshot({ path: QR_OUTPUT_PATH });
  }

  // Keep taskSpace open while waiting for the user to scan the QR code!
  console.log(
    JSON.stringify({
      status: "QR_REQUIRED",
      taskSpaceId: task.spaceId,
      qrPath: QR_OUTPUT_PATH,
      captureMethod,
      timer: qrData.timer,
    })
  );
}
```

1. **Display the QR image in the Antigravity session:** Create/update a concise user-facing Markdown artifact in `<ARTIFACT_DIR>/korea-mail-qr-login.md` embedding `![모바일 공무원증 QR 코드](file:///<ARTIFACT_DIR>/korea-mail-qr.png)` with the remaining validity window (`유효시간`, ~2 minutes), or embed it directly in your response.
2. **Ask the user in-session** via `ask_question`:
   - `(Recommended) 스캔 완료 — 로그인 진행`
   - `QR 만료됨 — 새 QR 코드 다시 발급`
   - `로그인 취소`
3. **Handle the user's choice:**
   - **Scanned (`스캔 완료`):** Run Path B — Round 2 below to click `#qrLoginButton` (`확인`).
   - **Expired (`QR 만료됨`):** Resume `taskSpace(SPACE_ID)`, click `#qrLoginClose` (`취소`) or reload, click `text=모바일 공무원증`, overwrite `<ARTIFACT_DIR>/korea-mail-qr.png`, and re-prompt.
   - **Cancel (`로그인 취소`):** Resume `taskSpace(SPACE_ID)` and call `await task.finish({ keep: [] })`.

#### Path B — Round 2: Complete Login After User Scans QR

```js
const SPACE_ID = <taskSpaceId>;
const task = await taskSpace(SPACE_ID);
const page = task.page("p1");

await page.click("#qrLoginButton", { label: "confirm mobile ID QR login" });
await page.waitForTimeout(2500);

const dialogMsgs = [];
for (let i = 0; i < 3; i++) {
  try {
    const info = await page.info();
    if (info?.dialog) {
      dialogMsgs.push(info.dialog.message || "");
      await page.acceptDialog();
      await page.waitForTimeout(800);
      continue;
    }
  } catch (err) {
    if (err?.code === "EGO_PAGE_DIALOG_OPENED") {
      dialogMsgs.push(err.dialog?.message || "dialog");
      await page.acceptDialog();
      await page.waitForTimeout(800);
      continue;
    }
    throw err;
  }
  break;
}

await page.waitForTimeout(1000);
const url = await page.url();
const loggedIn = url.startsWith("https://kmmbox.korea.kr/mail/") && !url.includes("login");
console.log(JSON.stringify({ status: loggedIn ? "LOGGED_IN" : "LOGIN_INCOMPLETE", taskSpaceId: task.spaceId, url, dialogMsgs }));
if (loggedIn) {
  console.log(await page.snapshot());
}
```

If `LOGIN_INCOMPLETE` (e.g., `"검증이 완료되지 않았습니다."` or QR expired), tell the user the exact `dialogMsgs` and offer to retry `확인` or refresh the QR modal (`#qrLoginClose` → `text=모바일 공무원증`) in the same `taskSpace`.

---

## Step 3: Mail Operations & Cleanup

Once `LOGGED_IN` on `https://kmmbox.korea.kr/mail/mainframe`, use the live-verified ExtJS 3 / R3 selectors and reusable snippets in [`references/mail-operations.md`](references/mail-operations.md):

1. **Inbox Check / Refresh / Folder Switch / Unread Filter / Search (Read-Only — Auto-Execute):**
   - **Folder switching:** Always include `a[href="#"]` on folder tree links (`tr.x-tree-action-id-1 a[href="#"]` `받은메일함`, `tr.x-tree-action-id-4 a[href="#"]` `보낸메일함`, `tr.x-tree-action-id-5 a[href="#"]` `임시보관함`, `tr.x-tree-action-id-7 a[href="#"]` `휴지통`, `tr.x-tree-action-id-91 a[href="#"]` `스팸메일함`, `tr.x-tree-action-id-10 a[href="#"]` `내 메일함`) — omitting `[href="#"]` also matches dangerous inline action links like `휴지통 비우기` / `스팸메일함 비우기` / `수신확인`.
   - **Refresh & Unread filter:** Refresh with `a[onclick*="MailListPanel.doRefresh"]`; filter unread via `a[onclick*="Handler.toggleMenu(2)"]` (or `#tab-newnum`); return to all via `#tab-totalnum`.
   - **Search:** Fill `input#r3-mail-search-textfield` (`input[name="r3-mail-search-textfield"]`), click `.x-form-search-trigger`, and wait ~2000ms for grid reload (clear with `.x-form-clear-trigger`).
   - **Extract list rows:** Query `.x-grid3-row` for unread state (`.x-mail-list-unread`), attachment badge (`.icon-small-clip`), sender (`.x-grid3-col-sender`), subject (`.x-grid3-col-subject`), date (`.x-grid3-col-timeMillis`), and size (`.x-grid3-col-msgSize`).
2. **Reading Email Body & Attachments (Read-Only — Auto-Execute):**
   - **CRITICAL ExtJS Grid Gotcha:** Clicking `div.x-grid3-col-subject >> nth=N` at default center **fails** with `<div> intercepts pointer events` because overflowing subject text sits under `div.x-grid3-col-timeMillis`. **Always** click with `{ position: { x: 25, y: 10 } }`.
   - Wait for `iframe#mail-viewpanel-r3-iframe`, then extract subject (`#subject-text`), headers (`dt.text` + next `dd.email`), body text (`#content`), and attachment names (`.attach-list a[onclick*="attachDownload"]`) from `iframe.contentDocument`.
3. **Composing / Replying / Forwarding / Saving Draft / Sending (Approval Required):**
   - Open compose via `.x-btn-r3-mailwrite button` (`메일쓰기`), or check a row's `.x-grid3-row .x-grid3-row-checker >> nth=N` and click `#r3-list-btn-reply button` (`답장`), `#r3-list-btn-replyall button` (`전체답장`), or `#r3-list-btn-forward button` (`전달`).
   - **CRITICAL Recipient Chip Gotcha:** `textarea#toInput` (and `#ccInput` / `#bccInput`) only commits recipients into hidden `input[name="to"]` (checked by `MailWritePanel.sendValidation()`) after **focus → fill → blur** (e.g., `click("textarea#toInput")` → `fill(...)` → `click("input#subject")`). Calling `fill()` alone leaves `input[name="to"]` empty and fails validation (`받는 사람을 입력하세요`).
   - Fill `input#subject` (`제목`) and `iframe#tx_canvas_wysiwyg` (`contentDocument.body`, `contenteditable="true"` — live-verified to sync with `Editor.getContent()`).
   - Optionally click `table#save button` (`임시저장`) or keep the `taskSpace` open. **Present the complete preview (`받는 사람`, `참조`, `제목`, `본문`, `첨부파일`) in-session and wait for explicit user approval** before clicking `table#send button` (`보내기`).
4. **Organizing — Mark Read/Unread, Move Folders, Delete (Target-List Approval Required for Move/Delete):**
   - Select target row(s) via `.x-grid3-row .x-grid3-row-checker >> nth=N` (`>> nth=N` **must** be terminal in `ego-browser`).
   - **Mark read/unread:** `table#r3-split-button button` (`읽음`/`안읽음` on checked rows; or inline `img[title="읽음/안읽음 표시"]`).
   - **Move folder:** Present exact target list + destination folder for explicit approval, then click `table#r3-list-btn-move button` (`이동`) to open the `.x-window` (`메일 이동`) popup, select the approved `.x-window .x-tree-action-move` folder node, and click the popup's `이동` button.
   - **Delete (to Trash):** Present exact target list (`제목`, `보낸 사람`, `날짜`) for explicit approval, then click `table#r3-list-btn-remove button` (`삭제`) and call `await page.acceptDialog()` to confirm the native JS `confirm('휴지통으로 이동하시겠습니까?...')` dialog.
5. **Offer Keep-Alive if the user is working remotely:** If the user just logged in or plans to stay away from their PC, mention that Keep-Alive (`scripts/keepalive.mjs` + `schedule` cron) can be enabled to prevent the 60-minute idle logout.
6. **Always clean up on completion:**
   ```js
   const task = await taskSpace(<taskSpaceId>);
   await task.finish({ keep: [] });
   ```
   Also delete any temporary `.mjs` scripts written under `<ARTIFACT_DIR>/scratch/korea-mail/`. Never call `finish()` on space 0.

## Verified Selectors (`mail.korea.kr` & `kmmbox.korea.kr`)

See [`references/mail-operations.md`](references/mail-operations.md) for the full `kmmbox.korea.kr` mail-operation selector tables and code snippets.

| Element | Selector | Notes |
| --- | --- | --- |
| Mainframe URL (logged-in) | `https://kmmbox.korea.kr/mail/mainframe` | Fires JS `alert` if session expired (60+ min idle) |
| Official session-extend API | `POST /loginextend.json` | Called by `timeoutChecker.js`'s `logoutExtend()` & 55-min `timeOutConfirm`; returns `{"result":true}` when active, HTML when expired (used by `scripts/keepalive.mjs`) |
| Session timer container / view | `#session-time`, `#session-time-view` | Currently disabled (`x-hidden`) in `timeoutChecker.js`; inspected optionally by `scripts/keepalive.mjs` |
| Folder tree nodes | `tr.x-tree-action-id-{1,4,5,6,7,8,91,10} a[href="#"]` | `1`=받은, `4`=보낸, `5`=임시, `6`=예약, `7`=휴지통, `8`=내게쓴, `91`=스팸, `10`=내 메일함 (`[href="#"]` excludes `비우기`/`수신확인` links) |
| Lightweight inbox refresh | `a[onclick*="MailListPanel.doRefresh"]` | `title="새로고침"` |
| Unread filter / total reset | `a[onclick*="Handler.toggleMenu(2)"]`, `#tab-newnum`, `#tab-totalnum` | Filter unread vs all |
| Search input & trigger | `input#r3-mail-search-textfield`, `.x-form-search-trigger` | Wait ~2000ms after click; clear via `.x-form-clear-trigger` |
| Mail grid row & checkbox | `.x-grid3-row`, `.x-grid3-row .x-grid3-row-checker >> nth=N` | Unread: `.x-mail-list-unread`; attachment: `.icon-small-clip` (`>> nth=N` must be terminal) |
| Mail row subject cell | `div.x-grid3-col-subject >> nth=N` | **Must click with `{ position: { x: 25, y: 10 } }`** to avoid ExtJS pointer interception |
| Mail viewer iframe | `iframe#mail-viewpanel-r3-iframe` | Inside: `#subject-text`, `dt.text`/`dd.email`, `#content`, `.attach-list a[onclick*="attachDownload"]` |
| Compose / Reply / Forward | `.x-btn-r3-mailwrite button`, `#r3-list-btn-{reply,replyall,forward} button` | `메일쓰기`, `답장`, `전체답장`, `전달` |
| Compose inputs & editor | `textarea#toInput`, `textarea#ccInput`, `textarea#bccInput`, `input#subject`, `iframe#tx_canvas_wysiwyg` | Must focus→fill→blur `#toInput`/`#ccInput`/`#bccInput` to commit `input[name=to]` chip; body in `iframe#tx_canvas_wysiwyg` `contentDocument.body` |
| Save draft / Send | `table#save button`, `table#send button` | `임시저장`, `보내기` (explicit user approval required before `보내기`) |
| Read toggle / Move / Delete | `table#r3-split-button button`, `table#r3-list-btn-move button`, `table#r3-list-btn-remove button` | Move opens `.x-window` (`메일 이동`, `.x-tree-action-move` nodes); Delete fires native `confirm()` |
| ID / OTP sidebar tab | `text=ID / OTP` (`li.no2 a`) | Calls `loginEtc()`, opens ID/OTP panel on `mail.korea.kr` |
| Mail ID input | `#emailId` | Lowercase only (`/[A-Z]/` rejected), `npkencrypt="off"` |
| Request OTP button | `#emailIdButton button` | Text `"OTP전송"`, calls `userOtpAuthCheck()` (`./otpAuth.json`) |
| OTP phone confirmation modal | `#otpInfo` | Title `#otpInfo-title`, phones `input[name="sendPhone"]`, message `#otpInfo-message` |
| Confirm send OTP button | `#otpInfo a[onclick="otpNumberSend();"]` | Calls `./otpsend.json`, sets hidden `#encVal`, fires JS `alert` |
| Close OTP modal button | `#otpInfo a[onclick="otpInfoColse();"]` | Closes `#otpInfo` |
| OTP code input | `#otpNumber` | 6-digit SMS OTP (`여섯 자리 숫자`), placeholder `"일회용 비밀번호 (OTP)"`, `npkencrypt="off"` |
| OTP login submit button | `#otpNumberButton` | Text `"로그인"`, calls `otpLogin()` (`./otpLogin.json`) |
| ID / OTP setup guide | `https://mail.korea.kr/otphelp?mode=1` | Triggered by `otpHelp("1")` (`사용자 가이드`) |
| Mobile Civil Servant ID tab | `text=모바일 공무원증` (`li.no3 a`) | Opens the QR login modal on `https://mail.korea.kr/` |
| QR Code image | `#authQrImg` | 300×300 `<img>` with `data:image/png;base64,...` `src` |
| Confirm QR login button | `#qrLoginButton` | Visible text `"확인"`, class `btn-style btn1` |
| Cancel / close QR modal button | `#qrLoginClose` | Visible text `"취소"`, class `btn-style btn2` |
