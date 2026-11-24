// Standalone Keep-Alive script for 공직자통합메일 (kmmbox.korea.kr/mail/mainframe)
// Run via:
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/korea-mail-handling/scripts/keepalive.mjs')"
// Safe for Space 0: uses a dedicated agent taskSpace and always cleans it up.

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
    if (err?.code === "EGO_PAGE_DIALOG_OPENED" || err?.name === "PageDialogOpenedError") {
      await page.acceptDialog();
      await page.waitForTimeout(800);
      return err.dialog?.message || "dialog";
    }
    throw err;
  }
  return null;
}

const task = await taskSpace("korea-mail-keepalive");
const page = task.page("p1");

try {
  await page.goto("https://kmmbox.korea.kr/mail/mainframe", { timeout: 20000 });
  await page.waitForTimeout(1500);
  const alertMsg = await dismissDialogIfPresent(page);
  const currentUrl = await page.url();

  const onMainframe =
    !alertMsg &&
    currentUrl.startsWith("https://kmmbox.korea.kr/mail/") &&
    !currentUrl.includes("login");

  if (!onMainframe) {
    console.log(
      JSON.stringify({
        status: "EXPIRED",
        extended: false,
        action: "none",
        url: currentUrl,
        alertMsg,
        sessionTime: null,
        timestamp: new Date().toISOString(),
      })
    );
  } else {
    // Call kmmbox's official session-extend endpoint (POST /loginextend.json),
    // the same endpoint used by timeoutChecker.js's logoutExtend() and timeOutConfirm.
    // Returns JSON {"result":true} when active, or HTML (non-JSON) when expired.
    const meta = await page.evaluate(async () => {
      const timeEl = document.querySelector("#session-time-view");
      const sessionTime = timeEl ? (timeEl.textContent || "").trim() || null : null;

      try {
        const res = await fetch("/loginextend.json", {
          method: "POST",
          credentials: "same-origin",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        const contentType = res.headers.get("content-type") || "";
        const text = await res.text();
        let extended = false;
        if (res.ok && contentType.includes("json")) {
          try {
            const data = JSON.parse(text);
            extended = data?.result === true;
          } catch {
            extended = false;
          }
        }
        return { extended, sessionTime, httpStatus: res.status };
      } catch (e) {
        return { extended: false, sessionTime, httpStatus: null, error: String(e?.message || e) };
      }
    });

    const postAlert = await dismissDialogIfPresent(page);
    const finalUrl = await page.url();
    const isAlive =
      meta.extended &&
      finalUrl.startsWith("https://kmmbox.korea.kr/mail/") &&
      !finalUrl.includes("login");

    console.log(
      JSON.stringify({
        status: isAlive ? "ALIVE" : "EXPIRED",
        extended: meta.extended,
        action: meta.extended ? "loginextend" : "none",
        url: finalUrl,
        alertMsg: postAlert,
        sessionTime: meta.sessionTime,
        timestamp: new Date().toISOString(),
      })
    );
  }
} finally {
  await task.finish({ keep: [] });
}
