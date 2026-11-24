#!/usr/bin/env python3
"""
Automated unit, mock-simulator, and real Chromium E2E tests for korea-mail-handling v0.2.1:
- Non-blocking Path B Mobile Civil Servant ID (`모바일 공무원증`) QR auto-login (`scripts/qr_login.mjs`)
- `li.no3 a` selector disambiguation (vs 4-element `text=모바일 공무원증` failure on `mail.korea.kr`)
- `window.alert` suppression preventing countdown-expiry Chromium renderer freeze (`PageUnresponsiveError`)
- Hung-tab recovery via `task.newPage()` + best-effort close / `Target.closeTarget`
- Ego Lite User Takeover (`ownership === "agentDelegatedToUser"`) graceful detection & `reclaimTakeover=1`
- Custom `spaceName` & `stateFile` isolation protecting any live Warm Tab (e.g. `taskSpaceId: 77`) and Space 0
"""

from __future__ import annotations

import base64
import http.server
import json
import pathlib
import shutil
import socketserver
import subprocess
import tempfile
import threading
import time
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS_DIR = REPO_ROOT / "scripts"
LIVE_STATE_FILE = REPO_ROOT / "session-state.json"

NODE_BIN = shutil.which("node")
EGO_BIN = shutil.which("ego-browser")

SESSION_RETENTION_NOTICE = "현재 코리아메일 로그인 세션 보유 중"

# Minimal valid 1x1 PNGs (distinct bytes for QR #1 vs refreshed QR #2)
PNG_QR_1_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
)
PNG_QR_2_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAABJRU5ErkJggg=="
)


def _build_mail_korea_qr_login_fixture_html(kmmbox_success_uri: str) -> str:
    """Builds an authentic local replica of mail.korea.kr's QR login DOM & kmail.js behavior."""
    return f"""<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>공직자통합메일 QR Login Simulator</title>
  <style>
    body {{ font-family: sans-serif; margin: 20px; }}
    #layer-popup-qr {{ display: none; border: 1px solid #333; padding: 16px; background: #fff; }}
    #layer-popup-qr.active {{ display: block; }}
    #authQrImg {{ width: 120px; height: 120px; border: 1px solid #ccc; }}
    #fade-w, #loading {{ display: none; }}
  </style>
</head>
<body>
  <header id="header">
    <ul class="login_menu">
      <li class="no1"><a href="javascript:void(0);">인증서 로그인</a></li>
      <li class="no2"><a href="javascript:void(0);">ID / OTP</a></li>
      <li class="no3"><a href="javascript:void(0);" id="menu-qr-btn">모바일 공무원증</a></li>
    </ul>
  </header>

  <div id="fade-w"></div>
  <div id="loading">로딩중...</div>

  <!-- Exact 3 extra '모바일 공무원증' text matches inside hidden #layer-popup-qr just like live mail.korea.kr -->
  <div id="layer-popup-qr">
    <strong>모바일 공무원증 로그인 <a href="#non1" class="layer-close-qr">닫기</a></strong>
    <ul>
      <li class="guide">모바일 공무원증 앱(APP)실행 후 [QR스캔] 버튼을 눌러 아래의 QR코드를 스캔하세요.</li>
      <li class="qr-cont">
        <img id="authQrImg" src="/resources/theme/default/images/pages/main/qr.png" alt="QR Code" />
      </li>
      <li class="btn-cont">
        <div class="time"><p>유효시간</p><span id="elapsedTime">1분 59초</span></div>
        <div class="comment"><div>인증서 등록 후 모바일 공무원증 로그인을 이용할 수 있습니다.</div></div>
        <button type="button" id="qrLoginButton" onclick="window.qrCodeLogin();">확인</button>
        <button type="button" id="qrLoginClose">취소</button>
      </li>
    </ul>
  </div>

  <script>
    window.astx_result = false;
    window.$ASTX2 = {{ init: true }};
    setTimeout(() => {{ window.astx_result = true; }}, 120);

    window.__qrIssueCount = 0;
    window.__qrScanApproved = false;
    window.__qrPollCount = 0;
    let timerHandle = null;

    window.trStatusInfoStop = function() {{
      if (timerHandle) {{
        clearInterval(timerHandle);
        timerHandle = null;
      }}
      document.getElementById("elapsedTime").textContent = "1분 59초";
    }};

    function startQrCountdown(seconds) {{
      window.trStatusInfoStop();
      let rem = seconds;
      const updateText = () => {{
        const m = Math.floor(rem / 60);
        const s = rem % 60;
        document.getElementById("elapsedTime").textContent =
          m + "분 " + (s > 9 ? s : "0" + s) + "초";
      }};
      updateText();
      timerHandle = setInterval(() => {{
        if (rem > 0) rem -= 1;
        updateText();
        if (rem <= 0) {{
          window.trStatusInfoStop();
          document.getElementById("layer-popup-qr").classList.remove("active");
          alert("인증시간이 초과되었습니다. \\r\\n다시 시도해 주세요.");
        }}
      }}, 250);
    }}

    document.querySelector("li.no3 a").addEventListener("click", (e) => {{
      e.preventDefault();
      if (!window.astx_result) {{
        alert("개인PC백신 프로그램이 설치되어야 인증서 로그인이 가능합니다.");
        window.location.href = "/installSecurity.jsp";
        return;
      }}
      window.__qrIssueCount += 1;
      const issueNo = window.__qrIssueCount;
      // Simulate async Ext.Ajax.request('../auth/qrVerifyReq')
      setTimeout(() => {{
        const b64 = issueNo === 1 ? {json.dumps(PNG_QR_1_B64)} : {json.dumps(PNG_QR_2_B64)};
        document.getElementById("authQrImg").setAttribute("src", "data:image/png;base64," + b64);
        document.getElementById("layer-popup-qr").classList.add("active");
        // QR #1 expires quickly (~0.75s = 3 ticks of 250ms) to test countdown expiry & alert suppression!
        // QR #2 gets plenty of time (119 ticks) and succeeds once __qrScanApproved flips true!
        startQrCountdown(issueNo === 1 ? 3 : 119);
        if (issueNo >= 2) {{
          setTimeout(() => {{
            window.__qrScanApproved = true;
          }}, 450);
        }}
      }}, 120);
    }});

    document.getElementById("qrLoginClose").addEventListener("click", (e) => {{
      e.preventDefault();
      window.trStatusInfoStop();
      document.getElementById("layer-popup-qr").classList.remove("active");
    }});

    window.qrCodeLogin = function() {{
      window.__qrPollCount += 1;
      document.getElementById("loading").style.display = "block";
      setTimeout(() => {{
        document.getElementById("loading").style.display = "none";
        if (window.__qrScanApproved) {{
          window.location.href = {json.dumps(kmmbox_success_uri)};
        }} else {{
          alert("검증이 완료되지 않았습니다.");
        }}
      }}, 80);
    }};
  </script>
</body>
</html>
"""


