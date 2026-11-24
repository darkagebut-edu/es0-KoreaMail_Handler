# 공직자통합메일 (`kmmbox.korea.kr/mail/mainframe`) Operations Reference

All selectors and patterns below are verified against the live ExtJS 3 / R3 `kmmbox.korea.kr/mail/mainframe` DOM. Always execute inside an isolated agent `taskSpace("korea-mail-handling")` — **never** touch space 0.

---

## 1. Check Inbox, Switch Folders, Filter Unread & Search (Read-Only)

### Folder Tree & Quick Filters

| Target | Selector | Notes |
| --- | --- | --- |
| 받은메일함 | `tr.x-tree-action-id-1 a[href="#"]` | Default view; badge count in `tr.x-tree-action-id-1` text |
| 보낸메일함 | `tr.x-tree-action-id-4 a[href="#"]` | Sent mail (`[href="#"]` excludes sibling `수신확인` link) |
| 임시보관함 | `tr.x-tree-action-id-5 a[href="#"]` | Drafts |
| 예약메일함 | `tr.x-tree-action-id-6 a[href="#"]` | Scheduled mail |
| 휴지통 | `tr.x-tree-action-id-7 a[href="#"]` | Trash (`[href="#"]` **critical**: excludes `휴지통 비우기` link!) |
| 내게쓴메일함 | `tr.x-tree-action-id-8 a[href="#"]` | Mail to self |
| 스팸메일함 | `tr.x-tree-action-id-91 a[href="#"]` | Spam (`[href="#"]` **critical**: excludes `스팸메일함 비우기` link!) |
| 내 메일함 | `tr.x-tree-action-id-10 a[href="#"]` | User custom folders (`[href="#"]` excludes 순서변경/설정/추가 links) |
| 안읽음 필터 (좌측) | `a[onclick*="Handler.toggleMenu(2)"]` | Also `#tab-newnum` (`MailListPanel.doFilterSeen()`) |
| 전체 보기 복귀 | `#tab-totalnum` | Calls `MailListPanel.doFilterTotal()` |
| 새로고침 | `a[onclick*="MailListPanel.doRefresh"]` | `title="새로고침"` |
| 검색 입력창 | `input#r3-mail-search-textfield` | Also `input[name="r3-mail-search-textfield"]` |
| 검색 실행 버튼 | `.x-form-search-trigger` | Wait ~2000ms for ExtJS grid reload |
| 검색어 초기화 | `.x-form-clear-trigger` | Visible once search runs; clears search filter |
| 검색 범위/필드 | `table#r3-mail-search-date button`, `table#r3-mail-search-menu button`, `table#r3-mail-search-btn button` | `전체`, `메일제목`, `상세` |

### Extract Structured Mail Rows (`.x-grid3-row`)

```js
const rows = await page.evaluate((limit = 20) => {
  return Array.from(document.querySelectorAll(".x-grid3-row"))
    .slice(0, limit)
    .map((row, index) => ({
      index,
      isUnread: row.classList.contains("x-mail-list-unread"),
      hasAttachment: Boolean(row.querySelector(".icon-small-clip")),
      sender: (row.querySelector(".x-grid3-col-sender")?.innerText || "").trim(),
      subject: (row.querySelector(".x-grid3-col-subject")?.innerText || "").trim(),
      date: (row.querySelector(".x-grid3-col-timeMillis")?.innerText || "").trim(),
      size: (row.querySelector(".x-grid3-col-msgSize")?.innerText || "").trim(),
    }));
}, 20);
```

### Search Example

```js
await page.fill("input#r3-mail-search-textfield", "<keyword>");
await page.click(".x-form-search-trigger", { label: "execute mail search" });
await page.waitForTimeout(2000);
// Clear search when done:
// await page.click(".x-form-clear-trigger", { label: "clear mail search" });
// await page.waitForTimeout(1500);
```

---

## 2. Read Email Body & Attachments (Read-Only)

### Critical ExtJS Grid Gotcha — Pointer Interception

Clicking `div.x-grid3-col-subject >> nth=N` at default center **fails** with `<div> intercepts pointer events` because overflowing subject text sits behind `div.x-grid3-col-timeMillis`.

