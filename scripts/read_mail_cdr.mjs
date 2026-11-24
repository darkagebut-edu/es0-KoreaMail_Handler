// Stage 1 CDR (Part A): Browser-side visible DOM & header extractor for 공직자통합메일
// Traverses iframe#mail-viewpanel-r3-iframe using real Chromium getComputedStyle,
// dropping <script>, <style>, HTML comments, display:none, visibility:hidden,
// opacity < 0.1 (including filter:opacity), font-size < 4px, line-height === 0,
// sub-3px scaled glyphs, ancestor overflow:hidden clipped elements, offscreen elements,
// and foreground ~= background low-contrast hidden text.
//
// SECURITY INVARIANT:
// Never prints raw email subject/headers/body or page.snapshot() to stdout.
// Writes raw visible AST JSON to ?out=<absolute_path> for scripts/cdr_sanitize.py.
//
// Usage (via ego-browser nodejs — remember process.env is NOT inherited):
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/read_mail_cdr.mjs?spaceId=7&row=0&out=C:/.../raw-mail.json')"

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

function parseInputs() {
  const params = new URL(import.meta.url).searchParams;
  const outPathRaw = (params.get("out") || "").trim();
  const spaceIdParam = params.get("spaceId");
  const spaceName = (params.get("spaceName") || "").trim() || DEFAULT_AGENT_SPACE_NAME;
  const rowParam = params.get("row");
  const fixtureUrl = (params.get("fixtureUrl") || "").trim();
  const stateFileRaw = (params.get("stateFile") || "").trim();
  const keepOpenParam = params.get("keepOpen");

  if (!outPathRaw || !path.isAbsolute(outPathRaw)) {
    throw new Error(
      "Missing or non-absolute ?out=<absolute_json_path> query parameter. Raw mail data must never be printed to stdout."
    );
  }

  if (fixtureUrl && !fixtureUrl.startsWith("file:///")) {
    throw new Error("fixtureUrl must be a local file:/// URL when provided.");
  }

  const rowIndex =
    rowParam !== null && rowParam !== "" ? Number.parseInt(rowParam, 10) : null;
  if (rowIndex !== null && (!Number.isInteger(rowIndex) || rowIndex < 0)) {
    throw new Error(`Invalid ?row=${rowParam}: expected non-negative integer.`);
  }

  let requestedSpaceId = null;
  if (spaceIdParam !== null && spaceIdParam !== "") {
    requestedSpaceId = Number.parseInt(spaceIdParam, 10);
    if (!Number.isInteger(requestedSpaceId) || requestedSpaceId < 0) {
      throw new Error(`Invalid ?spaceId=${spaceIdParam}: expected positive integer.`);
    }
    if (requestedSpaceId === 0) {
      throw new Error("Core Guardrail violation: refusing to access user-owned Space 0.");
    }
  }

  const isEphemeralFixture = Boolean(fixtureUrl && requestedSpaceId === null && !stateFileRaw);
  const keepOpen = isEphemeralFixture
    ? keepOpenParam === "1"
    : keepOpenParam === null
      ? true
      : keepOpenParam !== "0";

  return {
    outPathRaw,
    requestedSpaceId,
    spaceName,
    rowIndex,
    fixtureUrl,
    keepOpen,
    isEphemeralFixture,
    hasExplicitStateFile: Boolean(stateFileRaw),
    stateFilePath: resolveStateFilePath(stateFileRaw),
  };
}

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
    const firstCell = document.querySelector("div.x-grid3-col-subject");
    if (!listTab) return false;
    const isActive = listTab.classList.contains("x-tab-strip-active");
    const cellRect = firstCell?.getBoundingClientRect();
    const cellHidden = !cellRect || cellRect.width === 0 || cellRect.height === 0;
    return !isActive || cellHidden;
  });
  if (needsSwitch) {
    await page.click("#r3-tap-wrap__maillist", { label: "activate maillist tab" });
    await page.waitForSelector("div.x-grid3-col-subject", { state: "visible", timeout: 8000 });
    await page.waitForTimeout(250);
  }
}