def _build_kmmbox_post_qr_mainframe_html() -> str:
    return """<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>공직자통합메일 Mainframe</title>
  <style>
    .x-hidden { display: none !important; }
    #login-ipinfo-overlay, #login-ipinfo { display: block; }
  </style>
</head>
<body>
  <div id="login-ipinfo-overlay"></div>
  <div id="login-ipinfo" class="false">IP 변경 안내</div>
  <div id="session-time-view">59:59</div>
  <div id="mail-mainframe-ready">받은메일함</div>
  <script>
    window.__kmmboxBootNonce = "qr-warm-" + Date.now();
    window.loginIpInfo = {
      hold: true,
      close(evt) {
        if (!evt || typeof evt.stopPropagation !== "function") {
          throw new Error("Expected event object");
        }
        document.getElementById("login-ipinfo").classList.add("x-hidden");
        document.getElementById("login-ipinfo-overlay").classList.add("x-hidden");
      },
      show() {},
      execute() {},
    };
    window.fetch = async (url) => {
      if (url === "/loginextend.json") {
        return {
          ok: true,
          status: 200,
          url: "https://kmmbox.korea.kr/loginextend.json",
          headers: { get: () => "application/json;charset=UTF-8" },
          text: async () => JSON.stringify({ result: true }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => "text/plain" }, text: async () => "" };
    };
  </script>
</body>
</html>
"""