**Always pass `{ position: { x: 25, y: 10 } }`** when clicking a subject cell:

```js
await page.click(`div.x-grid3-col-subject >> nth=${rowIndex}`, {
  position: { x: 25, y: 10 },
  label: `open mail row ${rowIndex}`,
});
await page.waitForSelector("iframe#mail-viewpanel-r3-iframe", { state: "visible", timeout: 10000 });
await page.waitForTimeout(1500);
```

### Extract Headers, Body & Attachments from `iframe#mail-viewpanel-r3-iframe`

```js
const mail = await page.evaluate(() => {
  const iframe = document.querySelector("iframe#mail-viewpanel-r3-iframe");
  const doc = iframe?.contentDocument;
  if (!doc) return { error: "mail-viewpanel-r3-iframe not ready" };

  const subject = (doc.querySelector("#subject-text")?.innerText || "").trim();

  const headers = {};
  const dts = Array.from(doc.querySelectorAll("dt.text"));
  for (const dt of dts) {
    const label = (dt.innerText || "").trim();
    const dd = dt.nextElementSibling;
    if (label && dd?.tagName === "DD") {
      headers[label] = (dd.innerText || "").trim();
    }
  }

  const bodyText = (doc.querySelector("#content")?.innerText || "").trim();

  const attachments = Array.from(doc.querySelectorAll('.attach-list a[onclick*="attachDownload"]'))
    .map(a => (a.innerText || "").trim())
    .filter(text => text && text !== "다운로드");

  return { subject, headers, attachments, bodyText };
});
```

---

## 3. Compose, Reply, Forward, Save Draft & Send (Approval Required)

> **Mandatory Guardrail:** Never click `table#send button` (`보내기`) without first showing the user a complete preview (`받는 사람`, `참조`, `숨은참조`, `제목`, `본문`, `첨부파일`) and receiving explicit in-session confirmation.

### Opening the Editor

- **New mail:** `await page.click('.x-btn-r3-mailwrite button', { label: "open compose" });` (or `button:has-text("메일쓰기")`)
- **Reply / Reply All / Forward (from list):** Check the target row's `.x-grid3-row-checker`, then click:
  - Reply: `table#r3-list-btn-reply button` (`답장`)
  - Reply All: `table#r3-list-btn-replyall button` (`전체답장`)
  - Forward: `table#r3-list-btn-forward button` (`전달`)

### Verified Compose Form Selectors

| Field / Action | Selector | Notes |
| --- | --- | --- |
| 보내는 사람 | `select#fromAdr` | Sender dropdown |
| 받는 사람 (To) | `textarea#toInput` | Comma/semicolon separated addresses |
| 참조 (Cc) | `textarea#ccInput` | Optional |
| 숨은참조 (Bcc) | `textarea#bccInput` | Optional |
| 제목 (Subject) | `input#subject` | Plain text input |
| 본문 에디터 | `iframe#tx_canvas_wysiwyg` | DaumEditor WYSIWYG (`contentDocument.body.tx-content-container`, `contenteditable="true"`) |
| 파일첨부 | `table#attach button` | `파일선택` |
| 미리보기 | `table#prevmail button` | `미리보기` |
| 임시저장 | `table#save button` | `임시저장` (safe to save draft while awaiting approval) |
| 보내기 | `table#send button` | `보내기` — **ONLY after explicit user confirmation** |

### Fill Draft (Round 1 — Before User Approval)

> **CRITICAL Recipient Chip Gotcha:** `textarea#toInput` (and `#ccInput` / `#bccInput`) is a chip input. `MailWritePanel.sendValidation()` checks hidden `input[name="to"]` elements — NOT the raw textarea text. You **must** focus (`click`) → `fill` → blur (e.g., click `input#subject`) so `kmmbox` commits the recipient chip into `input[name="to"]`. Calling `page.fill("textarea#toInput", ...)` alone leaves `input[name="to"]` empty and fails with `'받는 사람을 입력하세요'`.

Keep the `taskSpace` open (or click `table#save button` to save to `임시보관함`) while waiting for the user's explicit confirmation.