async function openRowAndWaitForViewer(page, targetRow) {
  await ensureMailListTabVisible(page);

  const visibleRows = await page.evaluate(
    () => document.querySelectorAll("div.x-grid3-col-subject").length
  );
  if (targetRow >= visibleRows) {
    const outOfRangeErr = new Error(
      `MAIL_ROW_OUT_OF_RANGE: Requested row ${targetRow}, visible rows: ${visibleRows}.`
    );
    outOfRangeErr.errorCode = "MAIL_ROW_OUT_OF_RANGE";
    outOfRangeErr.visibleRows = visibleRows;
    throw outOfRangeErr;
  }

  // Mark any existing viewer document so we can detect fresh iframe load
  await page.evaluate(() => {
    const ifr = document.querySelector("iframe#mail-viewpanel-r3-iframe");
    if (ifr?.contentDocument) {
      ifr.contentDocument.__cdrStaleMarker = true;
    }
  });

  // CRITICAL ExtJS Grid Gotcha: click at { x: 25, y: 10 } to avoid timeMillis overlay
  await page.click(`div.x-grid3-col-subject >> nth=${targetRow}`, {
    position: { x: 25, y: 10 },
    label: "open mail row for CDR",
  });
  await page.waitForTimeout(300);
  const rowAlert = await dismissDialogIfPresent(page);
  if (rowAlert) {
    throw new Error(`MAIL_OPEN_ALERT: ${rowAlert}`);
  }

  await page.waitForSelector("iframe#mail-viewpanel-r3-iframe", {
    state: "visible",
    timeout: 10000,
  });

  try {
    await page.waitForFunction(
      () => {
        const ifr = document.querySelector("iframe#mail-viewpanel-r3-iframe");
        const doc = ifr?.contentDocument;
        return Boolean(
          doc &&
            !doc.__cdrStaleMarker &&
            doc.readyState === "complete" &&
            (doc.querySelector("#content") || doc.querySelector("#subject-text"))
        );
      },
      undefined,
      { timeout: 4000 }
    );
  } catch {
    // Same row re-clicked or fast load: wait briefly and ensure readyState complete
    await page.waitForTimeout(800);
  }
  await page.waitForTimeout(300);
}