@unittest.skipUnless(NODE_BIN is not None, "node binary required")
class TestQrLoginUnitAndMockSimulator(unittest.TestCase):
    def _run_node_module(self, js_source: str) -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            runner = pathlib.Path(tmp) / "runner.mjs"
            runner.write_text(js_source, encoding="utf-8")
            proc = subprocess.run(
                [NODE_BIN, str(runner)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"STDERR:\n{proc.stderr}\nSTDOUT:\n{proc.stdout}")
            lines = [ln.strip() for ln in proc.stdout.strip().splitlines() if ln.strip()]
            return json.loads(lines[-1])

    def test_cli_argument_validation_space0_guardrails_and_custom_spacename_isolation(self) -> None:
        qr_uri = (SCRIPTS_DIR / "qr_login.mjs").resolve().as_uri() + "?lib=1"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            state_path = (tmp_dir / "isolated-state.json").resolve().as_posix()
            qr_out = (tmp_dir / "qr.png").resolve().as_posix()

            js = f"""
            const qr = await import({json.dumps(qr_uri)});

            const errors = {{}};
            const captureErr = async (key, fn) => {{
              try {{
                await fn();
                errors[key] = null;
              }} catch (e) {{
                errors[key] = String(e.message || e);
              }}
            }};

            await captureErr("missingQrOut", () => qr.runQrLoginCli({{ op: "open", qrOut: "", stateFile: {json.dumps(state_path)}, noExitCode: true }}));
            await captureErr("relativeQrOut", () => qr.runQrLoginCli({{ op: "open", qrOut: "relative/qr.png", stateFile: {json.dumps(state_path)}, noExitCode: true }}));
            await captureErr("badFixture", () => qr.runQrLoginCli({{ op: "open", qrOut: {json.dumps(qr_out)}, fixtureUrl: "https://evil.example/qr", stateFile: {json.dumps(state_path)}, noExitCode: true }}));
            await captureErr("badTimeout", () => qr.runQrLoginCli({{ op: "watch", timeoutMs: 50, stateFile: {json.dumps(state_path)}, noExitCode: true }}));
            await captureErr("badOp", () => qr.runQrLoginCli({{ op: "unknown_op", stateFile: {json.dumps(state_path)}, noExitCode: true }}));

            // Mock live browser with Space 0, user space 3, AND live Warm Tab id=77 ('korea-mail-handling')
            const spaceCalls = [];
            const mockPage = {{
              label: "p1",
              async url() {{ return "https://mail.korea.kr/"; }},
              async goto() {{}},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async waitForFunction() {{ return true; }},
              async waitForSelector() {{}},
              async info() {{ return {{}}; }},
              async click(sel) {{ spaceCalls.push(["click", sel]); }},
              async evaluate(fn) {{
                const prevWin = globalThis.window;
                const prevDoc = globalThis.document;
                globalThis.window = globalThis.__mockWin || (globalThis.__mockWin = {{}});
                globalThis.document = {{
                  querySelector: (s) => s === "#authQrImg"
                    ? {{ getAttribute: () => "data:image/png;base64," + {json.dumps(PNG_QR_1_B64)}, setAttribute() {{}} }}
                    : null,
                  getElementById: (id) => id === "elapsedTime" ? {{ textContent: "1분 58초" }} : null,
                  body: {{ innerText: "유효시간 1분 58초" }},
                }};
                try {{ return await fn("#authQrImg"); }}
                finally {{ globalThis.window = prevWin; globalThis.document = prevDoc; }}
              }},
            }};

            globalThis.listTaskSpaces = async () => [
              {{ id: 0, name: "default", ownership: "user", createdBy: "user" }},
              {{ id: 3, name: "user-own-tab", ownership: "user", createdBy: "user" }},
              {{ id: 77, name: "korea-mail-handling", ownership: "user", createdBy: "agent" }},
            ];
            globalThis.claimTaskSpace = async (id) => {{
              spaceCalls.push(["claimTaskSpace", id]);
              throw new Error("MUST NEVER CLAIM SPACE " + id);
            }};
            globalThis.taskSpace = async (arg) => {{
              spaceCalls.push(["taskSpace", arg]);
              return {{
                spaceId: 91,
                pages: async () => [mockPage],
                finish: async (opts) => spaceCalls.push(["finish", opts]),
              }};
            }};

            await captureErr("space0", () => qr.runQrLoginCli({{ op: "open", spaceId: 0, qrOut: {json.dumps(qr_out)}, stateFile: {json.dumps(state_path)}, noExitCode: true }}));
            await captureErr("userSpace", () => qr.runQrLoginCli({{ op: "open", spaceId: 3, qrOut: {json.dumps(qr_out)}, stateFile: {json.dumps(state_path)}, noExitCode: true }}));

            // Isolated spaceName MUST create 'km-unit-isolated' (id=91) and NEVER claim live space 77!
            const isoOpen = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-unit-isolated",
              qrOut: {json.dumps(qr_out)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            console.log(JSON.stringify({{ errors, spaceCalls, isoOpen }}));
            """
            res = self._run_node_module(js)
            self.assertIn("QR_ARG_ERROR", res["errors"]["missingQrOut"])
            self.assertIn("QR_ARG_ERROR", res["errors"]["relativeQrOut"])
            self.assertIn("QR_ARG_ERROR", res["errors"]["badFixture"])
            self.assertIn("QR_ARG_ERROR", res["errors"]["badTimeout"])
            self.assertIn("UNSUPPORTED_QR_OP", res["errors"]["badOp"])
            self.assertIn("Space 0", res["errors"]["space0"])
            self.assertIn("user-created TaskSpace 3", res["errors"]["userSpace"])

            self.assertEqual(res["isoOpen"]["status"], "QR_READY")
            self.assertEqual(res["isoOpen"]["taskSpaceId"], 91)
            self.assertIn(["taskSpace", "km-unit-isolated"], res["spaceCalls"])
            self.assertIn(["click", "li.no3 a"], res["spaceCalls"])
            self.assertNotIn(["claimTaskSpace", 77], res["spaceCalls"])
            # Step 1 must NOT call finish()
            self.assertFalse(any(c[0] == "finish" for c in res["spaceCalls"]))
            self.assertEqual(
                pathlib.Path(qr_out).read_bytes(),
                base64.b64decode(PNG_QR_1_B64),
            )

    def test_hung_renderer_recovery_security_handoff_already_logged_in_and_screenshot_fallback(self) -> None:
        qr_uri = (SCRIPTS_DIR / "qr_login.mjs").resolve().as_uri() + "?lib=1"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            state_path = (tmp_dir / "state.json").resolve().as_posix()
            qr_shot = (tmp_dir / "shot-qr.png").resolve().as_posix()

            js = f"""
            import fs from "node:fs/promises";
            const qr = await import({json.dumps(qr_uri)});

            // 1. Hung page on evaluate() + hung close() that never resolves -> must recover via newPage() + CDP Target.closeTarget without hanging!
            const recoveryEvents = [];
            const hungPage = {{
              label: "p1",
              openedBy: "agent",
              targetId: "hung-target-1",
              async info() {{ return {{}}; }},
              async evaluate() {{
                const err = new Error("PageUnresponsiveError: did not answer Runtime.evaluate within 15000ms");
                err.name = "PageUnresponsiveError";
                throw err;
              }},
              async close() {{
                recoveryEvents.push("hungPage.close.called");
                // Simulate close() hanging for 10s; closeHungPageBestEffort must bound it to 2s!
                await new Promise((r) => setTimeout(r, 10000));
              }},
            }};

            const freshPage = {{
              label: "p2",
              async url() {{ return "https://mail.korea.kr/"; }},
              async goto(u) {{ recoveryEvents.push(["fresh.goto", u]); }},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async waitForFunction() {{ return true; }},
              async waitForSelector() {{}},
              async info() {{ return {{}}; }},
              async click(sel) {{ recoveryEvents.push(["fresh.click", sel]); }},
              async screenshot({{ path: outPath }}) {{
                recoveryEvents.push(["fresh.screenshot", outPath]);
                await fs.writeFile(outPath, Buffer.from("SCREENSHOT_PNG_FALLBACK"));
              }},
              async evaluate(fn) {{
                const prevWin = globalThis.window;
                const prevDoc = globalThis.document;
                globalThis.window = {{}};
                globalThis.document = {{
                  querySelector: (s) => s === "#authQrImg"
                    ? {{ getAttribute: () => "/dynamic/non-data-url-qr.png", setAttribute() {{}} }}
                    : null,
                  getElementById: () => ({{ textContent: "1분 55초" }}),
                  body: {{ innerText: "" }},
                }};
                try {{ return await fn("#authQrImg"); }}
                finally {{ globalThis.window = prevWin; globalThis.document = prevDoc; }}
              }},
            }};

            globalThis.listTaskSpaces = async () => [
              {{ id: 88, name: "km-hung-space", ownership: "agent", createdBy: "agent" }},
            ];
            globalThis.taskSpace = async () => ({{
              spaceId: 88,
              pages: async () => [hungPage],
              tabs: async () => [{{ targetId: "hung-target-1", url: "https://mail.korea.kr/", active: true }}],
              newPage: async () => {{
                recoveryEvents.push("task.newPage");
                return freshPage;
              }},
              cdp: async (method, params) => {{
                recoveryEvents.push(["task.cdp", method, params]);
              }},
            }});

            const t0 = Date.now();
            const rRecovered = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-hung-space",
              qrOut: {json.dumps(qr_shot)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});
            const elapsedMs = Date.now() - t0;

            // 2. Security handoff (/installSecurity.jsp)
            let secUrl = "https://mail.korea.kr/";
            const secPage = {{
              label: "p1",
              async url() {{ return secUrl; }},
              async goto() {{ secUrl = "https://mail.korea.kr/"; }},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async waitForFunction() {{ return true; }},
              async info() {{ return {{}}; }},
              async click(sel) {{
                if (sel === "li.no3 a") secUrl = "https://mail.korea.kr/installSecurity.jsp";
              }},
              async evaluate(fn) {{
                const prevWin = globalThis.window;
                const prevDoc = globalThis.document;
                globalThis.window = {{ __qrAlerts: ["개인PC백신 프로그램 설치 필요"] }};
                globalThis.document = {{ querySelector: () => null }};
                try {{ return await fn("#authQrImg"); }}
                finally {{ globalThis.window = prevWin; globalThis.document = prevDoc; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [
              {{ id: 89, name: "km-sec-space", ownership: "agent", createdBy: "agent" }},
            ];
            globalThis.taskSpace = async () => ({{ spaceId: 89, pages: async () => [secPage] }});

            const rSec = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-sec-space",
              qrOut: {json.dumps(qr_shot)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 3. ALREADY_LOGGED_IN protection when Warm Tab is already on kmmbox.korea.kr
            qr.resetFinishGuardForTests();
            const alreadyFinishes = [];
            const kmmboxPage = {{
              label: "p1",
              async url() {{ return "https://kmmbox.korea.kr/mail/mainframe"; }},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async info() {{ return {{}}; }},
              async evaluate() {{ return {{ dismissed: false, stillVisible: false, extended: true }}; }},
            }};
            globalThis.listTaskSpaces = async () => [
              {{ id: 90, name: "km-already-active", ownership: "user", createdBy: "agent" }},
            ];
            globalThis.claimTaskSpace = async (id) => ({{
              spaceId: id,
              pages: async () => [kmmboxPage],
              finish: async (o) => alreadyFinishes.push(o),
            }});

            const rAlready = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-already-active",
              qrOut: {json.dumps(qr_shot)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            console.log(JSON.stringify({{ rRecovered, elapsedMs, recoveryEvents, rSec, rAlready, alreadyFinishes }}));
            """
            res = self._run_node_module(js)
            self.assertEqual(res["rRecovered"]["status"], "QR_READY")
            self.assertTrue(res["rRecovered"]["recoveredHungPage"])
            self.assertEqual(res["rRecovered"]["pageLabel"], "p2")
            self.assertEqual(res["rRecovered"]["captureMethod"], "page-screenshot")
            self.assertLess(res["elapsedMs"], 5000, "Bounded hungPage.close must not wait 10s!")
            self.assertIn("task.newPage", res["recoveryEvents"])

            self.assertEqual(res["rSec"]["status"], "SECURITY_HANDOFF")
            self.assertEqual(res["rSec"]["error_code"], "SECURITY_HANDOFF")

            self.assertEqual(res["rAlready"]["status"], "ALREADY_LOGGED_IN")
            self.assertTrue(res["rAlready"]["keptWarmTab"])
            self.assertEqual(res["alreadyFinishes"], [{"keep": ["p1"]}])

    def test_watch_polling_login_timeout_countdown_expiry_refresh_cancel_and_takeover(self) -> None:
        qr_uri = (SCRIPTS_DIR / "qr_login.mjs").resolve().as_uri() + "?lib=1"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            state_path = (tmp_dir / "watch-state.json").resolve().as_posix()

            js = f"""
            const qr = await import({json.dumps(qr_uri)});

            // 1. Happy path watch: polls qrCodeLogin() -> skips while #loading -> redirects to kmmbox -> dismisses post-redirect dialog & IP overlay -> writes ACTIVE & keeps Warm Tab
            qr.resetFinishGuardForTests();
            let pollCalls = 0;
            let currentUrl = "https://mail.korea.kr/";
            let pendingDialog = null;
            let ipOverlayDismissed = false;
            const finishes = [];
            const winState = {{
              __qrAlerts: [],
              qrCodeLogin() {{
                pollCalls++;
                if (pollCalls < 3) {{
                  globalThis.window.alert("검증이 완료되지 않았습니다.");
                }} else {{
                  currentUrl = "https://kmmbox.korea.kr/mail/mainframe";
                  pendingDialog = {{ message: "현재까지 휴면계정 상태 였습니다.", type: "alert" }};
                }}
              }},
            }};

            const watchPage = {{
              label: "p1",
              async url() {{ return currentUrl; }},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async info() {{ return pendingDialog ? {{ dialog: pendingDialog }} : {{}}; }},
              async acceptDialog() {{ pendingDialog = null; }},
              async evaluate(fn) {{
                const prevWin = globalThis.window;
                const prevDoc = globalThis.document;
                const prevFetch = globalThis.fetch;
                if (currentUrl.startsWith("https://kmmbox.korea.kr/")) {{
                  const ipEl = {{
                    style: {{ display: "block", visibility: "visible" }},
                    classList: {{
                      _s: new Set(["false"]),
                      contains(c) {{ return this._s.has(c); }},
                      add(c) {{ this._s.add(c); ipOverlayDismissed = true; }},
                      remove(c) {{ this._s.delete(c); }},
                    }},
                  }};
                  globalThis.window = {{
                    getComputedStyle: (el) => ({{
                      display: el.classList.contains("x-hidden") ? "none" : "block",
                      visibility: "visible",
                    }}),
                    loginIpInfo: {{ hold: true, close() {{ ipEl.classList.add("x-hidden"); }} }},
                  }};
                  globalThis.document = {{
                    getElementById: (id) => (id === "login-ipinfo" || id === "login-ipinfo-overlay") ? ipEl : null,
                    querySelector: () => ({{ textContent: "59:59" }}),
                  }};
                  globalThis.fetch = async () => ({{
                    ok: true,
                    status: 200,
                    url: "https://kmmbox.korea.kr/loginextend.json",
                    headers: {{ get: () => "application/json" }},
                    text: async () => JSON.stringify({{ result: true }}),
                  }});
                }} else {{
                  globalThis.window = winState;
                  globalThis.document = {{
                    getElementById: (id) => {{
                      if (id === "elapsedTime") return {{ textContent: "1분 40초" }};
                      if (id === "layer-popup-qr") return {{ classList: {{ contains: () => true }} }};
                      if (id === "loading") return {{ style: {{ display: "none" }} }};
                      return null;
                    }},
                  }};
                }}
                try {{ return await fn(); }}
                finally {{
                  globalThis.window = prevWin;
                  globalThis.document = prevDoc;
                  globalThis.fetch = prevFetch;
                }}
              }},
            }};

            globalThis.listTaskSpaces = async () => [
              {{ id: 92, name: "km-watch-ok", ownership: "agent", createdBy: "agent" }},
            ];
            globalThis.taskSpace = async () => ({{
              spaceId: 92,
              ownership: "agent",
              pages: async () => [watchPage],
              finish: async (o) => finishes.push(o),
            }});

            const rWatchOk = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 92,
              timeoutMs: 5000,
              pollIntervalMs: 60,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 2. Countdown expiry alert inside window.__qrAlerts -> immediate QR_TIMEOUT (QR_COUNTDOWN_EXPIRED) without finish()
            qr.resetFinishGuardForTests();
            const expFinishes = [];
            const expWin = {{
              __qrAlerts: ["인증시간이 초과되었습니다. \\r\\n다시 시도해 주세요."],
              qrCodeLogin() {{}},
            }};
            const expPage = {{
              label: "p1",
              async url() {{ return "https://mail.korea.kr/"; }},
              async waitForTimeout() {{}},
              async info() {{ return {{}}; }},
              async evaluate(fn) {{
                const prevWin = globalThis.window;
                const prevDoc = globalThis.document;
                globalThis.window = expWin;
                globalThis.document = {{
                  getElementById: (id) => {{
                    if (id === "elapsedTime") return {{ textContent: "1분 59초" }};
                    if (id === "layer-popup-qr") return {{ classList: {{ contains: () => false }} }};
                    return null;
                  }},
                }};
                try {{ return await fn(); }}
                finally {{ globalThis.window = prevWin; globalThis.document = prevDoc; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [
              {{ id: 93, name: "km-watch-exp", ownership: "agent", createdBy: "agent" }},
            ];
            globalThis.taskSpace = async () => ({{
              spaceId: 93,
              ownership: "agent",
              pages: async () => [expPage],
              finish: async (o) => expFinishes.push(o),
            }});

            const rExpired = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 93,
              timeoutMs: 10000,
              pollIntervalMs: 100,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 3. Ego Lite User Takeover (agentDelegatedToUser) pre-attach AND reclaimTakeover=1
            let delegatedOwnership = "agentDelegatedToUser";
            let tookOver = false;
            globalThis.listTaskSpaces = async () => [
              {{ id: 94, name: "km-takeover", ownership: delegatedOwnership, createdBy: "agent" }},
            ];
            globalThis.takeOverTaskSpace = async (id) => {{
              tookOver = true;
              delegatedOwnership = "agent";
              return {{
                spaceId: id,
                ownership: "agent",
                userPage: () => expPage,
                pages: async () => [expPage],
                finish: async () => {{}},
              }};
            }};

            const rTakeoverBlocked = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 94,
              timeoutMs: 1000,
              pollIntervalMs: 100,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            const rTakeoverReclaimed = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 94,
              reclaimTakeover: true,
              timeoutMs: 1000,
              pollIntervalMs: 100,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 4. Cancel unauthenticated login space closes space cleanly
            qr.resetFinishGuardForTests();
            const cancelFinishes = [];
            globalThis.listTaskSpaces = async () => [
              {{ id: 95, name: "km-cancel", ownership: "agent", createdBy: "agent" }},
            ];
            globalThis.taskSpace = async () => ({{
              spaceId: 95,
              pages: async () => [expPage],
              finish: async (o) => cancelFinishes.push(o),
            }});
            const rCancel = await qr.runQrLoginCli({{
              op: "cancel",
              spaceId: 95,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            console.log(JSON.stringify({{
              rWatchOk,
              pollCalls,
              ipOverlayDismissed,
              finishes,
              rExpired,
              expFinishes,
              rTakeoverBlocked,
              rTakeoverReclaimed,
              tookOver,
              rCancel,
              cancelFinishes,
            }}));
            """
            res = self._run_node_module(js)
            self.assertEqual(res["rWatchOk"]["status"], "LOGGED_IN")
            self.assertEqual(res["rWatchOk"]["sessionStatus"], "ACTIVE")
            self.assertEqual(res["rWatchOk"]["sessionRetentionNotice"], SESSION_RETENTION_NOTICE)
            self.assertEqual(res["pollCalls"], 3)
            self.assertTrue(res["ipOverlayDismissed"])
            self.assertIn("현재까지 휴면계정 상태 였습니다.", res["rWatchOk"]["dialogMsgs"])
            self.assertEqual(res["finishes"], [{"keep": ["p1"]}])

            saved_state = json.loads(pathlib.Path(state_path).read_text(encoding="utf-8"))
            self.assertEqual(saved_state["status"], "ACTIVE")
            self.assertEqual(saved_state["spaceId"], 92)

            self.assertEqual(res["rExpired"]["status"], "QR_TIMEOUT")
            self.assertEqual(res["rExpired"]["reason"], "QR_COUNTDOWN_EXPIRED")
            self.assertTrue(res["rExpired"]["keptOpenForRefresh"])
            self.assertEqual(res["expFinishes"], [])

            self.assertEqual(res["rTakeoverBlocked"]["status"], "USER_TAKEOVER")
            self.assertEqual(res["rTakeoverBlocked"]["error_code"], "USER_TAKEOVER")
            self.assertTrue(res["tookOver"])
            self.assertEqual(res["rTakeoverReclaimed"]["status"], "QR_TIMEOUT")

            self.assertEqual(res["rCancel"]["status"], "QR_CANCELLED")
            self.assertEqual(res["cancelFinishes"], [{"keep": []}])

    def test_skill_md_v021_qr_auto_watch_contracts(self) -> None:
        skill_text = (REPO_ROOT / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("name: es0-koreamail-handler", skill_text)
        self.assertIn('version: "0.2.2"', skill_text)
        self.assertIn("es0-KoreaMail_Handler/scripts/", skill_text)
        self.assertIn("scripts/qr_login.mjs", skill_text)
        self.assertIn("?op=open", skill_text)
        self.assertIn("?op=watch", skill_text)
        self.assertIn("?op=refresh", skill_text)
        self.assertIn("?op=cancel", skill_text)
        self.assertIn("li.no3 a", skill_text)
        self.assertIn("agentDelegatedToUser", skill_text)
        self.assertIn("WaitMsBeforeAsync: 500", skill_text)
        self.assertNotIn("스캔 완료 — 로그인 진행", skill_text)

    def test_qr_failure_modes_intermediate_sso_delayed_security_multipage_recovery_and_popup_ranking(self) -> None:
        qr_uri = (SCRIPTS_DIR / "qr_login.mjs").resolve().as_uri() + "?lib=1"
        sm_uri = (SCRIPTS_DIR / "session_manager.mjs").resolve().as_uri() + "?lib=1"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            state_path = (tmp_dir / "reg-state.json").resolve().as_posix()
            qr_out = (tmp_dir / "reg-qr.png").resolve().as_posix()

            js = f"""
            import fs from "node:fs/promises";
            const qr = await import({json.dumps(qr_uri)});
            const sm = await import({json.dumps(sm_uri)});

            // 1. Blank/placeholder #authQrImg with 0 alerts (qrVerifyReq failure:null or >10s stall) -> QR_IMAGE_NOT_READY (never fake QR_READY!)
            let screenshotCalledOnBlank = false;
            const blankQrPage = {{
              label: "p1",
              async url() {{ return "https://mail.korea.kr/"; }},
              async goto() {{}},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async waitForFunction() {{ throw new Error("Timeout 10000ms"); }},
              async waitForSelector() {{}},
              async info() {{ return {{}}; }},
              async click() {{}},
              async screenshot() {{ screenshotCalledOnBlank = true; }},
              async evaluate(fn) {{
                const prevW = globalThis.window, prevD = globalThis.document;
                globalThis.window = {{ __qrAlerts: [] }};
                globalThis.document = {{
                  querySelector: (s) => s === "#authQrImg" ? {{ getAttribute: () => "", setAttribute() {{}} }} : null,
                  getElementById: () => ({{ textContent: "1분 59초" }}),
                  body: {{ innerText: "" }},
                }};
                try {{ return await fn("#authQrImg"); }}
                finally {{ globalThis.window = prevW; globalThis.document = prevD; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [{{ id: 101, name: "km-blank-qr", ownership: "agent", createdBy: "agent" }}];
            globalThis.taskSpace = async () => ({{ spaceId: 101, pages: async () => [blankQrPage] }});
            const rBlank = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-blank-qr",
              qrOut: {json.dumps(qr_out)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 2. qrVerifyReq returns {{ result: false }} -> pushes alert while #layer-popup-qr stays hidden -> QR_OPEN_FAILED without 10s selector crash
            const hiddenErrPage = {{
              label: "p1",
              async url() {{ return "https://mail.korea.kr/"; }},
              async goto() {{}},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async waitForFunction() {{ return true; }},
              async waitForSelector() {{ throw new Error("Should not hang in waitForSelector when alert already fired"); }},
              async info() {{ return {{}}; }},
              async click() {{}},
              async evaluate(fn) {{
                const prevW = globalThis.window, prevD = globalThis.document;
                globalThis.window = {{ __qrAlerts: ["QR 코드생성에 실패하였습니다.\\r\\n 다시 시도해 주세요."] }};
                globalThis.document = {{
                  querySelector: (s) => s === "#authQrImg"
                    ? {{ getAttribute: () => "/resources/theme/default/images/pages/main/qr.png", setAttribute() {{}} }}
                    : null,
                  getElementById: (id) => id === "layer-popup-qr" ? {{ classList: {{ contains: () => false }} }} : null,
                  body: {{ innerText: "" }},
                }};
                try {{ return await fn("#authQrImg"); }}
                finally {{ globalThis.window = prevW; globalThis.document = prevD; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [{{ id: 102, name: "km-hidden-err", ownership: "agent", createdBy: "agent" }}];
            globalThis.taskSpace = async () => ({{ spaceId: 102, pages: async () => [hiddenErrPage] }});
            const rHiddenErr = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-hidden-err",
              qrOut: {json.dumps(qr_out)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 3. Delayed /installSecurity.jsp navigation with suppressed alert -> SECURITY_HANDOFF (never crash)
            let secClickedAt = 0;
            const delayedSecPage = {{
              label: "p1",
              async url() {{
                return (secClickedAt && Date.now() - secClickedAt >= 200)
                  ? "https://mail.korea.kr/installSecurity.jsp"
                  : "https://mail.korea.kr/";
              }},
              async goto() {{ secClickedAt = 0; }},
              async waitForLoadState() {{}},
              async waitForTimeout(ms) {{ await new Promise((r) => setTimeout(r, Math.min(ms, 250))); }},
              async waitForFunction() {{ return true; }},
              async waitForSelector() {{ throw new Error("Should not crash in waitForSelector"); }},
              async info() {{ return {{}}; }},
              async click(sel) {{ if (sel === "li.no3 a") secClickedAt = Date.now(); }},
              async evaluate(fn) {{
                const prevW = globalThis.window, prevD = globalThis.document;
                globalThis.window = {{
                  __qrAlerts: secClickedAt ? ["개인PC백신 프로그램이 설치되어야 인증서 로그인이 가능합니다."] : [],
                }};
                globalThis.document = {{ querySelector: () => null, getElementById: () => null }};
                try {{ return await fn("#authQrImg"); }}
                finally {{ globalThis.window = prevW; globalThis.document = prevD; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [{{ id: 103, name: "km-sec-delay", ownership: "agent", createdBy: "agent" }}];
            globalThis.taskSpace = async () => ({{ spaceId: 103, pages: async () => [delayedSecPage] }});
            const rSecDelay = await qr.runQrLoginCli({{
              op: "open",
              spaceName: "km-sec-delay",
              qrOut: {json.dumps(qr_out)},
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 4. Intermediate SSO URL (https://kmmbox.korea.kr/sso?ticket=xyz) -> waits until /mail/mainframe without calling qrCodeLogin()
            qr.resetFinishGuardForTests();
            let ssoStep = 0;
            let qrFnCalledDuringSso = false;
            const ssoPage = {{
              label: "p1",
              async url() {{
                ssoStep++;
                return ssoStep < 4
                  ? "https://kmmbox.korea.kr/sso?ticket=xyz"
                  : "https://kmmbox.korea.kr/mail/mainframe";
              }},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async info() {{ return {{}}; }},
              async evaluate(fn) {{
                const fnSrc = String(fn || "");
                if (fnSrc.includes("readyState")) return "complete";
                if (ssoStep < 4) {{
                  qrFnCalledDuringSso = true;
                }}
                return {{ dismissed: true, stillVisible: false, extended: true }};
              }},
            }};
            globalThis.listTaskSpaces = async () => [{{ id: 104, name: "km-sso", ownership: "agent", createdBy: "agent" }}];
            globalThis.taskSpace = async () => ({{
              spaceId: 104,
              ownership: "agent",
              pages: async () => [ssoPage],
              finish: async () => {{}},
            }});
            const rSso = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 104,
              timeoutMs: 3000,
              pollIntervalMs: 60,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 5. Multi-page space [hungP1, liveQrP2] -> watch skips hungP1 and completes login on liveQrP2 without calling newPage()
            qr.resetFinishGuardForTests();
            let watchNewPageCalled = false;
            const hungP1 = {{
              label: "p1",
              openedBy: "unknown",
              async url() {{ return "https://mail.korea.kr/"; }},
              async info() {{ return {{}}; }},
              async evaluate() {{
                const e = new Error("PageUnresponsiveError");
                e.name = "PageUnresponsiveError";
                throw e;
              }},
            }};
            let p2Url = "https://mail.korea.kr/";
            const liveQrP2 = {{
              label: "p2",
              async url() {{ return p2Url; }},
              async waitForLoadState() {{}},
              async waitForTimeout() {{}},
              async info() {{ return {{}}; }},
              async evaluate(fn) {{
                if (p2Url.includes("kmmbox")) return {{ dismissed: true, stillVisible: false, extended: true }};
                const prevW = globalThis.window, prevD = globalThis.document;
                globalThis.window = {{
                  __qrAlerts: [],
                  qrCodeLogin() {{ p2Url = "https://kmmbox.korea.kr/mail/mainframe"; }},
                }};
                globalThis.document = {{ getElementById: () => null }};
                try {{ return await fn(); }}
                finally {{ globalThis.window = prevW; globalThis.document = prevD; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [{{ id: 105, name: "km-multipage", ownership: "agent", createdBy: "agent" }}];
            globalThis.taskSpace = async () => ({{
              spaceId: 105,
              ownership: "agent",
              pages: async () => [hungP1, liveQrP2],
              newPage: async () => {{ watchNewPageCalled = true; throw new Error("Unexpected newPage()"); }},
              finish: async () => {{}},
            }});
            const rMulti = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 105,
              timeoutMs: 2000,
              pollIntervalMs: 60,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            // 6. Popup tab ranking: /mail/mainframe preferred over /setting/userinformation popup tab
            const adoptedLabels = [];
            const mockTaskWithPopup = {{
              pages: async () => [],
              tabs: async () => [
                {{ url: "https://kmmbox.korea.kr/setting/userinformation", active: true, page: {{ id: "popup" }} }},
                {{ url: "https://kmmbox.korea.kr/mail/mainframe", active: false, page: {{ id: "mainframe" }} }},
              ],
              adopt: async (pg) => {{
                adoptedLabels.push(pg.id);
                return {{ label: "p1", id: pg.id }};
              }},
            }};
            const chosenPrimary = await sm.resolveOrAdoptPrimaryPage(mockTaskWithPopup);

            // 7. Blank tab without window.qrCodeLogin fails fast with QR_PAGE_NOT_READY
            const aboutBlankPage = {{
              label: "p1",
              async url() {{ return "about:blank"; }},
              async waitForTimeout() {{}},
              async info() {{ return {{}}; }},
              async evaluate(fn) {{
                const prevW = globalThis.window, prevD = globalThis.document;
                globalThis.window = {{ __qrAlerts: [] }};
                globalThis.document = {{ getElementById: () => null }};
                try {{ return await fn(); }}
                finally {{ globalThis.window = prevW; globalThis.document = prevD; }}
              }},
            }};
            globalThis.listTaskSpaces = async () => [{{ id: 106, name: "km-blank-watch", ownership: "agent", createdBy: "agent" }}];
            globalThis.taskSpace = async () => ({{ spaceId: 106, ownership: "agent", pages: async () => [aboutBlankPage] }});
            const rNotReady = await qr.runQrLoginCli({{
              op: "watch",
              spaceId: 106,
              timeoutMs: 10000,
              pollIntervalMs: 50,
              stateFile: {json.dumps(state_path)},
              noExitCode: true,
            }});

            console.log(JSON.stringify({{
              rBlank,
              screenshotCalledOnBlank,
              rHiddenErr,
              rSecDelay,
              rSso,
              qrFnCalledDuringSso,
              rMulti,
              watchNewPageCalled,
              chosenPrimary,
              adoptedLabels,
              rNotReady,
            }}));
            """
            res = self._run_node_module(js)
            self.assertFalse(res["rBlank"]["ok"])
            self.assertEqual(res["rBlank"]["status"], "QR_OPEN_FAILED")
            self.assertEqual(res["rBlank"]["error_code"], "QR_IMAGE_NOT_READY")
            self.assertFalse(res["screenshotCalledOnBlank"])

            self.assertFalse(res["rHiddenErr"]["ok"])
            self.assertEqual(res["rHiddenErr"]["status"], "QR_OPEN_FAILED")
            self.assertEqual(res["rHiddenErr"]["error_code"], "QR_OPEN_FAILED")

            self.assertEqual(res["rSecDelay"]["status"], "SECURITY_HANDOFF")
            self.assertIn("installSecurity.jsp", res["rSecDelay"]["url"])

            self.assertEqual(res["rSso"]["status"], "LOGGED_IN")
            self.assertEqual(res["rSso"]["url"], "https://kmmbox.korea.kr/mail/mainframe")
            self.assertFalse(res["qrFnCalledDuringSso"])

            self.assertEqual(res["rMulti"]["status"], "LOGGED_IN")
            self.assertEqual(res["rMulti"]["pageLabel"], "p2")
            self.assertFalse(res["watchNewPageCalled"])

            self.assertEqual(res["chosenPrimary"]["id"], "mainframe")
            self.assertEqual(res["adoptedLabels"], ["mainframe"])

            self.assertEqual(res["rNotReady"]["status"], "QR_PAGE_NOT_READY")
            self.assertEqual(res["rNotReady"]["error_code"], "QR_PAGE_NOT_READY")


@unittest.skipUnless(EGO_BIN is not None, "ego-browser CLI required for real Chromium QR Login E2E")
class TestRealChromiumQrLoginE2E(unittest.TestCase):
    def _ego_eval(self, expr: str) -> tuple[subprocess.CompletedProcess[str], str]:
        proc = subprocess.run(
            [EGO_BIN, "nodejs"],
            input=expr + "\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        combined = f"{proc.stdout or ''}\n{proc.stderr or ''}"
        return proc, combined

    def _parse_last_json_obj(self, combined: str) -> dict:
        lines = [ln.strip() for ln in combined.splitlines() if ln.strip().startswith("{")]
        self.assertTrue(len(lines) > 0, f"Expected JSON object line in output:\n{combined}")
        return json.loads(lines[-1])

    def _list_spaces(self) -> list[dict]:
        proc, combined = self._ego_eval("console.log(JSON.stringify(await listTaskSpaces()));")
        self.assertEqual(proc.returncode, 0, combined)
        lines = [ln.strip() for ln in combined.splitlines() if ln.strip().startswith("[")]
        return json.loads(lines[-1])

    def test_real_chromium_qr_open_countdown_alert_suppression_refresh_autowatch_and_live_space_protection(self) -> None:
        pre_spaces = self._list_spaces()
        pre_space_ids = {s["id"] for s in pre_spaces}
        live_state_before = LIVE_STATE_FILE.read_text(encoding="utf-8") if LIVE_STATE_FILE.exists() else None

        iso_space = f"km-e2e-qr-{int(time.time() * 1000)}"
        qr_uri = (SCRIPTS_DIR / "qr_login.mjs").resolve().as_uri()
        sm_uri = (SCRIPTS_DIR / "session_manager.mjs").resolve().as_uri()

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            kmmbox_html = tmp_dir / "mock-kmmbox-mainframe.html"
            kmmbox_html.write_text(_build_kmmbox_post_qr_mainframe_html(), encoding="utf-8")
            kmmbox_uri = kmmbox_html.resolve().as_uri()

            login_html = tmp_dir / "mock-mail-korea-login.html"
            login_html.write_text(_build_mail_korea_qr_login_fixture_html(kmmbox_uri), encoding="utf-8")
            login_uri = login_html.resolve().as_uri()

            logout_html = tmp_dir / "mock-logout.html"
            logout_html.write_text("<!DOCTYPE html><html><body>Logged Out</body></html>", encoding="utf-8")
            logout_uri = logout_html.resolve().as_uri()

            state_file = tmp_dir / "isolated-session-state.json"
            state_q = state_file.resolve().as_posix()
            qr_png = tmp_dir / "korea-mail-qr.png"
            qr_png_q = qr_png.resolve().as_posix()

            try:
                # Step 1: Open QR #1 in isolated space -> clicks li.no3 a (even with 4 '모바일 공무원증' nodes!)
                p_open, out_open = self._ego_eval(
                    f"await import('{qr_uri}?op=open&qrOut={qr_png_q}&fixtureUrl={login_uri}&fixtureSuccessUrl={kmmbox_uri}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_open.returncode, 0, out_open)
                r_open = self._parse_last_json_obj(out_open)
                self.assertEqual(r_open["status"], "QR_READY")
                self.assertEqual(r_open["captureMethod"], "dom-base64")
                qr_space_id = r_open["taskSpaceId"]
                self.assertNotEqual(qr_space_id, 0)
                self.assertNotIn(qr_space_id, pre_space_ids, "Must never touch live Warm Tab (e.g. id 77) or Space 0")
                self.assertEqual(qr_png.read_bytes(), base64.b64decode(PNG_QR_1_B64))

                # Step 2A: QR #1 countdown expires (~0.75s) and fires window.alert('인증시간이 초과되었습니다...')!
                # Verify renderer does NOT freeze (window.alert suppressed!) and watch returns QR_TIMEOUT cleanly!
                p_watch1, out_watch1 = self._ego_eval(
                    f"await import('{qr_uri}?op=watch&spaceId={qr_space_id}&timeoutMs=4000&pollIntervalMs=250&fixtureSuccessUrl={kmmbox_uri}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_watch1.returncode, 2, out_watch1)
                r_watch1 = self._parse_last_json_obj(out_watch1)
                self.assertEqual(r_watch1["status"], "QR_TIMEOUT")
                self.assertEqual(r_watch1["reason"], "QR_COUNTDOWN_EXPIRED")
                self.assertTrue(r_watch1["keptOpenForRefresh"])

                # Step 2B: Refresh QR in the SAME space (#qrLoginClose -> li.no3 a -> overwrites qrOut with QR #2)
                p_ref, out_ref = self._ego_eval(
                    f"await import('{qr_uri}?op=refresh&spaceId={qr_space_id}&qrOut={qr_png_q}&fixtureUrl={login_uri}&fixtureSuccessUrl={kmmbox_uri}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_ref.returncode, 0, out_ref)
                r_ref = self._parse_last_json_obj(out_ref)
                self.assertEqual(r_ref["status"], "QR_READY")
                self.assertEqual(r_ref["taskSpaceId"], qr_space_id)
                self.assertEqual(qr_png.read_bytes(), base64.b64decode(PNG_QR_2_B64))

                # Step 2C: Non-blocking watch auto-polls window.qrCodeLogin() -> phone scan flips __qrScanApproved ->
                # redirects to kmmbox -> dismisses #login-ipinfo-overlay -> writes ACTIVE -> keeps Warm Tab!
                p_watch2, out_watch2 = self._ego_eval(
                    f"await import('{qr_uri}?op=watch&spaceId={qr_space_id}&timeoutMs=6000&pollIntervalMs=250&fixtureSuccessUrl={kmmbox_uri}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_watch2.returncode, 0, out_watch2)
                r_watch2 = self._parse_last_json_obj(out_watch2)
                self.assertEqual(r_watch2["status"], "LOGGED_IN")
                self.assertEqual(r_watch2["sessionStatus"], "ACTIVE")
                self.assertTrue(r_watch2["keptWarmTab"])
                self.assertTrue(r_watch2["ipOverlayDismissed"])
                self.assertEqual(r_watch2["sessionRetentionNotice"], SESSION_RETENTION_NOTICE)

                saved = json.loads(state_file.read_text(encoding="utf-8"))
                self.assertEqual(saved["status"], "ACTIVE")
                self.assertEqual(saved["spaceId"], qr_space_id)

                # Verify Ego Lite flipped kept Warm Tab ownership to 'user' with createdBy='agent'
                mid_spaces = self._list_spaces()
                kept_entry = next((s for s in mid_spaces if s["id"] == qr_space_id), None)
                self.assertIsNotNone(kept_entry)
                self.assertEqual(kept_entry["ownership"], "user")
                self.assertEqual(kept_entry["createdBy"], "agent")

                # Cleanly close ONLY our isolated E2E space via session_manager?op=logout
                p_out, out_logout = self._ego_eval(
                    f"await import('{sm_uri}?op=logout&logoutUrl={logout_uri}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_out.returncode, 0, out_logout)
                r_out = self._parse_last_json_obj(out_logout)
                self.assertEqual(r_out["closedTaskSpaceId"], qr_space_id)
            finally:
                cur_spaces = self._list_spaces()
                for s in cur_spaces:
                    if s["id"] not in pre_space_ids and s["id"] != 0 and s.get("createdBy") == "agent":
                        self._ego_eval(
                            f"const t = ({json.dumps(s['ownership'])} === 'user') ? await claimTaskSpace({s['id']}) : await taskSpace({s['id']}); await t.finish({{ keep: [] }});"
                        )

        post_spaces = self._list_spaces()
        self.assertEqual(
            {s["id"] for s in post_spaces},
            pre_space_ids,
            "All pre-existing spaces (including live Warm Tab 77 and Space 0) must remain intact with zero stray test spaces",
        )
        if live_state_before is not None:
            self.assertEqual(
                LIVE_STATE_FILE.read_text(encoding="utf-8"),
                live_state_before,
                "Live session-state.json must NEVER be modified by tests!",
            )

    def test_real_chromium_slow_16s_redirect_recovery_without_reconsuming_qr_token(self) -> None:
        """Verifies >15s EGO_PAGE_UNRESPONSIVE (stopped:true) navigation recovery via captured qrComplete.json redirectURL."""
        pre_spaces = self._list_spaces()
        pre_space_ids = {s["id"] for s in pre_spaces}
        live_state_before = LIVE_STATE_FILE.read_text(encoding="utf-8") if LIVE_STATE_FILE.exists() else None

        stats = {"qr_complete_calls": 0, "mainframe_hits": 0}
        mainframe_body = _build_kmmbox_post_qr_mainframe_html().encode("utf-8")

        class _DaemonServer(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        srv_port_box: list[int] = []

        class _SlowRedirectHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_GET(self) -> None:
                try:
                    if self.path.startswith("/login"):
                        login_doc = f"""<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"/></head><body>
                        <ul><li class="no3"><a href="javascript:void(0);">모바일 공무원증</a></li></ul>
                        <div id="loading" style="display:none"></div>
                        <div id="layer-popup-qr">
                          <img id="authQrImg" src="/resources/theme/default/images/pages/main/qr.png" />
                          <span id="elapsedTime">1분 59초</span>
                          <button id="qrLoginButton" onclick="window.qrCodeLogin();">확인</button>
                          <button id="qrLoginClose">취소</button>
                        </div>
                        <script>
                        document.querySelector("li.no3 a").addEventListener("click", (e) => {{
                          e.preventDefault();
                          document.getElementById("authQrImg").setAttribute("src", "data:image/png;base64,{PNG_QR_1_B64}");
                          document.getElementById("layer-popup-qr").classList.add("active");
                        }});
                        window.qrCodeLogin = function() {{
                          document.getElementById("loading").style.display = "block";
                          const xhr = new XMLHttpRequest();
                          xhr.open("POST", "/auth/qrComplete.json", true);
                          xhr.onload = function() {{
                            document.getElementById("loading").style.display = "none";
                            const data = JSON.parse(xhr.responseText);
                            if (data.result) {{
                              window.location.href = data.redirectURL;
                            }} else {{
                              alert(data.errMsg || "ERROR");
                            }}
                          }};
                          xhr.send();
                        }};
                        </script></body></html>""".encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "text/html; charset=utf-8")
                        self.end_headers()
                        self.wfile.write(login_doc)
                    elif self.path.startswith("/mail/mainframe"):
                        stats["mainframe_hits"] += 1
                        if stats["mainframe_hits"] == 1:
                            # Exceed ego-browser's 15s pending-navigation bound so stopped:true fires!
                            time.sleep(16.2)
                        else:
                            time.sleep(0.2)
                        self.send_response(200)
                        self.send_header("Content-Type", "text/html; charset=utf-8")
                        self.end_headers()
                        self.wfile.write(mainframe_body)
                    elif self.path.startswith("/logout"):
                        self.send_response(200)
                        self.send_header("Content-Type", "text/html; charset=utf-8")
                        self.end_headers()
                        self.wfile.write(b"<!DOCTYPE html><html><body>Logged Out</body></html>")
                except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                    pass

            def do_POST(self) -> None:
                try:
                    if self.path.startswith("/auth/qrComplete.json"):
                        stats["qr_complete_calls"] += 1
                        if stats["qr_complete_calls"] == 1:
                            payload = {
                                "result": True,
                                "redirectURL": f"http://127.0.0.1:{srv_port_box[0]}/mail/mainframe",
                            }
                        else:
                            payload = {"result": False, "errMsg": "TOKEN_ALREADY_CONSUMED"}
                        raw = json.dumps(payload).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json; charset=utf-8")
                        self.end_headers()
                        self.wfile.write(raw)
                except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                    pass

        srv = _DaemonServer(("127.0.0.1", 0), _SlowRedirectHandler)
        port = srv.server_address[1]
        srv_port_box.append(port)
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        iso_space = f"km-e2e-slow-{int(time.time() * 1000)}"
        qr_uri = (SCRIPTS_DIR / "qr_login.mjs").resolve().as_uri()
        login_http_url = f"http://127.0.0.1:{port}/login"
        mainframe_http_url = f"http://127.0.0.1:{port}/mail/mainframe"

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            state_file = tmp_dir / "slow-state.json"
            state_q = state_file.resolve().as_posix()
            qr_png = tmp_dir / "slow-qr.png"
            qr_png_q = qr_png.resolve().as_posix()

            try:
                p_open, out_open = self._ego_eval(
                    f"await import('{qr_uri}?op=open&qrOut={qr_png_q}&fixtureUrl={login_http_url}&fixtureSuccessUrl={mainframe_http_url}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_open.returncode, 0, out_open)
                r_open = self._parse_last_json_obj(out_open)
                self.assertEqual(r_open["status"], "QR_READY")
                slow_space_id = r_open["taskSpaceId"]
                self.assertNotIn(slow_space_id, pre_space_ids)

                p_watch, out_watch = self._ego_eval(
                    f"await import('{qr_uri}?op=watch&spaceId={slow_space_id}&timeoutMs=35000&pollIntervalMs=300&fixtureUrl={login_http_url}&fixtureSuccessUrl={mainframe_http_url}&stateFile={state_q}&spaceName={iso_space}');"
                )
                self.assertEqual(p_watch.returncode, 0, out_watch)
                r_watch = self._parse_last_json_obj(out_watch)
                self.assertEqual(r_watch["status"], "LOGGED_IN")
                self.assertTrue(r_watch["keptWarmTab"])
                self.assertTrue(r_watch["ipOverlayDismissed"])
                self.assertEqual(
                    stats["qr_complete_calls"],
                    1,
                    "One-time qrComplete.json token must NEVER be called a second time after ego-browser stops >15s nav!",
                )
                self.assertGreaterEqual(stats["mainframe_hits"], 2)
            finally:
                srv.shutdown()
                srv.server_close()
                cur_spaces = self._list_spaces()
                for s in cur_spaces:
                    if s["id"] not in pre_space_ids and s["id"] != 0 and s.get("createdBy") == "agent":
                        self._ego_eval(
                            f"const t = ({json.dumps(s['ownership'])} === 'user') ? await claimTaskSpace({s['id']}) : await taskSpace({s['id']}); await t.finish({{ keep: [] }});"
                        )

        post_spaces = self._list_spaces()
        self.assertEqual({s["id"] for s in post_spaces}, pre_space_ids)
        if live_state_before is not None:
            self.assertEqual(LIVE_STATE_FILE.read_text(encoding="utf-8"), live_state_before)


if __name__ == "__main__":
    unittest.main()