```js
await page.click('.x-btn-r3-mailwrite button', { label: "open compose" });
await page.waitForSelector("textarea#toInput", { state: "visible", timeout: 10000 });
await page.waitForSelector("iframe#tx_canvas_wysiwyg", { state: "visible", timeout: 10000 });

// Focus -> fill -> blur commits the recipient into hidden input[name="to"]
await page.click("textarea#toInput", { label: "focus To input" });
await page.fill("textarea#toInput", "<recipient@korea.kr>");
// Optional CC (same focus -> fill -> blur pattern):
// await page.click("textarea#ccInput", { label: "focus Cc input" });
// await page.fill("textarea#ccInput", "<cc@korea.kr>");
await page.click("input#subject", { label: "blur recipient chip and focus subject" });
await page.fill("input#subject", "<subject>");

// Set body inside DaumEditor WYSIWYG iframe (live-verified to sync with window.Editor.getContent();
// preserves existing signature if replying/forwarding)
await page.evaluate((htmlBody) => {
  const iframe = document.querySelector("iframe#tx_canvas_wysiwyg");
  const body = iframe?.contentDocument?.body;
  if (!body) throw new Error("tx_canvas_wysiwyg body not found");
  body.focus();
  body.innerHTML = htmlBody + body.innerHTML;
}, "<p>안녕하세요.</p><p>본문 내용입니다.</p>");
```

### Send After Explicit User Approval (Round 2)

```js
const task = await taskSpace(<taskSpaceId>);
const page = task.page("p1");

await page.click("table#send button", { label: "send approved email" });
await page.waitForTimeout(2000);
// Dismiss any post-send confirmation/alert dialog if present
```

---

## 4. Organize: Mark Read/Unread, Move Folders & Delete (Approval Required for Move/Delete)

> **Mandatory Guardrail:** Before deleting or moving emails, list every exact target email (`제목`, `보낸 사람`, `날짜`) and destination folder (or `휴지통`), and obtain explicit in-session user approval.

### Select Target Row(s)

> **Locator Gotcha:** In `ego-browser`, `>> nth=N` **must** be terminal. Do NOT write `.x-grid3-row >> nth=N >> .x-grid3-row-checker` (throws `Invalid locator`).

```js
// Check row N (0-based index)
await page.click(`.x-grid3-row .x-grid3-row-checker >> nth=${rowIndex}`, {
  label: `select mail row ${rowIndex}`,
});
```

### Toolbar Actions on Selected Row(s)

| Action | Selector | Behavior & Gotchas |
| --- | --- | --- |
| 읽음 / 안읽음 전환 | `table#r3-split-button button` | Marks checked rows read/unread (or click row's inline `img[title="읽음/안읽음 표시"]`) |
| 폴더 이동 | `table#r3-list-btn-move button` | Requires ≥1 checked row; opens `.x-window` (`메일 이동`) with `.x-window .x-tree-action-move` folder nodes and buttons `이동` / `계속 이동` / `취소` |
| 삭제 (휴지통 이동) | `table#r3-list-btn-remove button` | **Fires native JS `confirm('휴지통으로 이동하시겠습니까?...')`** — must call `await page.acceptDialog()` after clicking |
| 추가기능 메뉴 | `table#r3-list-btn-option button` | Dropdown menu (`상태변경`, `목록설정`, `그룹보기`, `내부메일로 전달`, `PC에 저장`) |

### Move Flow (Only After Explicit User Approval)

```js
await page.click("table#r3-list-btn-move button", { label: "open MoveWindow" });
await page.waitForSelector(".x-window .x-tree-action-move", { state: "visible", timeout: 5000 });
// Select the approved destination folder node inside the MoveWindow modal:
await page.click('.x-window .x-tree-action-move:has-text("<목적지 폴더명>")', { label: "select destination folder" });
await page.click('.x-window button:text-is("이동")', { label: "confirm move" });
await page.waitForTimeout(1200);
```

### Delete Flow (Only After Explicit User Approval)

```js
await page.click("table#r3-list-btn-remove button", { label: "delete approved emails" });
await page.waitForTimeout(600);
// Native confirm() fires: "휴지통으로 이동하시겠습니까? 휴지통 메일은 수신일 기준 7일 후 영구 삭제됩니다."
await page.acceptDialog();
await page.waitForTimeout(1200);
```