async function executeMain() {
  const {
    outPathRaw,
    requestedSpaceId,
    spaceName,
    rowIndex,
    fixtureUrl,
    keepOpen,
    isEphemeralFixture,
    hasExplicitStateFile,
    stateFilePath,
  } = parseInputs();

  let task;
  let page;
  let reusedWarmTab = false;
  const shouldPersistState = !fixtureUrl || hasExplicitStateFile;
  const fgLock = shouldPersistState
    ? await acquireForegroundLock(stateFilePath, "read_mail_cdr")
    : null;

  if (isEphemeralFixture && !hasExplicitStateFile) {
    try {
      task = await taskSpace(`korea-mail-cdr-fixture-${Date.now()}`);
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
        preferSavedSpace: !isEphemeralFixture || hasExplicitStateFile,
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
      await dismissDialogIfPresent(page);
      const cur = await page.url();
      if (cur !== fixtureUrl) {
        await page.goto(fixtureUrl, { timeout: 15000 });
        await page.waitForLoadState();
        await page.waitForTimeout(300);
      }
      await dismissDialogIfPresent(page);
      await dismissLoginIpInfoOverlay(page);
      if (rowIndex !== null) {
        await openRowAndWaitForViewer(page, rowIndex);
      }
    } else {
      const preAlert = await dismissDialogIfPresent(page);
      const currentUrl = await page.url();
      let navAlert = null;
      if (
        !isAutoLogoutDialogMessage(preAlert) &&
        !currentUrl.startsWith("https://kmmbox.korea.kr/mail/")
      ) {
        await page.goto("https://kmmbox.korea.kr/mail/mainframe", { timeout: 20000 });
        await page.waitForTimeout(1500);
        navAlert = await dismissDialogIfPresent(page);
      }
      const alertMsg = [preAlert, navAlert].filter(Boolean).join(" | ") || null;
      const hasLogoutAlert =
        isAutoLogoutDialogMessage(preAlert) || isAutoLogoutDialogMessage(navAlert);
      const postUrl = await page.url();
      const isLoggedIn =
        !hasLogoutAlert &&
        postUrl.startsWith("https://kmmbox.korea.kr/mail/") &&
        !postUrl.includes("login");
      if (!isLoggedIn) {
        shouldKeepWarm = false;
        if (shouldPersistState) {
          await writeSessionState(
            {
              status: "DISCONNECTED_BY_SERVER",
              spaceId: null,
              pageLabel: null,
              currentUrl: postUrl,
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
            url: postUrl,
            alertMsg,
            keptWarmTab: false,
          })
        );
        if (globalThis.process) {
          globalThis.process.exitCode = 2;
        }
        return;
      }

      // Auto-dismiss IP-change notice (#login-ipinfo-overlay / #login-ipinfo) so it cannot block row/tab clicks
      await dismissLoginIpInfoOverlay(page);

      if (rowIndex !== null) {
        await openRowAndWaitForViewer(page, rowIndex);
      } else {
        await page.waitForSelector("iframe#mail-viewpanel-r3-iframe", {
          state: "visible",
          timeout: 10000,
        });
      }
    }

    // Serialize inside page.evaluate as JSON string to avoid CDP deep-object reference limits
    const extractedJson = await page.evaluate(
      ({ allowTopDocumentFallback }) => {
        const iframe = document.querySelector("iframe#mail-viewpanel-r3-iframe");
        const doc = iframe?.contentDocument || (allowTopDocumentFallback ? document : null);
        const win = iframe?.contentWindow || (allowTopDocumentFallback ? window : null);

        if (!doc || !win) {
          return JSON.stringify({ error: "mail-viewpanel-r3-iframe contentDocument not ready" });
        }

        const DROP_TAGS = new Set([
          "SCRIPT",
          "STYLE",
          "NOSCRIPT",
          "TEMPLATE",
          "IFRAME",
          "FRAME",
          "FRAMESET",
          "OBJECT",
          "EMBED",
          "APPLET",
          "SVG",
          "CANVAS",
          "META",
          "LINK",
          "HEAD",
          "TITLE",
          "AUDIO",
          "VIDEO",
          "MAP",
          "AREA",
        ]);

        const BLOCK_TAGS = new Set([
          "DIV",
          "P",
          "H1",
          "H2",
          "H3",
          "H4",
          "H5",
          "H6",
          "BLOCKQUOTE",
          "PRE",
          "SECTION",
          "ARTICLE",
          "HEADER",
          "FOOTER",
          "MAIN",
          "ASIDE",
          "NAV",
          "ADDRESS",
          "FIGCAPTION",
          "FIGURE",
          "DL",
          "DT",
          "DD",
          "FORM",
          "FIELDSET",
          "TR",
        ]);

        const stats = {
          droppedTags: 0,
          droppedHiddenStyles: 0,
          droppedLowContrast: 0,
          droppedOffscreen: 0,
        };

        function parseRgba(str) {
          if (!str || str === "transparent") return [0, 0, 0, 0];
          const m = str.match(
            /rgba?\(\s*([0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)(?:[\s,/]+([0-9.]+))?\s*\)/i
          );
          if (!m) return null;
          return [
            Math.min(255, Math.max(0, parseFloat(m[1]))),
            Math.min(255, Math.max(0, parseFloat(m[2]))),
            Math.min(255, Math.max(0, parseFloat(m[3]))),
            m[4] !== undefined ? Math.min(1, Math.max(0, parseFloat(m[4]))) : 1,
          ];
        }

        function parseFilterOpacity(filterStr) {
          if (!filterStr || filterStr === "none") return 1.0;
          let factor = 1.0;
          const re = /opacity\(\s*([0-9.]+)(%)?\s*\)/gi;
          let m;
          while ((m = re.exec(filterStr)) !== null) {
            const v = parseFloat(m[1]);
            if (Number.isFinite(v)) {
              const norm = m[2] === "%" ? v / 100 : v;
              factor *= Math.min(1, Math.max(0, norm));
            }
          }
          return factor;
        }

        function parseGradientStops(bgImage) {
          if (!bgImage || bgImage === "none" || !bgImage.includes("gradient")) {
            return [];
          }
          const stops = [];
          const re = /rgba?\(\s*[0-9.]+[\s,]+[0-9.]+[\s,]+[0-9.]+(?:[\s,/]+[0-9.]+)?\s*\)/gi;
          let match;
          while ((match = re.exec(bgImage)) !== null) {
            const c = parseRgba(match[0]);
            if (c) stops.push(c);
          }
          return stops;
        }

        function compositeColor(fg, bg) {
          const a = fg[3];
          if (a <= 0) return [bg[0], bg[1], bg[2]];
          if (a >= 1) return [fg[0], fg[1], fg[2]];
          return [
            fg[0] * a + bg[0] * (1 - a),
            fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a),
          ];
        }

        function relLuminance(rgb) {
          const chan = (v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * chan(rgb[0]) + 0.7152 * chan(rgb[1]) + 0.0722 * chan(rgb[2]);
        }

        function isLowContrast(renderedRgb, bgRgb) {
          const dist = Math.hypot(
            renderedRgb[0] - bgRgb[0],
            renderedRgb[1] - bgRgb[1],
            renderedRgb[2] - bgRgb[2]
          );
          const l1 = relLuminance(renderedRgb);
          const l2 = relLuminance(bgRgb);
          const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          return contrast < 1.12 || (dist < 22 && contrast < 1.18);
        }

        function intersectClipRect(prevClip, el, cs) {
          const tag = el.tagName?.toUpperCase() || "";
          if (tag === "BR" || tag === "HR" || tag === "TR" || tag === "TBODY" || tag === "THEAD" || tag === "HTML" || tag === "BODY") {
            return prevClip;
          }
          const ovX = cs.overflowX;
          const ovY = cs.overflowY;
          const clipsX = ovX === "hidden" || ovX === "clip";
          const clipsY = ovY === "hidden" || ovY === "clip";
          if (!clipsX && !clipsY) {
            return prevClip;
          }
          const rect = el.getBoundingClientRect();
          const elLeft = rect.left + win.scrollX;
          const elRight = rect.right + win.scrollX;
          const elTop = rect.top + win.scrollY;
          const elBottom = rect.bottom + win.scrollY;
          return {
            left: clipsX ? Math.max(prevClip.left, elLeft) : prevClip.left,
            right: clipsX ? Math.min(prevClip.right, elRight) : prevClip.right,
            top: clipsY ? Math.max(prevClip.top, elTop) : prevClip.top,
            bottom: clipsY ? Math.min(prevClip.bottom, elBottom) : prevClip.bottom,
          };
        }

        function computeInitialContext(startEl) {
          const chain = [];
          let cur = startEl?.parentElement || null;
          while (cur) {
            chain.push(cur);
            cur = cur.parentElement;
          }
          chain.reverse();
          let bg = [255, 255, 255];
          let opacity = 1.0;
          let hasUnknownBgImage = false;
          let clipRect = {
            left: -Infinity,
            right: Infinity,
            top: -Infinity,
            bottom: Infinity,
          };
          for (const anc of chain) {
            const cs = win.getComputedStyle(anc);
            if (cs.display === "none" || anc.hidden) {
              return null;
            }
            const op = parseFloat(cs.opacity);
            if (Number.isFinite(op)) opacity *= op;
            opacity *= parseFilterOpacity(cs.filter);
            const c = parseRgba(cs.backgroundColor);
            if (c && c[3] > 0) {
              bg = compositeColor(c, bg);
            }
            if (cs.backgroundImage && cs.backgroundImage !== "none" && /url\(/i.test(cs.backgroundImage)) {
              hasUnknownBgImage = true;
            }
            clipRect = intersectClipRect(clipRect, anc, cs);
            if (clipRect.right - clipRect.left < 2 || clipRect.bottom - clipRect.top < 2) {
              return null;
            }
          }
          if (opacity < 0.1) return null;
          return { bg, opacity, hasUnknownBgImage, gradientStops: [], clipRect };
        }

        function stepElementContext(el, parentCtx) {
          const tag = el.tagName?.toUpperCase() || "";
          if (DROP_TAGS.has(tag)) {
            stats.droppedTags++;
            return null;
          }
          if (tag === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "hidden") {
            stats.droppedTags++;
            return null;
          }
          if (el.hidden) {
            stats.droppedHiddenStyles++;
            return null;
          }

          const cs = win.getComputedStyle(el);
          if (cs.display === "none") {
            stats.droppedHiddenStyles++;
            return null;
          }

          const ownOpacity = Number.isFinite(parseFloat(cs.opacity)) ? parseFloat(cs.opacity) : 1.0;
          const filterOpacity = parseFilterOpacity(cs.filter);
          const opacity = parentCtx.opacity * ownOpacity * filterOpacity;
          if (opacity < 0.1) {
            stats.droppedHiddenStyles++;
            return null;
          }

          // Clip / zero-transform checks
          const clip = (cs.clip || "").replace(/\s+/g, "");
          const clipPath = (cs.clipPath || "").replace(/\s+/g, "");
          const transform = (cs.transform || "").replace(/\s+/g, "");
          if (
            clip === "rect(0px,0px,0px,0px)" ||
            /^inset\((?:50%|100%)/.test(clipPath) ||
            /^circle\(0/.test(clipPath) ||
            /^polygon\(0%?0%?,0%?0%?/.test(clipPath) ||
            transform === "matrix(0,0,0,0,0,0)" ||
            /scale\(0(?:,0)?\)/.test(transform)
          ) {
            stats.droppedHiddenStyles++;
            return null;
          }

          // Update cumulative overflow:hidden/clip bounding box
          const clipRect = intersectClipRect(parentCtx.clipRect, el, cs);
          if (clipRect.right - clipRect.left < 2 || clipRect.bottom - clipRect.top < 2) {
            stats.droppedHiddenStyles++;
            return null;
          }

          let bg = parentCtx.bg;
          let hasUnknownBgImage = parentCtx.hasUnknownBgImage;
          let gradientStops = parentCtx.gradientStops;

          const bgCol = parseRgba(cs.backgroundColor);
          if (bgCol && bgCol[3] > 0) {
            bg = compositeColor(bgCol, bg);
            if (bgCol[3] > 0.85) {
              hasUnknownBgImage = false;
              gradientStops = [];
            }
          }

          if (cs.backgroundImage && cs.backgroundImage !== "none") {
            if (/url\(/i.test(cs.backgroundImage)) {
              hasUnknownBgImage = true;
            } else if (cs.backgroundImage.includes("gradient")) {
              const stops = parseGradientStops(cs.backgroundImage);
              if (stops.length > 0) {
                gradientStops = stops.map((s) => compositeColor(s, bg));
              }
            }
          }

          return { cs, ctx: { bg, opacity, hasUnknownBgImage, gradientStops, clipRect } };
        }

        function checkVisibleTextNode(textNode, parentCs, ctx) {
          const raw = textNode.nodeValue || "";
          if (!raw) return null;
          // Preserve single whitespace separators between inline siblings without running heavy checks
          if (raw.trim().length === 0) {
            return /[\t \n\r]/.test(raw) ? " " : null;
          }

          if (parentCs.visibility === "hidden" || parentCs.visibility === "collapse") {
            stats.droppedHiddenStyles++;
            return null;
          }

          const fontSize = parseFloat(parentCs.fontSize);
          if (Number.isFinite(fontSize) && fontSize < 4) {
            stats.droppedHiddenStyles++;
            return null;
          }

          if (parentCs.lineHeight && parentCs.lineHeight !== "normal") {
            const lh = parseFloat(parentCs.lineHeight);
            if (Number.isFinite(lh) && lh <= 0.5) {
              stats.droppedHiddenStyles++;
              return null;
            }
          }

          // Check actual rendered glyph bounding box, sub-3px scale hiding & offscreen coordinates
          const range = doc.createRange();
          range.selectNodeContents(textNode);
          const rRect = range.getBoundingClientRect();
          if (rRect.width < 1 || rRect.height < 3) {
            stats.droppedHiddenStyles++;
            return null;
          }
          const docLeft = rRect.left + win.scrollX;
          const docRight = rRect.right + win.scrollX;
          const docTop = rRect.top + win.scrollY;
          const docBottom = rRect.bottom + win.scrollY;
          if (
            docRight <= 0 ||
            docBottom <= 0 ||
            docLeft < -300 ||
            docTop < -300 ||
            docLeft > 3500
          ) {
            stats.droppedOffscreen++;
            return null;
          }

          // Intersect glyph rect against ancestor overflow:hidden / overflow:clip containers
          if (ctx.clipRect) {
            const visLeft = Math.max(docLeft, ctx.clipRect.left);
            const visRight = Math.min(docRight, ctx.clipRect.right);
            const visTop = Math.max(docTop, ctx.clipRect.top);
            const visBottom = Math.min(docBottom, ctx.clipRect.bottom);
            if (visRight - visLeft < 1 || visBottom - visTop < 2) {
              stats.droppedHiddenStyles++;
              return null;
            }
          }

          // Foreground vs effective ancestor background contrast check
          const fillStr =
            parentCs.webkitTextFillColor && parentCs.webkitTextFillColor !== ""
              ? parentCs.webkitTextFillColor
              : parentCs.color;
          const fg = parseRgba(fillStr) || parseRgba(parentCs.color);
          if (fg) {
            const effAlpha = fg[3] * ctx.opacity;
            if (effAlpha < 0.1) {
              stats.droppedLowContrast++;
              return null;
            }
            if (!ctx.hasUnknownBgImage) {
              if (ctx.gradientStops && ctx.gradientStops.length > 0) {
                const hiddenOnAllStops = ctx.gradientStops.every((stopBg) => {
                  const ren = compositeColor([fg[0], fg[1], fg[2], effAlpha], stopBg);
                  return isLowContrast(ren, stopBg);
                });
                if (hiddenOnAllStops) {
                  stats.droppedLowContrast++;
                  return null;
                }
              } else {
                const ren = compositeColor([fg[0], fg[1], fg[2], effAlpha], ctx.bg);
                if (isLowContrast(ren, ctx.bg)) {
                  stats.droppedLowContrast++;
                  return null;
                }
              }
            }
          }

          return raw;
        }

        function walkNode(node, parentCs, ctx) {
          if (node.nodeType === 8 /* COMMENT_NODE */) {
            return null;
          }
          if (node.nodeType === 3 /* TEXT_NODE */) {
            if (!parentCs) return null;
            const txt = checkVisibleTextNode(node, parentCs, ctx);
            return txt !== null ? { type: "text", text: txt } : null;
          }
          if (node.nodeType !== 1 /* ELEMENT_NODE */) {
            return null;
          }

          const el = node;
          const tag = el.tagName.toUpperCase();

          const stepped = stepElementContext(el, ctx);
          if (!stepped) return null;
          const { cs, ctx: nextCtx } = stepped;

          if (tag === "BR") return { type: "br" };
          if (tag === "HR") return { type: "hr" };

          if (tag === "A") {
            const children = walkChildren(el, cs, nextCtx);
            if (children.length === 0) return null;
            return {
              type: "link",
              rawHref: el.getAttribute("href") || "",
              resolvedHref: el.href || "",
              children,
            };
          }

          if (tag === "TABLE") {
            const role = (el.getAttribute("role") || "").toLowerCase();
            // Collect direct TR elements belonging to this table (not nested tables)
            const trEls = Array.from(el.querySelectorAll("tr")).filter(
              (tr) => tr.closest("table") === el
            );
            const hasNestedTable = Array.from(el.querySelectorAll("table")).some((sub) => {
              if (sub === el || sub.offsetWidth <= 0 || sub.offsetHeight <= 0) return false;
              const subCs = win.getComputedStyle(sub);
              return (
                subCs.display !== "none" &&
                subCs.visibility !== "hidden" &&
                (Number.isNaN(parseFloat(subCs.opacity)) || parseFloat(subCs.opacity) >= 0.1)
              );
            });

            if (role === "presentation" || role === "none" || hasNestedTable) {
              const children = walkChildren(el, cs, nextCtx);
              return children.length > 0 ? { type: "block", tag: "DIV", children } : null;
            }

            const rows = [];
            for (const tr of trEls) {
              const trStep = stepElementContext(tr, nextCtx);
              if (!trStep) continue;
              const cellEls = Array.from(tr.children).filter((c) => {
                const ct = c.tagName?.toUpperCase();
                return ct === "TD" || ct === "TH";
              });
              const cells = [];
              for (const cell of cellEls) {
                const cellStep = stepElementContext(cell, trStep.ctx);
                if (!cellStep) continue;
                const cellChildren = walkChildren(cell, cellStep.cs, cellStep.ctx);
                cells.push({
                  type: "cell",
                  isHeader: cell.tagName.toUpperCase() === "TH",
                  colspan: Math.min(20, Math.max(1, cell.colSpan || 1)),
                  children: cellChildren,
                });
              }
              if (cells.length > 0) {
                rows.push({ type: "tr", cells });
              }
            }
            if (rows.length === 0) return null;
            return { type: "table", rows };
          }

          if (tag === "UL" || tag === "OL") {
            const children = walkChildren(el, cs, nextCtx);
            return children.length > 0
              ? { type: "list", ordered: tag === "OL", children }
              : null;
          }

          if (tag === "LI") {
            const children = walkChildren(el, cs, nextCtx);
            return children.length > 0 ? { type: "li", children } : null;
          }

          const children = walkChildren(el, cs, nextCtx);
          if (children.length === 0) return null;

          if (BLOCK_TAGS.has(tag) || cs.display === "block" || cs.display === "list-item") {
            return { type: "block", tag, children };
          }
          return { type: "inline", children };
        }

        function walkChildren(el, cs, ctx) {
          const out = [];
          for (const child of el.childNodes) {
            const res = walkNode(child, cs, ctx);
            if (res) out.push(res);
          }
          return out;
        }

        function extractVisiblePlainText(rootEl) {
          if (!rootEl) return "";
          const initCtx = computeInitialContext(rootEl);
          if (!initCtx) return "";
          const stepped = stepElementContext(rootEl, initCtx);
          if (!stepped) return "";
          const ast = walkChildren(rootEl, stepped.cs, stepped.ctx);
          const flatten = (nodes) =>
            nodes
              .map((n) => {
                if (n.type === "text") return n.text;
                if (n.type === "br") return "\n";
                if (n.type === "table" && Array.isArray(n.rows)) {
                  return n.rows
                    .map((r) =>
                      (r.cells || []).map((c) => flatten(c.children || [])).join(" ")
                    )
                    .join(" ");
                }
                if (n.children) return flatten(n.children);
                return "";
              })
              .join("");
          return flatten(ast).replace(/\s+/g, " ").trim();
        }

        // 1. Metadata extraction (using visibility checks so hidden header spans are also stripped)
        const subjectEl = doc.querySelector("#subject-text");
        const subject = extractVisiblePlainText(subjectEl);

        const headers = {};
        for (const dt of Array.from(doc.querySelectorAll("dt.text"))) {
          const label = extractVisiblePlainText(dt);
          const dd = dt.nextElementSibling;
          if (label && dd && dd.tagName?.toUpperCase() === "DD") {
            headers[label] = extractVisiblePlainText(dd);
          }
        }

        // Fallback date lookup if not present in dt/dd pairs
        let fallbackDate = "";
        const dateCand = doc.querySelector(
          "#receive-date, .view-date, .mail-date, .header-date, dd.date, .date"
        );
        if (
          dateCand &&
          (!doc.querySelector("#content") || !doc.querySelector("#content").contains(dateCand))
        ) {
          fallbackDate = extractVisiblePlainText(dateCand);
        }

        const attachSet = new Set();
        const attachments = [];
        for (const a of Array.from(
          doc.querySelectorAll('.attach-list a[onclick*="attachDownload"], .attach-list .attach-name')
        )) {
          const name = extractVisiblePlainText(a);
          if (
            name &&
            name !== "다운로드" &&
            name !== "미리보기" &&
            name !== "PC저장" &&
            !attachSet.has(name)
          ) {
            attachSet.add(name);
            attachments.push(name);
          }
        }

        // 2. Body AST extraction
        const bodyRoot = doc.querySelector("#content") || doc.body;
        const rootInitCtx = computeInitialContext(bodyRoot);
        let bodyAst = [];
        if (bodyRoot && rootInitCtx) {
          const steppedBody = stepElementContext(bodyRoot, rootInitCtx);
          if (steppedBody) {
            bodyAst = walkChildren(bodyRoot, steppedBody.cs, steppedBody.ctx);
          }
        }

        return JSON.stringify({
          schema: "korea-mail-cdr-raw/0.1.0",
          extractedAt: new Date().toISOString(),
          metadataRaw: {
            subject,
            headers,
            fallbackDate,
            attachments,
          },
          bodyAst,
          browserCdrStats: stats,
        });
      },
      { allowTopDocumentFallback: Boolean(fixtureUrl) }
    );

    const extracted = JSON.parse(extractedJson);
    if (extracted?.error) {
      throw new Error(extracted.error);
    }

    await fs.mkdir(path.dirname(outPathRaw), { recursive: true });
    const serialized = JSON.stringify(extracted, null, 2);
    await fs.writeFile(outPathRaw, serialized, "utf8");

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
        status: "CDR_RAW_EXTRACTED",
        taskSpaceId: task.spaceId,
        reusedWarmTab,
        keptWarmTab: shouldKeepWarm,
        sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
        rowIndex,
        outPath: outPathRaw,
        attachmentCount: extracted.metadataRaw?.attachments?.length || 0,
        browserCdrStats: extracted.browserCdrStats,
        nextStep:
          "Run scripts/cdr_sanitize.py on outPath. Do NOT call page.snapshot() while mail body is open.",
      })
    );
  } catch (err) {
    if (err?.errorCode === "MAIL_ROW_OUT_OF_RANGE") {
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
          ok: false,
          status: "ERROR",
          error_code: "MAIL_ROW_OUT_OF_RANGE",
          message: err.message,
          rowIndex,
          visibleRows: err.visibleRows,
          taskSpaceId: task.spaceId,
          reusedWarmTab,
          keptWarmTab: shouldKeepWarm,
          sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
        })
      );
      if (globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      return;
    }
    throw err;
  } finally {
    try {
      await finishWarmSpace(task, page, { keepOpen: shouldKeepWarm });
    } finally {
      await releaseForegroundLock(fgLock);
    }
  }
}

if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  await executeMain();
}
