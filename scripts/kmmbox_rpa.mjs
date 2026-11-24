// System 1 Mechanical RPA Dispatcher + System 2 Structured Escalation Engine
// for 공직자통합메일 (kmmbox.korea.kr) — es0-KoreaMail_Handler v0.2.0
//
// Supported Operations (`?op=<name>` and/or `?argsFile=<absolute_utf8_json_path>`):
//   Mail & Folders:
//     - list_mails
//     - mark_seen
//     - mark_unseen
//     - list_folders
//     - create_folder
//     - move_mails
//     - delete_mails                (Safety Gate: requires approved=true)
//   Address Book Contacts & Groups:
//     - list_contacts
//     - add_contact
//     - delete_contacts             (Safety Gate: requires approved=true)
//     - detach_contacts_from_group
//     - list_groups
//     - add_group
//     - delete_group                (Safety Gate: requires approved=true; pre-checks GROUP_NOT_EMPTY)
//
// Usage (via ego-browser nodejs — remember process.env is NOT inherited):
//   ego-browser nodejs -e "await import('file:///C:/Users/<user>/.gemini/config/skills/es0-KoreaMail_Handler/scripts/kmmbox_rpa.mjs?op=list_mails&argsFile=C:/.../args.json')"

import fs from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_AGENT_SPACE_NAME,
  SERVER_DISCONNECTED_REASON,
  SESSION_RETENTION_NOTICE,
  acquireForegroundLock,
  acquireWarmSession,
  ensureActiveKmmboxPage,
  finishWarmSpace,
  releaseForegroundLock,
  resetFinishGuardForTests,
  resolveStateFilePath,
  writeSessionState,
} from "./session_manager.mjs?lib=1";

// Zero-width, bidi override, Unicode tag (U+E0000..U+E007F), Hangul filler & C0/C1 control chars
const INVISIBLE_OR_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]|\uDB40[\uDC00-\uDC7F]/g;
const SPOTLIGHT_BREAKOUT_RE = /<<<\s*(?:END_)?UNTRUSTED_MAIL_BODY_[^>]*>>>/gi;

// Exact kmmbox folder name special-character rule from mail/handlers.js:1939
const INVALID_FOLDER_NAME_RE = /[\{\}\[\]\/?.,;:|\)*~`!^\-_+┼<>@\#$%&'"\\\(\=]/;
const MAX_FOLDER_NAME_LENGTH = 15;

const EMAIL_FORMAT_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const SYSTEM_FOLDER_ALIASES = new Map([
  ["inbox", 1],
  ["받은메일함", 1],
  ["받은편지함", 1],
  ["sent", 4],
  ["outbox", 4],
  ["보낸메일함", 4],
  ["보낸편지함", 4],
  ["draft", 5],
  ["drafts", 5],
  ["임시보관함", 5],
  ["reserved", 6],
  ["preenment", 6],
  ["예약메일함", 6],
  ["예약발송함", 6],
  ["trash", 7],
  ["휴지통", 7],
  ["휴지통메일함", 7],
  ["tome", 8],
  ["내게쓴메일함", 8],
  ["내게보낸메일함", 8],
  ["spam", 91],
  ["스팸메일함", 91],
]);

const SYSTEM_GROUP_ALIASES = new Map([
  ["전체 주소록", -1],
  ["전체주소록", -1],
  ["개인주소록", -1],
  ["개인 주소록", -1],
  ["전체", -1],
  ["all", -1],
  ["자주쓰는 주소", -2],
  ["자주쓰는주소", -2],
  ["자주 쓰는 주소", -2],
  ["important", -2],
  ["미지정", -3],
  ["ungrouped", -3],
]);

export function sanitizeMetadataString(val) {
  if (val === null || val === undefined) return "";
  return String(val)
    .normalize("NFKC")
    .replace(INVISIBLE_OR_CONTROL_RE, "")
    .replace(SPOTLIGHT_BREAKOUT_RE, "[STRIPPED_MARKER]")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}

export function buildFormUrlEncodedEntries(paramsObj) {
  const entries = [];
  if (!paramsObj || typeof paramsObj !== "object") {
    return entries;
  }
  for (const [key, val] of Object.entries(paramsObj)) {
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item !== undefined && item !== null) {
          entries.push([key, String(item)]);
        }
      }
    } else {
      entries.push([key, String(val)]);
    }
  }
  return entries;
}

export function buildFormUrlEncodedBody(paramsObj) {
  const usp = new URLSearchParams();
  for (const [k, v] of buildFormUrlEncodedEntries(paramsObj)) {
    usp.append(k, v);
  }
  return usp.toString();
}

export function validateContactEmail(rawEmail) {
  const trimmed = sanitizeMetadataString(rawEmail);
  if (!trimmed) {
    return { valid: false, reason: "EMPTY_EMAIL", message: "이메일 주소를 입력하세요." };
  }
  const lower = trimmed.toLowerCase();
  if (lower.endsWith(".kp") || lower.endsWith(".kp>") || lower.includes("@kp")) {
    return {
      valid: false,
      reason: "BLOCKED_KP_DOMAIN",
      message: "북한도메인(.kp) 이메일 주소는 주소록에 등록할 수 없습니다.",
    };
  }
  if (!EMAIL_FORMAT_RE.test(trimmed)) {
    return {
      valid: false,
      reason: "INVALID_EMAIL_FORMAT",
      message: `이메일 주소 형식에 맞지 않습니다: '${trimmed}'`,
    };
  }
  const [localPart, domainPart] = trimmed.split("@");
  if (localPart.length === 1 && !/^[A-Za-z0-9]$/.test(localPart)) {
    return {
      valid: false,
      reason: "INVALID_SINGLE_CHAR_LOCAL",
      message: `단일 문자 아이디는 영문/숫자만 허용됩니다: '${trimmed}'`,
    };
  }
  if (domainPart.toLowerCase() === "kp" || domainPart.toLowerCase().endsWith(".kp")) {
    return {
      valid: false,
      reason: "BLOCKED_KP_DOMAIN",
      message: "북한도메인(.kp) 이메일 주소는 주소록에 등록할 수 없습니다.",
    };
  }
  return { valid: true, email: `${localPart}@${domainPart.toLowerCase()}` };
}

function editDistance(a, b) {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  const m = s.length;
  const n = t.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

export function computeFolderCandidates(queryName, folders) {
  const q = String(queryName || "").trim().toLowerCase();
  if (!q) return [];
  const scored = [];
  for (const f of folders) {
    const nameLower = f.name.toLowerCase();
    const pathLower = f.path.toLowerCase();
    const dist = Math.min(editDistance(q, nameLower), editDistance(q, pathLower));
    const substr =
      nameLower.includes(q) ||
      q.includes(nameLower) ||
      pathLower.includes(q);
    const maxLen = Math.max(q.length, nameLower.length, 1);
    if (substr || dist <= Math.max(2, Math.ceil(maxLen * 0.45))) {
      scored.push({
        folder: f,
        score: (substr ? 0 : 10) + dist,
      });
    }
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, 5).map((x) => x.folder);
}

function formatKstTimestamp(millis) {
  const n = Number(millis);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Normalize seconds vs milliseconds (MoveWindow divides by 1000 in some views; mailbox.json uses ms)
  const ms = n < 1e11 ? n * 1000 : n;
  try {
    const d = new Date(ms);
    const kst = new Date(d.getTime() + 9 * 3600 * 1000);
    return kst.toISOString().replace("T", " ").slice(0, 19) + " KST";
  } catch {
    return null;
  }
}

class RpaEscalationError extends Error {
  constructor(errorCode, message, extra = {}) {
    super(message);
    this.name = "RpaEscalationError";
    this.errorCode = errorCode;
    this.extra = extra;
  }
}

async function kmmboxPostForm(page, endpoint, paramsObj) {
  const entries = buildFormUrlEncodedEntries(paramsObj);
  const rawRes = await page.evaluate(
    async ({ url, pairEntries }) => {
      const usp = new URLSearchParams();
      for (const [k, v] of pairEntries) {
        usp.append(k, v);
      }
      try {
        const res = await fetch(url, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
          },
          body: usp.toString(),
        });
        const contentType = res.headers.get("content-type") || "";
        const text = await res.text();
        const finalUrl = res.url || "";
        if (
          finalUrl.includes("/login") ||
          finalUrl.includes("mail.korea.kr") ||
          finalUrl.includes("installSecurity")
        ) {
          return {
            ok: false,
            expired: true,
            httpStatus: res.status,
            contentType,
            finalUrl,
          };
        }
        const trimmed = text.trim();
        try {
          const parsed = JSON.parse(trimmed);
          return {
            ok: res.ok,
            expired: false,
            httpStatus: res.status,
            contentType,
            data: parsed,
          };
        } catch {
          const looksHtml =
            contentType.includes("html") ||
            /^<!doctype\s+html/i.test(trimmed) ||
            /^<html/i.test(trimmed) ||
            /자동\s*로그아웃|재로그인/.test(trimmed);
          return {
            ok: false,
            expired: looksHtml || res.status === 401 || res.status === 403,
            httpStatus: res.status,
            contentType,
            rawPreview: trimmed.slice(0, 160),
          };
        }
      } catch (err) {
        return {
          ok: false,
          expired: false,
          httpStatus: null,
          networkError: String(err?.message || err),
        };
      }
    },
    { url: endpoint, pairEntries: entries }
  );

  if (rawRes.expired) {
    throw new RpaEscalationError(
      "SESSION_EXPIRED",
      "코리아메일 세션이 만료되었습니다. 재인증(ID/OTP 또는 모바일 공무원증 QR)을 진행해 주세요.",
      { details: { endpoint, httpStatus: rawRes.httpStatus } }
    );
  }
  if (!rawRes.ok) {
    throw new RpaEscalationError(
      "KMMBOX_HTTP_ERROR",
      `kmmbox 요청 실패 (${endpoint}): HTTP ${rawRes.httpStatus ?? "ERR"}`,
      {
        details: {
          endpoint,
          httpStatus: rawRes.httpStatus,
          networkError: rawRes.networkError || null,
          rawPreview: rawRes.rawPreview || null,
        },
      }
    );
  }
  return rawRes.data;
}

async function syncExtJsMailUi(page, { reloadTree = false, reloadList = true } = {}) {
  try {
    await page.evaluate(
      ({ doTree, doList }) => {
        if (doTree && window.FolderTreePanel?.root?.reload) {
          try {
            window.FolderTreePanel.root.reload();
            window.Handler?.folderTreeExtendReload?.();
          } catch {}
        }
        if (doList) {
          if (typeof window.MailListPanel?.doRefresh === "function") {
            try {
              window.MailListPanel.doRefresh();
            } catch {}
          } else if (typeof window.Handler?.mailListGroupStore?.reload === "function") {
            try {
              window.Handler.mailListGroupStore.reload();
            } catch {}
          }
        }
      },
      { doTree: reloadTree, doList: reloadList }
    );
  } catch {
    // Non-fatal UI sync best-effort
  }
}

async function syncExtJsMailListView(page, targetFolder, requestParams, listResult) {
  try {
    await page.evaluate(
      async ({ folder, params, mails, totalCount, unseenCount }) => {
        if (typeof window.__rpaSyncMailList === "function") {
          window.__rpaSyncMailList({ folder, params, mails, totalCount, unseenCount });
          return;
        }
        const store = window.Handler?.mailListGroupStore;
        const panel = window.MailListPanel;
        if (!store && !panel) return;

        if (typeof panel?.show === "function") {
          try {
            panel.show();
          } catch {}
        }

        const safeAttrs = {
          id: folder.folderUid,
          actionType: folder.actionType ?? 0,
          folderType: folder.folderType ?? 0,
          text: folder.name,
          msgNum: unseenCount ?? 0,
          totalMsgNum: totalCount ?? 0,
        };

        const waitStoreLoad = () =>
          new Promise((resolve) => {
            if (!store || typeof store.on !== "function" || typeof store.un !== "function") {
              resolve();
              return;
            }
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              try {
                store.un("load", done);
                store.un("exception", done);
              } catch {}
              resolve();
            };
            try {
              store.on("load", done);
              store.on("exception", done);
            } catch {
              resolve();
              return;
            }
            setTimeout(done, 1200);
          });

        const base = {
          method: params.method,
          allFolder: params.allFolder,
          folderUid: params.folderUid,
          folderType: params.folderType,
          filterField: params.filterField,
          filterKey: params.filterKey,
          searchField: params.searchField,
          searchWord: params.searchWord,
          periodStart: params.periodStart,
          periodLimit: params.periodLimit,
          searchContent: params.searchContent,
          searchAdrTo: params.searchAdrTo,
          searchAdrFrom: params.searchAdrFrom,
          searchAttachName: params.searchAttachName,
          searchSubjectWord: params.searchSubjectWord,
        };

        if (typeof panel?.initList === "function" && params.start === 0) {
          const loadWait = waitStoreLoad();
          try {
            panel.initList(
              folder.folderUid,
              folder.actionType ?? null,
              folder.folderType ?? 0,
              folder.name || "메일함",
              base,
              safeAttrs
            );
            await loadWait;
            return;
          } catch {}
        }

        if (store && typeof store.load === "function") {
          const loadWait = waitStoreLoad();
          store.baseParams = base;
          store.sortInfo = { field: params.sort || "timeMillis", direction: params.dir || "DESC" };
          try {
            store.proxy?.getConnection?.()?.abort?.();
          } catch {}
          store.load({ params: { start: params.start, limit: params.limit } });
          await loadWait;
        }
      },
      {
        folder: targetFolder,
        params: requestParams,
        mails: listResult.mails,
        totalCount: listResult.totalCount,
        unseenCount: listResult.unseenCount,
      }
    );
  } catch {
    // Non-fatal UI sync best-effort
  }
}

async function syncExtJsCardUi(page, { reloadGroups = false, reloadCards = true } = {}) {
  try {
    await page.evaluate(
      ({ doGroups, doCards }) => {
        if (doGroups && window.GroupListPanel?.root?.reload) {
          try {
            window.GroupListPanel.root.reload();
          } catch {}
        }
        if (doCards && window.CardListPanel?.store?.reload) {
          try {
            window.CardListPanel.store.reload();
          } catch {}
        }
      },
      { doGroups: reloadGroups, doCards: reloadCards }
    );
  } catch {
    // Non-fatal UI sync best-effort
  }
}

async function fetchAllFolders(page) {
  const systemFolders = [];
  const customFolders = [];
  const byUid = new Map();
  const visitedTreeNodes = new Set();

  const normalizeNode = (raw, parentUid, parentPath, forceCustom = false) => {
    const folderUid = Number.parseInt(String(raw.id ?? raw.folderUid), 10);
    if (!Number.isInteger(folderUid)) return null;
    const name = sanitizeMetadataString(raw.text ?? raw.nameFolder ?? raw.name ?? "");
    const actionType = Number.parseInt(
      String(raw.actionType ?? (forceCustom ? 20 : 0)),
      10
    );
    const folderType = Number.parseInt(String(raw.folderType ?? 0), 10);
    const isCustom = forceCustom || actionType === 20;
    const fullPath = parentPath ? `${parentPath}/${name}` : name;
    return {
      folderUid,
      name,
      path: fullPath,
      parentUid,
      actionType,
      folderType,
      leaf: raw.leaf !== false,
      unreadCount: Number.parseInt(String(raw.msgNum ?? 0), 10) || 0,
      totalCount:
        Number.parseInt(String(raw.totalMsgNum ?? raw.msgNum ?? 0), 10) || 0,
      isCustom,
    };
  };

  const ingestInlineCustomChildren = async (children, parentUid, parentPath, depth) => {
    if (!Array.isArray(children) || depth > 10) return;
    for (const ch of children) {
      const chEntry = normalizeNode(ch, parentUid, parentPath, true);
      if (!chEntry || chEntry.folderUid <= 0) continue;
      if (!byUid.has(chEntry.folderUid)) {
        byUid.set(chEntry.folderUid, chEntry);
        customFolders.push(chEntry);
      }
      if (Array.isArray(ch.children) && ch.children.length > 0) {
        visitedTreeNodes.add(chEntry.folderUid);
        await ingestInlineCustomChildren(
          ch.children,
          chEntry.folderUid,
          chEntry.path,
          depth + 1
        );
      } else if (!chEntry.leaf) {
        await walkCustomChildren(chEntry.folderUid, chEntry.path, depth + 1);
      }
    }
  };

  const walkCustomChildren = async (nodeId, parentPath, depth) => {
    if (depth > 10 || visitedTreeNodes.has(nodeId)) return;
    visitedTreeNodes.add(nodeId);
    const list = await kmmboxPostForm(page, "/folder/treelist/mailbox.json", {
      node: nodeId,
    });
    if (!Array.isArray(list)) return;

    for (const raw of list) {
      const entry = normalizeNode(
        raw,
        nodeId === -5 ? 0 : nodeId,
        parentPath,
        true
      );
      if (!entry || entry.folderUid <= 0) continue;
      if (!byUid.has(entry.folderUid)) {
        byUid.set(entry.folderUid, entry);
        customFolders.push(entry);
      }
      if (Array.isArray(raw.children) && raw.children.length > 0) {
        visitedTreeNodes.add(entry.folderUid);
        await ingestInlineCustomChildren(
          raw.children,
          entry.folderUid,
          entry.path,
          depth + 1
        );
      } else if (!entry.leaf) {
        await walkCustomChildren(entry.folderUid, entry.path, depth + 1);
      }
    }
  };

  visitedTreeNodes.add(0);
  const rootNodes = await kmmboxPostForm(page, "/folder/treelist/mailbox.json", {
    node: 0,
  });
  let sawMinusFive = false;
  if (Array.isArray(rootNodes)) {
    for (const raw of rootNodes) {
      const rawId = Number.parseInt(String(raw.id ?? raw.folderUid), 10);
      if (rawId === -5) {
        sawMinusFive = true;
        if (Array.isArray(raw.children) && raw.children.length > 0) {
          visitedTreeNodes.add(-5);
          await ingestInlineCustomChildren(raw.children, 0, "", 1);
        }
        continue;
      }
      // Skip container/tag/search-folder pseudo-nodes (-3 태그, -6 검색메일함, -90/-92 스팸차단 컨테이너)
      if (rawId < 0 || Number(raw.actionType) === 10) {
        continue;
      }
      const entry = normalizeNode(raw, 0, "", Number(raw.actionType) === 20);
      if (!entry) continue;
      if (!byUid.has(entry.folderUid)) {
        byUid.set(entry.folderUid, entry);
        if (entry.isCustom) {
          customFolders.push(entry);
        } else {
          systemFolders.push(entry);
        }
      }
      if (entry.isCustom && !entry.leaf) {
        await walkCustomChildren(entry.folderUid, entry.path, 1);
      }
    }
  }

  // Always query node=-5 (내 메일함) unless already expanded inline above
  if (!visitedTreeNodes.has(-5) || sawMinusFive) {
    if (!visitedTreeNodes.has(-5)) {
      await walkCustomChildren(-5, "", 0);
    }
  }

  return {
    systemFolders,
    customFolders,
    allFolders: [...systemFolders, ...customFolders],
    byUid,
  };
}

function buildMovableAvailableFolders(tree) {
  const movableSystem = tree.systemFolders.filter((f) =>
    [1, 7, 8, 91].includes(f.actionType)
  );
  return [...tree.customFolders, ...movableSystem].map((f) => ({
    folderUid: f.folderUid,
    name: f.name,
    path: f.path,
    actionType: f.actionType,
    isCustom: f.isCustom,
  }));
}

function resolveFolder(tree, { folderUid, folderName, defaultToInbox = true, forMoveTarget = false }) {
  if (folderUid !== undefined && folderUid !== null && String(folderUid).trim() !== "") {
    const uidNum = Number.parseInt(String(folderUid).trim(), 10);
    if (uidNum === -1 && !forMoveTarget) {
      return {
        folderUid: -1,
        name: "전체메일함",
        path: "전체메일함",
        parentUid: 0,
        actionType: 0,
        folderType: 0,
        isCustom: false,
      };
    }
    const hit = tree.byUid.get(uidNum);
    if (hit) return hit;
    const available = buildMovableAvailableFolders(tree);
    throw new RpaEscalationError(
      "FOLDER_NOT_FOUND",
      `대상 메일함 UID(${uidNum})를 찾을 수 없습니다.`,
      {
        candidates: [],
        availableFolders: available,
        details: { requestedFolderUid: uidNum },
      }
    );
  }

  const rawName = String(folderName || "").trim();
  if (!rawName) {
    if (!defaultToInbox) {
      throw new RpaEscalationError(
        "FOLDER_NOT_FOUND",
        "대상 메일함 이름이 지정되지 않았습니다.",
        {
          candidates: [],
          availableFolders: buildMovableAvailableFolders(tree),
        }
      );
    }
    const inbox =
      tree.systemFolders.find((f) => f.actionType === 1) ||
      tree.systemFolders.find((f) => f.name === "받은메일함");
    if (inbox) return inbox;
    return {
      folderUid: 1,
      name: "받은메일함",
      path: "받은메일함",
      parentUid: 0,
      actionType: 1,
      folderType: 0,
      isCustom: false,
    };
  }

  const lower = rawName.toLowerCase();
  if (!forMoveTarget && (lower === "all" || rawName === "전체메일함" || rawName === "전체")) {
    return {
      folderUid: -1,
      name: "전체메일함",
      path: "전체메일함",
      parentUid: 0,
      actionType: 0,
      folderType: 0,
      isCustom: false,
    };
  }

  // 1. Exact path or name match among custom folders first (e.g., 'a', 'b', 'c', '업무/보고')
  const exactCustomPath = tree.customFolders.filter((f) => f.path === rawName);
  if (exactCustomPath.length === 1) return exactCustomPath[0];

  const exactCustomName = tree.customFolders.filter((f) => f.name === rawName);
  if (exactCustomName.length === 1) return exactCustomName[0];
  if (exactCustomName.length > 1) {
    throw new RpaEscalationError(
      "AMBIGUOUS_FOLDER_MATCH",
      `동일한 이름의 사용자 메일함 '${rawName}'이(가) 여러 상위 폴더에 존재합니다. 전체 경로(path) 또는 folderUid를 지정해 주세요.`,
      {
        candidates: exactCustomName,
        availableFolders: buildMovableAvailableFolders(tree),
      }
    );
  }

  // 2. Case-insensitive custom folder match (preserving AMBIGUOUS_FOLDER_MATCH on sibling collisions)
  const ciCustomPath = tree.customFolders.filter((f) => f.path.toLowerCase() === lower);
  if (ciCustomPath.length === 1) return ciCustomPath[0];

  const ciCustomName = tree.customFolders.filter((f) => f.name.toLowerCase() === lower);
  if (ciCustomName.length === 1) return ciCustomName[0];
  if (ciCustomName.length > 1) {
    throw new RpaEscalationError(
      "AMBIGUOUS_FOLDER_MATCH",
      `동일한 이름(대소문자 무시)의 사용자 메일함 '${rawName}'이(가) 여러 상위 폴더에 존재합니다. 전체 경로(path) 또는 folderUid를 지정해 주세요.`,
      {
        candidates: ciCustomName,
        availableFolders: buildMovableAvailableFolders(tree),
      }
    );
  }

  // 3. System folder alias or exact name match
  const sysAction = SYSTEM_FOLDER_ALIASES.get(lower) ?? SYSTEM_FOLDER_ALIASES.get(rawName);
  if (sysAction !== undefined) {
    const sysHit = tree.systemFolders.find((f) => f.actionType === sysAction);
    if (sysHit) return sysHit;
    if (sysAction === 5) {
      // Preserve drafts actionType=5 metadata even if system tree omitted it
      return {
        folderUid: 5,
        name: "임시보관함",
        path: "임시보관함",
        parentUid: 0,
        actionType: 5,
        folderType: 5,
        isCustom: false,
      };
    }
  }
  const sysByName = tree.systemFolders.find(
    (f) => f.name.toLowerCase() === lower
  );
  if (sysByName) return sysByName;

  // Not found -> Structured FOLDER_NOT_FOUND with candidates & availableFolders (never auto-create!)
  const pool = forMoveTarget
    ? [...tree.customFolders, ...tree.systemFolders.filter((f) => [1, 7, 8, 91].includes(f.actionType))]
    : tree.allFolders;
  const candidates = computeFolderCandidates(rawName, pool);
  const slashIdx = rawName.lastIndexOf("/");
  const createHint =
    slashIdx > 0 && slashIdx < rawName.length - 1
      ? `하위 메일함 생성이 필요하면 사용자 확인 후 create_folder(parentFolder='${rawName.slice(0, slashIdx)}', folderName='${rawName.slice(slashIdx + 1)}') 호출`
      : `신규 메일함 생성이 필요하면 사용자 확인 후 create_folder(folderName='${rawName}') 호출`;
  throw new RpaEscalationError(
    "FOLDER_NOT_FOUND",
    `메일함 '${rawName}'을(를) 찾을 수 없습니다.`,
    {
      candidates,
      availableFolders: buildMovableAvailableFolders(tree),
      details: {
        requestedFolder: rawName,
        suggestedActions: [
          "유사 메일함 후보(candidates) 또는 기존 메일함(availableFolders) 중 이동할 대상인지 사용자에게 확인",
          createHint,
        ],
      },
    }
  );
}

async function queryMailboxList(
  page,
  targetFolder,
  {
    unreadOnly = false,
    keyword = "",
    searchField = "subject",
    periodDays = null,
    start = 0,
    limit = 20,
  } = {}
) {
  const cleanKeyword = String(keyword || "").replace(/%/g, "").trim();
  const validFields = new Set(["subject", "content", "adrFrom", "adrTo", "attachName"]);
  let fieldsArr = [];
  if (cleanKeyword) {
    const rawFields = Array.isArray(searchField) ? searchField : [searchField || "subject"];
    fieldsArr = rawFields
      .map((f) => String(f || "").trim())
      .filter((f) => validFields.has(f));
    if (fieldsArr.length === 0) {
      fieldsArr = ["subject"];
    }
  }

  let effectiveDays =
    periodDays !== null && periodDays !== undefined ? Number(periodDays) : 0;
  if (cleanKeyword && fieldsArr.includes("content") && (!effectiveDays || effectiveDays <= 0)) {
    // kmmbox mainframe.js enforces a 90-day window for body ('content') searches by default
    effectiveDays = 90;
  }

  let periodStart = 0;
  let periodLimit = 0;
  if (effectiveDays > 0) {
    const now = new Date();
    const ed = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    const sd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    sd.setDate(sd.getDate() - effectiveDays);
    periodStart = sd.getTime();
    periodLimit = ed.getTime();
  }

  const fuid = targetFolder.folderUid;
  const params = {
    method: "mailbox",
    allFolder: fuid > 0 ? false : fuid === -2 ? false : true,
    folderUid: fuid,
    folderType: targetFolder.folderType ?? 0,
    filterField: unreadOnly ? "isSeen" : "",
    filterKey: unreadOnly ? 0 : "",
    searchField: cleanKeyword ? fieldsArr : "",
    searchWord: cleanKeyword,
    periodStart,
    periodLimit,
    searchContent: "",
    searchAdrTo: "",
    searchAdrFrom: "",
    searchAttachName: "",
    searchSubjectWord: "",
    sort: "timeMillis",
    dir: "DESC",
    start: Math.max(0, Number.parseInt(String(start), 10) || 0),
    limit: Math.min(100, Math.max(1, Number.parseInt(String(limit), 10) || 20)),
  };

  const data = await kmmboxPostForm(page, "/mail/list/mailbox.json", params);
  const rawItems = Array.isArray(data?.contents) ? data.contents : [];
  const mails = rawItems.map((item, idx) => ({
    rowIndex: params.start + idx,
    mailUid: Number.parseInt(String(item.mailUid), 10),
    folderUid: Number.parseInt(String(item.folderUid ?? fuid), 10),
    isSeen: Number.parseInt(String(item.isSeen ?? 1), 10),
    isUnread: Number.parseInt(String(item.isSeen ?? 1), 10) === 0,
    hasAttachment: Number.parseInt(String(item.flagAttach ?? 0), 10) === 1,
    isFlagged: Number.parseInt(String(item.isFlagged ?? 0), 10) === 1,
    subject: sanitizeMetadataString(item.subject),
    sender: sanitizeMetadataString(item.adrFrom),
    recipient: sanitizeMetadataString(item.adrTo),
    timeMillis: item.timeMillis ?? null,
    dateFormatted: formatKstTimestamp(item.timeMillis),
    msgSize: Number.parseInt(String(item.msgSize ?? 0), 10) || 0,
  }));

  return {
    totalCount: Number.parseInt(String(data?.totalCount ?? mails.length), 10) || 0,
    unseenCount:
      data?.resultUnseenMailCnt !== undefined
        ? Number.parseInt(String(data.resultUnseenMailCnt), 10) || 0
        : mails.filter((m) => m.isUnread).length,
    start: params.start,
    limit: params.limit,
    mails,
    requestParams: params,
  };
}

function normalizeIntArray(val) {
  if (val === undefined || val === null || val === "") return [];
  const raw = Array.isArray(val) ? val : String(val).split(",");
  const out = [];
  for (const item of raw) {
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    const n = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(n)) {
      throw new RpaEscalationError("INVALID_UID_ARGUMENT", `유효하지 않은 정수 식별자입니다: '${item}'`);
    }
    out.push(n);
  }
  return out;
}

async function resolveTargetMailItems(page, tree, args, { needMetadataPreview = false } = {}) {
  const sourceFolder = resolveFolder(tree, {
    folderUid: args.sourceFolderUid ?? args.folderUid,
    folderName: args.sourceFolder ?? args.folder,
    defaultToInbox: true,
    forMoveTarget: false,
  });

  const explicitMailUids = normalizeIntArray(args.mailUids ?? args.mailUid);
  const explicitFolderUids = normalizeIntArray(args.folderUids);
  const rowIndices = normalizeIntArray(
    args.rowIndices ?? (args.rowIndex !== undefined ? [args.rowIndex] : null)
  );

  if (explicitMailUids.length > 0) {
    const previewMap = new Map();
    if (needMetadataPreview || (explicitFolderUids.length === 0 && sourceFolder.folderUid === -1)) {
      const targetSet = new Set(explicitMailUids);
      let cursor = 0;
      for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
        const listed = await queryMailboxList(page, sourceFolder, {
          unreadOnly: Boolean(args.unreadOnly),
          keyword: args.keyword || args.searchWord || "",
          searchField: args.searchField || "subject",
          periodDays: args.periodDays,
          start: cursor,
          limit: 100,
        });
        for (const m of listed.mails) {
          previewMap.set(m.mailUid, m);
        }
        const foundAll = [...targetSet].every((uid) => previewMap.has(uid));
        cursor += listed.mails.length;
        if (foundAll || listed.mails.length === 0 || cursor >= listed.totalCount) {
          break;
        }
      }
    }

    const items = explicitMailUids.map((muid, idx) => {
      const meta = previewMap.get(muid);
      const fuid =
        explicitFolderUids[idx] ??
        (explicitFolderUids.length === 1 ? explicitFolderUids[0] : null) ??
        meta?.folderUid ??
        sourceFolder.folderUid;
      if (!Number.isInteger(fuid) || fuid <= 0) {
        throw new RpaEscalationError(
          "MISSING_SOURCE_FOLDER_UID",
          `전체메일함에서 mailUid(${muid})의 원본 메일함 UID를 확인할 수 없습니다. folderUids 또는 원본 folder를 명시해 주세요.`,
          { details: { mailUid: muid, sourceFolder: sourceFolder.name } }
        );
      }
      return {
        mailUid: muid,
        folderUid: fuid,
        subject: meta?.subject ?? null,
        sender: meta?.sender ?? null,
        dateFormatted: meta?.dateFormatted ?? null,
      };
    });
    return { sourceFolder, items };
  }

  if (rowIndices.length > 0) {
    const maxRow = Math.max(...rowIndices);
    if (rowIndices.some((r) => r < 0)) {
      throw new RpaEscalationError("NO_MATCHING_MAIL", "유효하지 않은 메일 행 번호(음수)입니다.");
    }

    const byRowIndex = new Map();
    let totalAvailable = 0;
    if (maxRow < 100) {
      const listed = await queryMailboxList(page, sourceFolder, {
        unreadOnly: Boolean(args.unreadOnly),
        keyword: args.keyword || args.searchWord || "",
        searchField: args.searchField || "subject",
        periodDays: args.periodDays,
        start: 0,
        limit: Math.min(100, Math.max(20, maxRow + 1)),
      });
      totalAvailable = listed.totalCount;
      for (const m of listed.mails) {
        byRowIndex.set(m.rowIndex, m);
      }
    } else {
      const pageStarts = [...new Set(rowIndices.map((r) => Math.floor(r / 100) * 100))].sort(
        (a, b) => a - b
      );
      for (const pStart of pageStarts) {
        const listed = await queryMailboxList(page, sourceFolder, {
          unreadOnly: Boolean(args.unreadOnly),
          keyword: args.keyword || args.searchWord || "",
          searchField: args.searchField || "subject",
          periodDays: args.periodDays,
          start: pStart,
          limit: 100,
        });
        totalAvailable = Math.max(totalAvailable, listed.totalCount);
        for (const m of listed.mails) {
          byRowIndex.set(m.rowIndex, m);
        }
      }
    }

    const missingRows = rowIndices.filter((r) => !byRowIndex.has(r));
    if (byRowIndex.size === 0 || missingRows.length > 0) {
      throw new RpaEscalationError(
        "NO_MATCHING_MAIL",
        `요청한 행 번호(${rowIndices.join(", ")})에 해당하는 메일이 없습니다 (전체 건수: ${totalAvailable}).`,
        {
          details: {
            requestedRowIndices: rowIndices,
            missingRowIndices: missingRows,
            availableCount: totalAvailable,
            folder: sourceFolder.name,
          },
        }
      );
    }
    const seenUids = new Set();
    const items = [];
    for (const r of rowIndices) {
      const m = byRowIndex.get(r);
      if (m && !seenUids.has(m.mailUid)) {
        seenUids.add(m.mailUid);
        items.push(m);
      }
    }
    return { sourceFolder, items };
  }

  if (args.matchAllFiltered === true && (args.keyword || args.searchWord || args.unreadOnly)) {
    const maxWanted = Math.min(500, Math.max(1, Number(args.limit) || 50));
    const collected = [];
    let cursor = 0;
    while (collected.length < maxWanted) {
      const pageLimit = Math.min(100, maxWanted - collected.length);
      const listed = await queryMailboxList(page, sourceFolder, {
        unreadOnly: Boolean(args.unreadOnly),
        keyword: args.keyword || args.searchWord || "",
        searchField: args.searchField || "subject",
        periodDays: args.periodDays,
        start: cursor,
        limit: pageLimit,
      });
      if (listed.mails.length === 0) break;
      collected.push(...listed.mails);
      cursor += listed.mails.length;
      if (cursor >= listed.totalCount || listed.mails.length < pageLimit) break;
    }
    if (collected.length === 0) {
      throw new RpaEscalationError(
        "NO_MATCHING_MAIL",
        "조건과 일치하는 메일이 없습니다.",
        { details: { folder: sourceFolder.name } }
      );
    }
    return { sourceFolder, items: collected };
  }

  throw new RpaEscalationError(
    "NO_MATCHING_MAIL",
    "대상 메일이 지정되지 않았거나 일치하는 메일이 없습니다 (mailUids 또는 rowIndices 필요).",
    { details: { folder: sourceFolder.name } }
  );
}

async function fetchAllGroups(page) {
  const systemGroups = [];
  const userGroups = [];
  const byUid = new Map();
  const visited = new Set();

  const ingestInlineGroupChildren = async (children, parentUid, parentPath, depth) => {
    if (!Array.isArray(children) || depth > 8) return;
    for (const ch of children) {
      const chUid = Number.parseInt(String(ch.id ?? ch.grpUid), 10);
      if (!Number.isInteger(chUid)) continue;
      const chName = sanitizeMetadataString(ch.text ?? ch.grpName ?? "");
      const chLeaf = ch.leaf !== false;
      const chPath = parentPath && chUid > 0 ? `${parentPath}/${chName}` : chName;
      const chEntry = {
        grpUid: chUid,
        grpName: chName,
        path: chPath,
        parentGrpUid: parentUid,
        contactCount: Number.parseInt(String(ch.msgNum ?? ch.cnt ?? 0), 10) || 0,
        leaf: chLeaf,
        hasSubgroups: !chLeaf,
      };
      if (!byUid.has(chUid)) {
        byUid.set(chUid, chEntry);
        if (chUid > 0) userGroups.push(chEntry);
        else if (chUid < 0) systemGroups.push(chEntry);
      }
      if (Array.isArray(ch.children) && ch.children.length > 0) {
        visited.add(chUid);
        await ingestInlineGroupChildren(ch.children, chUid, chPath, depth + 1);
      } else if (!chLeaf && chUid > 0) {
        await walkGroupNode(chUid, chUid, chPath, depth + 1);
      }
    }
  };

  const walkGroupNode = async (nodeId, parentGrpUid, parentPath, depth) => {
    if (depth > 8 || visited.has(nodeId)) return;
    visited.add(nodeId);
    const list = await kmmboxPostForm(page, "/card/group/treelist.json", {
      node: nodeId,
    });
    if (!Array.isArray(list)) return;

    for (const raw of list) {
      const grpUid = Number.parseInt(String(raw.id ?? raw.grpUid), 10);
      if (!Number.isInteger(grpUid)) continue;
      const grpName = sanitizeMetadataString(raw.text ?? raw.grpName ?? "");
      const contactCount = Number.parseInt(String(raw.msgNum ?? raw.cnt ?? 0), 10) || 0;
      const leaf = raw.leaf !== false;
      const hasSubgroups = !leaf;
      const fullPath = parentPath && grpUid > 0 ? `${parentPath}/${grpName}` : grpName;

      const entry = {
        grpUid,
        grpName,
        path: fullPath,
        parentGrpUid,
        contactCount,
        leaf,
        hasSubgroups,
      };
      if (!byUid.has(grpUid)) {
        byUid.set(grpUid, entry);
        if (grpUid < 0) {
          systemGroups.push(entry);
        } else if (grpUid > 0) {
          userGroups.push(entry);
        }
      }

      if (Array.isArray(raw.children) && raw.children.length > 0) {
        visited.add(grpUid);
        await ingestInlineGroupChildren(raw.children, grpUid, fullPath, depth + 1);
      } else if (grpUid > 0 && !leaf) {
        await walkGroupNode(grpUid, grpUid, fullPath, depth + 1);
      }
    }
  };

  await walkGroupNode(0, -1, "", 0);
  return { systemGroups, userGroups, byUid };
}

function resolveUserGroup(groupTree, { grpUid, grpName, allowSystem = false }) {
  if (grpUid !== undefined && grpUid !== null && String(grpUid).trim() !== "") {
    const uid = Number.parseInt(String(grpUid).trim(), 10);
    if (uid < 0) {
      if (allowSystem) {
        return (
          groupTree.byUid.get(uid) || {
            grpUid: uid,
            grpName: uid === -1 ? "전체 주소록" : uid === -2 ? "자주쓰는 주소" : "미지정",
            path: "",
            parentGrpUid: -1,
            contactCount: 0,
            leaf: true,
            hasSubgroups: false,
          }
        );
      }
      throw new RpaEscalationError(
        "SYSTEM_GROUP_PROTECTED",
        `기본 시스템 주소록 그룹(grpUid=${uid})은 변경하거나 삭제할 수 없습니다.`,
        { details: { grpUid: uid } }
      );
    }
    const hit = groupTree.byUid.get(uid);
    if (!hit) {
      throw new RpaEscalationError(
        "GROUP_NOT_FOUND",
        `주소록 그룹 UID(${uid})를 찾을 수 없습니다.`,
        {
          details: {
            requestedGrpUid: uid,
            availableGroups: groupTree.userGroups,
          },
        }
      );
    }
    return hit;
  }

  const nameTrimmed = String(grpName || "").trim();
  if (!nameTrimmed) {
    throw new RpaEscalationError(
      "GROUP_NOT_FOUND",
      "대상 주소록 그룹 이름(grpName) 또는 grpUid가 필요합니다.",
      { details: { availableGroups: groupTree.userGroups } }
    );
  }

  const nameLower = nameTrimmed.toLowerCase();

  const byPath = groupTree.userGroups.filter((g) => g.path === nameTrimmed);
  if (byPath.length === 1) return byPath[0];

  const byExactName = groupTree.userGroups.filter((g) => g.grpName === nameTrimmed);
  if (byExactName.length === 1) return byExactName[0];
  if (byExactName.length > 1) {
    throw new RpaEscalationError(
      "AMBIGUOUS_GROUP_MATCH",
      `동일한 이름의 주소록 그룹 '${nameTrimmed}'이(가) 복수 존재합니다. 전체 경로(path) 또는 grpUid를 지정해 주세요.`,
      { candidates: byExactName }
    );
  }

  const ciPathMatches = groupTree.userGroups.filter((g) => g.path.toLowerCase() === nameLower);
  if (ciPathMatches.length === 1) return ciPathMatches[0];

  const ciMatches = groupTree.userGroups.filter((g) => g.grpName.toLowerCase() === nameLower);
  if (ciMatches.length === 1) return ciMatches[0];
  if (ciMatches.length > 1) {
    throw new RpaEscalationError(
      "AMBIGUOUS_GROUP_MATCH",
      `동일한 이름(대소문자 무시)의 주소록 그룹 '${nameTrimmed}'이(가) 복수 존재합니다. 전체 경로(path) 또는 grpUid를 지정해 주세요.`,
      { candidates: ciMatches }
    );
  }

  // Check system groups ('전체 주소록'=-1, '자주쓰는 주소'=-2, '미지정'=-3) after user groups
  const sysAliasUid = SYSTEM_GROUP_ALIASES.get(nameLower) ?? SYSTEM_GROUP_ALIASES.get(nameTrimmed);
  const sysTreeHit = groupTree.systemGroups.find(
    (g) => g.grpName.toLowerCase() === nameLower
  );
  const resolvedSysUid = sysTreeHit?.grpUid ?? sysAliasUid;
  if (resolvedSysUid !== undefined) {
    if (allowSystem) {
      return (
        groupTree.byUid.get(resolvedSysUid) || {
          grpUid: resolvedSysUid,
          grpName:
            resolvedSysUid === -1
              ? "전체 주소록"
              : resolvedSysUid === -2
                ? "자주쓰는 주소"
                : "미지정",
          path: "",
          parentGrpUid: -1,
          contactCount: 0,
          leaf: true,
          hasSubgroups: false,
        }
      );
    }
    throw new RpaEscalationError(
      "SYSTEM_GROUP_PROTECTED",
      `기본 시스템 주소록 그룹('${nameTrimmed}', grpUid=${resolvedSysUid})은 변경하거나 삭제할 수 없습니다.`,
      { details: { grpUid: resolvedSysUid, grpName: nameTrimmed } }
    );
  }

  throw new RpaEscalationError(
    "GROUP_NOT_FOUND",
    `주소록 그룹 '${nameTrimmed}'을(를) 찾을 수 없습니다.`,
    {
      details: {
        requestedGroupName: nameTrimmed,
        availableGroups: groupTree.userGroups,
      },
    }
  );
}

async function queryContactsInGroup(
  page,
  { grpUid = -1, keyword = "", searchField = ["userName", "email"], start = 0, limit = 100 } = {}
) {
  const cleanWord = String(keyword || "").replace(/%/g, "").trim();
  const params = {
    grpUid: Number.parseInt(String(grpUid), 10),
    start: Math.max(0, Number.parseInt(String(start), 10) || 0),
    limit: Math.min(500, Math.max(1, Number.parseInt(String(limit), 10) || 100)),
  };
  if (cleanWord) {
    const valid = new Set(["userName", "email", "tel"]);
    const rawArr = Array.isArray(searchField) ? searchField : [searchField];
    const fields = rawArr.map((f) => String(f || "").trim()).filter((f) => valid.has(f));
    params.searchField = fields.length > 0 ? fields : ["userName", "email"];
    params.searchWord = cleanWord;
  }

  const data = await kmmboxPostForm(page, "/card/cardlist.json", params);
  const rawList = Array.isArray(data?.contents) ? data.contents : [];
  const contacts = rawList.map((c) => ({
    cardUid: Number.parseInt(String(c.cardUid), 10),
    grpUid: Number.parseInt(String(c.grpUid ?? params.grpUid), 10),
    userName: sanitizeMetadataString(c.userName),
    email: sanitizeMetadataString(c.email),
    tel: sanitizeMetadataString(c.tel),
    important: Number.parseInt(String(c.important ?? 0), 10) === 1,
  }));

  return {
    totalCount: Number.parseInt(String(data?.totalCount ?? contacts.length), 10) || 0,
    grpUid: params.grpUid,
    contacts,
  };
}

async function fetchPaginatedContacts(
  page,
  { grpUid = -1, keyword = "", searchField = ["userName", "email"], maxTotal = 2000 } = {}
) {
  const all = [];
  let cursor = 0;
  while (all.length < maxTotal) {
    const pageLimit = Math.min(200, maxTotal - all.length);
    const listed = await queryContactsInGroup(page, {
      grpUid,
      keyword,
      searchField,
      start: cursor,
      limit: pageLimit,
    });
    if (listed.contacts.length === 0) break;
    all.push(...listed.contacts);
    cursor += listed.contacts.length;
    if (cursor >= listed.totalCount || listed.contacts.length < pageLimit) break;
  }
  return all;
}

async function resolveContactsForAction(page, { grpUid = -1, cardUidsRaw, name, email, query }) {
  const explicitCardUids = normalizeIntArray(cardUidsRaw);
  if (explicitCardUids.length > 0) {
    const contacts = await fetchPaginatedContacts(page, { grpUid, maxTotal: 2000 });
    const byId = new Map(contacts.map((c) => [c.cardUid, c]));
    const resolved = explicitCardUids.map(
      (uid) => byId.get(uid) || { cardUid: uid, grpUid, userName: null, email: null, tel: null }
    );
    return resolved;
  }

  const targetName = String(name || "").trim();
  const targetEmail = String(email || "").trim().toLowerCase();
  const targetQuery = String(query || targetName || targetEmail).trim();
  if (!targetQuery) {
    throw new RpaEscalationError(
      "CONTACT_NOT_FOUND",
      "대상 연락처를 특정하기 위한 cardUids, name, email 또는 query 인자가 필요합니다."
    );
  }

  let matches = await fetchPaginatedContacts(page, {
    grpUid,
    keyword: targetQuery,
    searchField: ["userName", "email", "tel"],
    maxTotal: 2000,
  });

  // Narrow by exact match if name/email provided, else use search results
  if (targetEmail) {
    const exactEmail = matches.filter((c) => c.email.toLowerCase() === targetEmail);
    if (exactEmail.length > 0) matches = exactEmail;
  }
  if (targetName) {
    const exactName = matches.filter((c) => c.userName === targetName);
    if (exactName.length > 0) matches = exactName;
  }

  if (matches.length === 0) {
    throw new RpaEscalationError(
      "CONTACT_NOT_FOUND",
      `일치하는 주소록 연락처를 찾을 수 없습니다 ('${targetQuery}').`,
      { details: { query: targetQuery, grpUid } }
    );
  }
  if (matches.length > 1) {
    throw new RpaEscalationError(
      "AMBIGUOUS_CONTACT_MATCH",
      `동명이인 또는 복수의 연락처(${matches.length}건)가 매칭되었습니다. 삭제/해제할 정확한 cardUids를 사용자에게 확인해 주세요.`,
      {
        candidates: matches,
        details: { query: targetQuery, matchCount: matches.length, grpUid },
      }
    );
  }
  return matches;
}

async function dispatchOperation(op, page, args) {
  switch (op) {
    case "list_folders": {
      const tree = await fetchAllFolders(page);
      return {
        systemFolders: tree.systemFolders,
        customFolders: tree.customFolders,
        allFolders: tree.allFolders,
      };
    }

    case "list_mails": {
      const tree = await fetchAllFolders(page);
      const targetFolder = resolveFolder(tree, {
        folderUid: args.folderUid,
        folderName: args.folder,
        defaultToInbox: true,
        forMoveTarget: false,
      });
      const { requestParams, ...publicResult } = await queryMailboxList(page, targetFolder, {
        unreadOnly: Boolean(args.unreadOnly),
        keyword: args.keyword ?? args.searchWord ?? "",
        searchField: args.searchField ?? "subject",
        periodDays: args.periodDays ?? null,
        start: args.start ?? 0,
        limit: args.limit ?? 20,
      });
      // Sync visible ExtJS grid in Warm Tab so subsequent read_mail_cdr.mjs?row=N / reply / forward
      // acts on the exact folder/filter/search just listed!
      await syncExtJsMailListView(page, targetFolder, requestParams, publicResult);
      return {
        folder: targetFolder,
        ...publicResult,
      };
    }

    case "mark_seen":
    case "mark_unseen": {
      const seenVal = op === "mark_seen" ? 1 : 0;
      const tree = await fetchAllFolders(page);

      // Early check if caller explicitly asked to mark_unseen in 임시보관함 (drafts, actionType === 5)
      if (seenVal === 0 && (args.folder || args.sourceFolder || args.folderUid !== undefined)) {
        const preFolder = resolveFolder(tree, {
          folderUid: args.sourceFolderUid ?? args.folderUid,
          folderName: args.sourceFolder ?? args.folder,
          defaultToInbox: true,
          forMoveTarget: false,
        });
        if (preFolder.actionType === 5 || preFolder.name === "임시보관함") {
          throw new RpaEscalationError(
            "INVALID_FOLDER_DRAFTS",
            "임시보관함의 메일은 안읽음(읽지 않음)으로 표시할 수 없습니다.",
            { details: { folderUid: preFolder.folderUid, folderName: preFolder.name } }
          );
        }
      }

      const { sourceFolder, items } = await resolveTargetMailItems(page, tree, args);

      if (seenVal === 0) {
        const draftsFolderIds = new Set(
          tree.systemFolders.filter((f) => f.actionType === 5).map((f) => f.folderUid)
        );
        if (
          sourceFolder.actionType === 5 ||
          items.some((it) => draftsFolderIds.has(it.folderUid))
        ) {
          throw new RpaEscalationError(
            "INVALID_FOLDER_DRAFTS",
            "임시보관함의 메일은 안읽음(읽지 않음)으로 표시할 수 없습니다.",
            { details: { folderUid: sourceFolder.folderUid, folderName: sourceFolder.name } }
          );
        }
      }

      const mailUids = items.map((it) => it.mailUid);
      const folderUids = items.map((it) => it.folderUid);
      const res = await kmmboxPostForm(page, "/mail/manage/seen.json", {
        mailUids,
        folderUids,
        seen: seenVal,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "SEEN_UPDATE_FAILED",
          "메일 읽음/안읽음 상태 변경에 실패했습니다.",
          { details: { response: res } }
        );
      }

      await syncExtJsMailUi(page, { reloadTree: true, reloadList: true });
      return {
        seen: seenVal,
        updatedCount: mailUids.length,
        mailUids,
        folderUids,
        unseenCountAfter: res.resultUnseenMailCnt ?? null,
      };
    }

    case "create_folder": {
      const nameFolder = sanitizeMetadataString(args.folderName ?? args.nameFolder ?? "");
      if (!nameFolder) {
        throw new RpaEscalationError("INVALID_FOLDER_NAME", "생성할 메일함 이름을 입력해 주세요.");
      }
      if (nameFolder.length > MAX_FOLDER_NAME_LENGTH) {
        throw new RpaEscalationError(
          "INVALID_FOLDER_NAME",
          `메일함 이름은 최대 ${MAX_FOLDER_NAME_LENGTH}자까지 입력 가능합니다 (현재 ${nameFolder.length}자).`,
          { details: { folderName: nameFolder, maxLength: MAX_FOLDER_NAME_LENGTH } }
        );
      }
      if (INVALID_FOLDER_NAME_RE.test(nameFolder)) {
        const slashNote = nameFolder.includes("/")
          ? " (하위 메일함 생성 시 folderName에 '/'를 넣지 말고 parentFolder와 folderName을 분리해 지정하세요.)"
          : "";
        throw new RpaEscalationError(
          "INVALID_FOLDER_NAME",
          `메일함 이름에 특수문자는 사용할 수 없습니다: '${nameFolder}'${slashNote}`,
          { details: { folderName: nameFolder } }
        );
      }

      const tree = await fetchAllFolders(page);
      let parentUid = 0;
      if (args.parentUid !== undefined && args.parentUid !== null && String(args.parentUid) !== "") {
        parentUid = Math.max(0, Number.parseInt(String(args.parentUid), 10) || 0);
      } else if (args.parentFolder) {
        const parentNode = resolveFolder(tree, {
          folderName: args.parentFolder,
          defaultToInbox: false,
          forMoveTarget: true,
        });
        if (!parentNode.isCustom) {
          throw new RpaEscalationError(
            "INVALID_PARENT_FOLDER",
            "기본 시스템 메일함 하위에는 사용자 메일함을 생성할 수 없습니다.",
            { details: { parentFolder: parentNode.name } }
          );
        }
        parentUid = parentNode.folderUid;
      }

      const duplicate = tree.customFolders.find(
        (f) => f.parentUid === parentUid && f.name.toLowerCase() === nameFolder.toLowerCase()
      );
      if (duplicate) {
        throw new RpaEscalationError(
          "DUPLICATE_FOLDER_NAME",
          `이미 동일한 이름의 메일함('${duplicate.path}')이 존재합니다.`,
          { details: { existingFolder: duplicate } }
        );
      }

      const res = await kmmboxPostForm(page, "/folder/manage/addfolder.json", {
        parentUid,
        nameFolder,
        folderType: 0,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "CREATE_FOLDER_FAILED",
          res?.folderLimit
            ? `메일함은 최대 ${res.folderLimit}개까지 생성할 수 있습니다.`
            : "메일함 생성에 실패했습니다.",
          { details: { response: res } }
        );
      }

      await syncExtJsMailUi(page, { reloadTree: true, reloadList: false });
      const refreshedTree = await fetchAllFolders(page);
      const created =
        refreshedTree.byUid.get(Number(res.folderUid)) ||
        refreshedTree.customFolders.find(
          (f) => f.parentUid === parentUid && f.name === nameFolder
        ) || {
          folderUid: Number(res.folderUid) || null,
          name: nameFolder,
          parentUid,
          actionType: 20,
          folderType: 0,
          isCustom: true,
        };

      return { createdFolder: created };
    }

    case "move_mails": {
      const tree = await fetchAllFolders(page);
      const targetNode = resolveFolder(tree, {
        folderUid: args.targetFolderUid,
        folderName: args.targetFolder,
        defaultToInbox: false,
        forMoveTarget: true,
      });

      // Enforce movewindow.js:217 forbidden destination rule
      if (
        targetNode.folderUid <= 0 ||
        [4, 5, 6].includes(targetNode.actionType)
      ) {
        throw new RpaEscalationError(
          "INVALID_TARGET_FOLDER",
          "보낸메일함, 임시보관함, 예약메일함, 별표메일함으로는 메일을 이동할 수 없습니다.",
          { details: { targetFolder: targetNode } }
        );
      }

      const { items } = await resolveTargetMailItems(page, tree, args);
      const movableItems = items.filter((it) => it.folderUid !== targetNode.folderUid);
      if (movableItems.length === 0) {
        throw new RpaEscalationError(
          "ALREADY_IN_TARGET_FOLDER",
          `선택한 메일이 이미 '${targetNode.path}' 메일함에 있습니다.`,
          { details: { targetFolder: targetNode } }
        );
      }

      // Exact movewindow.js:244-261 folderType & actionType calculation
      const actionType = targetNode.isCustom ? 20 : targetNode.actionType;
      const folderType =
        actionType === 1 || actionType === 8 || actionType === 20 ? 1 : actionType;
      const mailUids = movableItems.map((it) => it.mailUid);
      const folderUids = movableItems.map((it) => it.folderUid);

      const res = await kmmboxPostForm(page, "/mail/manage/move.json", {
        mailUids,
        folderUids,
        targetFolderUid: targetNode.folderUid,
        folderType,
        actionType,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "MOVE_MAIL_FAILED",
          "메일 이동에 실패했습니다.",
          { details: { response: res, targetFolder: targetNode } }
        );
      }

      await syncExtJsMailUi(page, { reloadTree: true, reloadList: true });
      return {
        movedCount: mailUids.length,
        mailUids,
        sourceFolderUids: folderUids,
        targetFolder: targetNode,
      };
    }

    case "delete_mails": {
      const tree = await fetchAllFolders(page);
      const isApproved = args.approved === true || args.approved === "1" || args.approved === 1;
      const { sourceFolder, items } = await resolveTargetMailItems(page, tree, args, {
        needMetadataPreview: !isApproved,
      });
      const isPermanent =
        Boolean(args.permanent) || sourceFolder.actionType === 7;

      if (!isApproved) {
        throw new RpaEscalationError(
          "APPROVAL_REQUIRED",
          "메일 삭제는 Safety Gate 대상입니다. 아래 대상 메일 목록을 사용자에게 제시하고 명시적 승인을 받은 뒤 approved=true로 실행하세요.",
          {
            details: {
              mode: isPermanent ? "permanent_remove" : "move_to_trash",
              folder: sourceFolder.name,
              targetCount: items.length,
              targets: items,
            },
          }
        );
      }

      const mailUids = items.map((it) => it.mailUid);
      const folderUids = items.map((it) => it.folderUid);

      let res;
      if (isPermanent) {
        res = await kmmboxPostForm(page, "/mail/manage/remove.json", {
          mailUids,
        });
      } else {
        res = await kmmboxPostForm(page, "/mail/manage/trash.json", {
          mailUids,
          folderUids,
        });
      }

      if (!res?.result) {
        throw new RpaEscalationError(
          "DELETE_MAIL_FAILED",
          isPermanent
            ? "메일 영구 삭제에 실패했습니다."
            : "메일 휴지통 이동에 실패했습니다.",
          { details: { response: res } }
        );
      }

      await syncExtJsMailUi(page, { reloadTree: true, reloadList: true });
      return {
        mode: isPermanent ? "permanent_remove" : "move_to_trash",
        deletedCount: mailUids.length,
        mailUids,
        folderUids,
      };
    }

    case "list_contacts": {
      let grpUid = -1;
      let resolvedGroup = null;
      if (args.groupName || args.grpName) {
        const groupTree = await fetchAllGroups(page);
        resolvedGroup = resolveUserGroup(groupTree, {
          grpName: args.groupName ?? args.grpName,
          allowSystem: true,
        });
        grpUid = resolvedGroup.grpUid;
      } else if (args.grpUid !== undefined && args.grpUid !== null && String(args.grpUid) !== "") {
        grpUid = Number.parseInt(String(args.grpUid), 10);
      }

      const result = await queryContactsInGroup(page, {
        grpUid,
        keyword: args.keyword ?? args.searchWord ?? "",
        searchField: args.searchField ?? ["userName", "email"],
        start: args.start ?? 0,
        limit: args.limit ?? 100,
      });
      return {
        group: resolvedGroup,
        ...result,
      };
    }

    case "add_contact": {
      const propFullName = sanitizeMetadataString(
        args.name ?? args.propFullName ?? args.userName ?? ""
      ).replace(/,/g, " ");
      if (!propFullName) {
        throw new RpaEscalationError(
          "INVALID_CONTACT_NAME",
          "주소록에 추가할 이름(name / propFullName)을 입력해 주세요."
        );
      }

      const rawEmail = args.email ?? args.propEmail1 ?? "";
      const emailCheck = validateContactEmail(rawEmail);
      if (!emailCheck.valid) {
        throw new RpaEscalationError("DUPLICATE_OR_INVALID_EMAIL", emailCheck.message, {
          details: { reason: emailCheck.reason, inputEmail: String(rawEmail) },
        });
      }
      const propEmail1 = emailCheck.email;
      const propCell1 = sanitizeMetadataString(
        args.phone ?? args.tel ?? args.propCell1 ?? ""
      );
      const propOrg1 = sanitizeMetadataString(args.org ?? args.propOrg1 ?? "");
      const propOrg2 = sanitizeMetadataString(args.dept ?? args.propOrg2 ?? "");

      let grpUid = -1;
      if (args.groupName || args.grpName) {
        const groupTree = await fetchAllGroups(page);
        const grp = resolveUserGroup(groupTree, {
          grpName: args.groupName ?? args.grpName,
          allowSystem: true,
        });
        grpUid = grp.grpUid;
      } else if (args.grpUid !== undefined && args.grpUid !== null && String(args.grpUid) !== "") {
        grpUid = Number.parseInt(String(args.grpUid), 10);
      }

      if (!args.allowDuplicateEmail) {
        const existing = await queryContactsInGroup(page, {
          grpUid: -1,
          keyword: propEmail1,
          searchField: ["email"],
          start: 0,
          limit: 50,
        });
        const exactDup = existing.contacts.filter(
          (c) => c.email.toLowerCase() === propEmail1.toLowerCase()
        );
        if (exactDup.length > 0) {
          throw new RpaEscalationError(
            "DUPLICATE_OR_INVALID_EMAIL",
            `동일한 이메일 주소('${propEmail1}')가 이미 주소록에 등록되어 있습니다.`,
            {
              candidates: exactDup,
              details: {
                reason: "DUPLICATE_EMAIL",
                email: propEmail1,
                existingCount: exactDup.length,
              },
            }
          );
        }
      }

      const res = await kmmboxPostForm(page, "/card/save.json", {
        cardUid: -1,
        grpUid,
        method: "save",
        propOrg1,
        propOrg2,
        propCell1,
        propEmail1,
        propFullName,
      });

      if (!res?.result) {
        throw new RpaEscalationError(
          "DUPLICATE_OR_INVALID_EMAIL",
          res?.errMsg || "주소록 연락처 등록에 실패했습니다.",
          { details: { response: res, email: propEmail1 } }
        );
      }

      await syncExtJsCardUi(page, { reloadGroups: true, reloadCards: true });
      const savedCard = res.cardsimple
        ? {
            cardUid: Number.parseInt(String(res.cardsimple.cardUid), 10),
            grpUid,
            userName: sanitizeMetadataString(res.cardsimple.userName ?? propFullName),
            email: sanitizeMetadataString(res.cardsimple.email ?? propEmail1),
            tel: sanitizeMetadataString(res.cardsimple.tel ?? propCell1),
          }
        : { cardUid: null, grpUid, userName: propFullName, email: propEmail1, tel: propCell1 };

      return { contact: savedCard };
    }

    case "delete_contacts": {
      let grpUid = -1;
      if (args.groupName || args.grpName) {
        const groupTree = await fetchAllGroups(page);
        grpUid = resolveUserGroup(groupTree, {
          grpName: args.groupName ?? args.grpName,
          allowSystem: true,
        }).grpUid;
      } else if (args.grpUid !== undefined && args.grpUid !== null && String(args.grpUid) !== "") {
        grpUid = Number.parseInt(String(args.grpUid), 10);
      }

      const targets = await resolveContactsForAction(page, {
        grpUid,
        cardUidsRaw: args.cardUids ?? args.cardUid,
        name: args.name ?? args.userName,
        email: args.email,
        query: args.query ?? args.keyword,
      });

      const isApproved = args.approved === true || args.approved === "1" || args.approved === 1;
      if (!isApproved) {
        const hasGroupMemberships = grpUid > 0 || targets.some((t) => Number(t.grpUid) > 0);
        throw new RpaEscalationError(
          "APPROVAL_REQUIRED",
          "주소록 영구 삭제는 Safety Gate 대상입니다. 대상 연락처와 삭제 범위(전체 삭제 vs 그룹에서만 해제 detach_contacts_from_group)를 사용자에게 확인받은 뒤 approved=true로 실행하세요.",
          {
            candidates: targets,
            details: {
              grpUid,
              hasGroupMemberships,
              deletesDuplicateEmailsAcrossGroups: grpUid === -1,
              targetCount: targets.length,
              suggestedActions: hasGroupMemberships
                ? [
                    "전체 주소록에서 영구 삭제하려면 사용자 승인 후 delete_contacts(..., approved=true) 호출",
                    "연락처는 전체 주소록에 보존하고 그룹 소속만 해제하려면 detach_contacts_from_group 호출",
                  ]
                : [
                    "전체 주소록에서 영구 삭제하려면 사용자 승인 후 delete_contacts(..., approved=true) 호출",
                  ],
            },
          }
        );
      }

      const cardUids = targets.map((t) => t.cardUid);
      // CRITICAL verified kmmbox cardlist.js:1585 signature: singular `grpUid`, repeated `cardUids`
      const res = await kmmboxPostForm(page, "/card/manage/removecard.json", {
        cardUids,
        grpUid,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "DELETE_CONTACT_FAILED",
          "주소록 연락처 삭제에 실패했습니다.",
          { details: { response: res, cardUids, grpUid } }
        );
      }

      await syncExtJsCardUi(page, { reloadGroups: true, reloadCards: true });
      return {
        deletedCount: cardUids.length,
        cardUids,
        grpUid,
        deletedContacts: targets,
      };
    }

    case "detach_contacts_from_group": {
      const groupTree = await fetchAllGroups(page);
      const targetGroup = resolveUserGroup(groupTree, {
        grpUid: args.grpUid,
        grpName: args.groupName ?? args.grpName,
        allowSystem: false,
      });

      let cardUids = [];
      if (args.detachAll === true || args.detachAll === "1") {
        // Iteratively detach pages until group is completely empty (handles >500 contacts safely)
        const detachedAllUids = [];
        for (let iter = 0; iter < 50; iter++) {
          const inGroup = await queryContactsInGroup(page, {
            grpUid: targetGroup.grpUid,
            start: 0,
            limit: 200,
          });
          const batchUids = inGroup.contacts.map((c) => c.cardUid);
          if (batchUids.length === 0) break;
          const res = await kmmboxPostForm(page, "/card/manage/removegrouprel.json", {
            grpUid: targetGroup.grpUid,
            cardUids: batchUids,
          });
          if (!res?.result) {
            throw new RpaEscalationError(
              "DETACH_CONTACT_FAILED",
              "그룹에서 연락처 해제(전체 주소록 유지)에 실패했습니다.",
              { details: { response: res, grpUid: targetGroup.grpUid, cardUids: batchUids } }
            );
          }
          detachedAllUids.push(...batchUids);
          if (batchUids.length >= inGroup.totalCount) break;
        }
        if (detachedAllUids.length > 0) {
          await syncExtJsCardUi(page, { reloadGroups: true, reloadCards: true });
        }
        return {
          grpUid: targetGroup.grpUid,
          grpName: targetGroup.grpName,
          detachedCount: detachedAllUids.length,
          cardUids: detachedAllUids,
        };
      } else {
        const targets = await resolveContactsForAction(page, {
          grpUid: targetGroup.grpUid,
          cardUidsRaw: args.cardUids ?? args.cardUid,
          name: args.name ?? args.userName,
          email: args.email,
          query: args.query ?? args.keyword,
        });
        cardUids = targets.map((t) => t.cardUid);
      }

      const res = await kmmboxPostForm(page, "/card/manage/removegrouprel.json", {
        grpUid: targetGroup.grpUid,
        cardUids,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "DETACH_CONTACT_FAILED",
          "그룹에서 연락처 해제(전체 주소록 유지)에 실패했습니다.",
          { details: { response: res, grpUid: targetGroup.grpUid, cardUids } }
        );
      }

      await syncExtJsCardUi(page, { reloadGroups: true, reloadCards: true });
      return {
        grpUid: targetGroup.grpUid,
        grpName: targetGroup.grpName,
        detachedCount: cardUids.length,
        cardUids,
      };
    }

    case "list_groups": {
      const groupTree = await fetchAllGroups(page);
      return {
        systemGroups: groupTree.systemGroups,
        userGroups: groupTree.userGroups,
      };
    }

    case "add_group": {
      const grpName = sanitizeMetadataString(args.grpName ?? args.groupName ?? "");
      if (!grpName) {
        throw new RpaEscalationError(
          "INVALID_GROUP_CHAR",
          "추가할 주소록 그룹 이름(grpName)을 입력해 주세요."
        );
      }
      if (grpName.includes(",")) {
        throw new RpaEscalationError(
          "INVALID_GROUP_CHAR",
          "주소록 그룹명에 쉼표(,)를 사용할 수 없습니다.",
          { details: { grpName } }
        );
      }

      const groupTree = await fetchAllGroups(page);
      // Explicit top-level default (-1) so UI selection state never nests group accidentally
      let parentGrpUid = -1;
      if (args.parentGroupName) {
        parentGrpUid = resolveUserGroup(groupTree, {
          grpName: args.parentGroupName,
          allowSystem: false,
        }).grpUid;
      } else if (
        args.parentGrpUid !== undefined &&
        args.parentGrpUid !== null &&
        String(args.parentGrpUid) !== ""
      ) {
        parentGrpUid = Number.parseInt(String(args.parentGrpUid), 10);
      }

      const dupGroup = groupTree.userGroups.find(
        (g) =>
          g.parentGrpUid === parentGrpUid &&
          g.grpName.toLowerCase() === grpName.toLowerCase()
      );
      if (dupGroup) {
        throw new RpaEscalationError(
          "DUPLICATE_GROUP_NAME",
          `이미 동일한 이름의 주소록 그룹('${dupGroup.path}')이 존재합니다.`,
          { details: { existingGroup: dupGroup } }
        );
      }

      const res = await kmmboxPostForm(page, "/card/manage/addgroup.json", {
        grpName,
        grpUid: parentGrpUid,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "DUPLICATE_GROUP_NAME",
          "주소록 그룹 추가에 실패했습니다 (중복 그룹명 또는 서버 제한).",
          { details: { response: res, grpName, parentGrpUid } }
        );
      }

      await syncExtJsCardUi(page, { reloadGroups: true, reloadCards: false });
      const refreshed = await fetchAllGroups(page);
      const created =
        refreshed.userGroups.find(
          (g) => g.parentGrpUid === parentGrpUid && g.grpName === grpName
        ) || {
          grpUid: res?.grp?.grpUid ?? null,
          grpName,
          parentGrpUid,
          contactCount: 0,
          leaf: true,
          hasSubgroups: false,
        };
      return { group: created };
    }

    case "delete_group": {
      const groupTree = await fetchAllGroups(page);
      const targetGroup = resolveUserGroup(groupTree, {
        grpUid: args.grpUid,
        grpName: args.grpName ?? args.groupName,
        allowSystem: false,
      });

      // Pre-check kmmbox grouplist.js:160-169 hard server constraints BEFORE removegroup.json
      if (targetGroup.contactCount > 0 || targetGroup.hasSubgroups) {
        throw new RpaEscalationError(
          "GROUP_NOT_EMPTY",
          `주소록 그룹 '${targetGroup.grpName}'에 연락처(${targetGroup.contactCount}명) 또는 하위 그룹이 존재하여 바로 삭제할 수 없습니다.`,
          {
            grpUid: targetGroup.grpUid,
            grpName: targetGroup.grpName,
            contactCount: targetGroup.contactCount,
            hasSubgroups: targetGroup.hasSubgroups,
            details: {
              grpUid: targetGroup.grpUid,
              grpName: targetGroup.grpName,
              contactCount: targetGroup.contactCount,
              hasSubgroups: targetGroup.hasSubgroups,
              suggestedActions: [
                `옵션 1 (권장·연락처 보존): detach_contacts_from_group(grpUid=${targetGroup.grpUid}, detachAll=true)로 연락처를 그룹에서만 해제(전체 주소록 유지)한 뒤 delete_group(grpUid=${targetGroup.grpUid}, approved=true) 실행`,
                "옵션 2 (연락처 영구삭제): 사용자 승인 후 그룹 내 연락처를 delete_contacts로 영구 삭제한 뒤 delete_group 실행",
              ],
            },
          }
        );
      }

      const isApproved = args.approved === true || args.approved === "1" || args.approved === 1;
      if (!isApproved) {
        throw new RpaEscalationError(
          "APPROVAL_REQUIRED",
          `주소록 그룹 삭제('${targetGroup.grpName}')는 Safety Gate 대상입니다. 사용자에게 명시적 승인을 받은 뒤 approved=true로 실행하세요.`,
          {
            details: {
              grpUid: targetGroup.grpUid,
              grpName: targetGroup.grpName,
              contactCount: 0,
              hasSubgroups: false,
            },
          }
        );
      }

      const res = await kmmboxPostForm(page, "/card/manage/removegroup.json", {
        grpUid: targetGroup.grpUid,
      });
      if (!res?.result) {
        throw new RpaEscalationError(
          "DELETE_GROUP_FAILED",
          "주소록 그룹 삭제에 실패했습니다.",
          { details: { response: res, grpUid: targetGroup.grpUid } }
        );
      }

      await syncExtJsCardUi(page, { reloadGroups: true, reloadCards: true });
      return {
        deletedGroup: {
          grpUid: targetGroup.grpUid,
          grpName: targetGroup.grpName,
        },
      };
    }

    default:
      throw new RpaEscalationError(
        "UNSUPPORTED_RPA_OP",
        `지원하지 않는 RPA 작업입니다: '${op}'`
      );
  }
}

async function parseRpaCliInputs(overrides = null) {
  const urlParams = new URL(import.meta.url).searchParams;
  const argsFileRaw = (urlParams.get("argsFile") || overrides?.argsFile || "").trim();
  const deleteArgsFile = urlParams.get("deleteArgsFile") === "1" || overrides?.deleteArgsFile === true;

  let fileArgs = {};
  if (argsFileRaw) {
    if (!path.isAbsolute(argsFileRaw)) {
      throw new Error(`ARGS_FILE_ERROR: ?argsFile must be an absolute path (got '${argsFileRaw}').`);
    }
    const rawJson = await fs.readFile(argsFileRaw, "utf8");
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("ARGS_FILE_ERROR: Root JSON in argsFile must be an object.");
    }
    fileArgs = parsed;
    if (deleteArgsFile) {
      try {
        await fs.unlink(argsFileRaw);
      } catch {}
    }
  }

  const queryArgs = {};
  for (const [k, v] of urlParams.entries()) {
    if (
      k === "argsFile" ||
      k === "deleteArgsFile" ||
      k === "lib" ||
      k === "stateFile" ||
      k === "fixtureUrl" ||
      k === "spaceId" ||
      k === "keepOpen" ||
      k === "noExitCode"
    ) {
      continue;
    }
    if (k === "unreadOnly" || k === "approved" || k === "permanent" || k === "detachAll") {
      queryArgs[k] = v === "1" || v === "true";
    } else {
      queryArgs[k] = v;
    }
  }

  const mergedArgs = { ...queryArgs, ...fileArgs, ...(overrides?.args || {}) };
  const op = String(overrides?.op || urlParams.get("op") || fileArgs.op || "").trim();
  if (!op) {
    throw new Error("MISSING_OP_ERROR: Specify ?op=<operation> (or 'op' inside argsFile JSON).");
  }

  const stateFilePath = resolveStateFilePath(
    overrides?.stateFilePath || urlParams.get("stateFile") || fileArgs.stateFile || ""
  );
  const spaceIdRaw = overrides?.spaceIdRaw ?? urlParams.get("spaceId") ?? fileArgs.spaceId ?? null;
  const spaceName =
    String(overrides?.spaceName ?? urlParams.get("spaceName") ?? fileArgs.spaceName ?? "").trim() ||
    DEFAULT_AGENT_SPACE_NAME;
  const fixtureUrl = String(
    overrides?.fixtureUrl ?? urlParams.get("fixtureUrl") ?? fileArgs.fixtureUrl ?? ""
  ).trim();
  const keepOpenRaw = overrides?.keepOpen ?? urlParams.get("keepOpen") ?? fileArgs.keepOpen;
  const keepOpen =
    keepOpenRaw === undefined || keepOpenRaw === null
      ? true
      : keepOpenRaw !== "0" && keepOpenRaw !== false;
  const noExitCode =
    overrides?.noExitCode === true ||
    urlParams.get("noExitCode") === "1" ||
    fileArgs.noExitCode === true;

  return {
    op,
    args: mergedArgs,
    stateFilePath,
    spaceIdRaw,
    spaceName,
    fixtureUrl,
    keepOpen,
    noExitCode,
  };
}

export async function runKmmboxRpa(overrides = null) {
  const cfg = await parseRpaCliInputs(overrides);
  const fgLock = await acquireForegroundLock(cfg.stateFilePath, `kmmbox_rpa:${cfg.op}`);

  let task;
  let page;
  let reusedWarmTab = false;
  try {
    const acquired = await acquireWarmSession({
      requestedSpaceId: cfg.spaceIdRaw,
      stateFilePath: cfg.stateFilePath,
      spaceName: cfg.spaceName || DEFAULT_AGENT_SPACE_NAME,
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

  let shouldKeepWarm = cfg.keepOpen;
  try {
    const activeCheck = await ensureActiveKmmboxPage(page, {
      fixtureUrl: cfg.fixtureUrl,
      extend: false,
    });
    const nowIso = new Date().toISOString();

    if (!activeCheck.isLoggedIn) {
      shouldKeepWarm = false;
      await writeSessionState(
        {
          status: "DISCONNECTED_BY_SERVER",
          spaceId: null,
          pageLabel: null,
          currentUrl: activeCheck.url,
          lastVerifiedAt: nowIso,
          reason: SERVER_DISCONNECTED_REASON,
        },
        cfg.stateFilePath
      );
      const expiredOut = {
        ok: false,
        status: "ERROR",
        op: cfg.op,
        error_code: "SESSION_EXPIRED",
        sessionStatus: "DISCONNECTED_BY_SERVER",
        reason: SERVER_DISCONNECTED_REASON,
        message: "코리아메일 세션이 만료되었습니다. 재인증(ID/OTP 또는 모바일 공무원증 QR)을 진행해 주세요.",
        url: activeCheck.url,
        dialogMsgs: activeCheck.dialogMsgs,
        keptWarmTab: false,
      };
      console.log(JSON.stringify(expiredOut));
      if (!cfg.noExitCode && globalThis.process) {
        globalThis.process.exitCode = 2;
      }
      return expiredOut;
    }

    try {
      const payload = await dispatchOperation(cfg.op, page, cfg.args);
      const doneIso = new Date().toISOString();
      const finalUrl = await page.url();

      await writeSessionState(
        {
          status: "ACTIVE",
          spaceId: shouldKeepWarm ? task.spaceId : null,
          pageLabel: shouldKeepWarm ? page.label || "p1" : null,
          currentUrl: finalUrl,
          lastVerifiedAt: doneIso,
          reason: null,
        },
        cfg.stateFilePath
      );

      const okOut = {
        ok: true,
        status: "OK",
        op: cfg.op,
        ...payload,
        taskSpaceId: task.spaceId,
        reusedWarmTab,
        keptWarmTab: shouldKeepWarm,
        sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
      };
      console.log(JSON.stringify(okOut));
      return okOut;
    } catch (err) {
      if (err instanceof RpaEscalationError) {
        const errIso = new Date().toISOString();
        const curUrl = await page.url();
        if (err.errorCode === "SESSION_EXPIRED") {
          shouldKeepWarm = false;
          await writeSessionState(
            {
              status: "DISCONNECTED_BY_SERVER",
              spaceId: null,
              pageLabel: null,
              currentUrl: curUrl,
              lastVerifiedAt: errIso,
              reason: SERVER_DISCONNECTED_REASON,
            },
            cfg.stateFilePath
          );
        } else {
          await writeSessionState(
            {
              status: "ACTIVE",
              spaceId: shouldKeepWarm ? task.spaceId : null,
              pageLabel: shouldKeepWarm ? page.label || "p1" : null,
              currentUrl: curUrl,
              lastVerifiedAt: errIso,
              reason: null,
            },
            cfg.stateFilePath
          );
        }

        const errOut = {
          ok: false,
          status: "ERROR",
          op: cfg.op,
          error_code: err.errorCode,
          message: err.message,
          ...(err.extra || {}),
          taskSpaceId: task.spaceId,
          reusedWarmTab,
          keptWarmTab: shouldKeepWarm,
          sessionRetentionNotice: shouldKeepWarm ? SESSION_RETENTION_NOTICE : null,
        };
        console.log(JSON.stringify(errOut));
        if (!cfg.noExitCode && globalThis.process) {
          globalThis.process.exitCode = 2;
        }
        return errOut;
      }
      throw err;
    }
  } finally {
    try {
      await finishWarmSpace(task, page, { keepOpen: shouldKeepWarm });
    } finally {
      await releaseForegroundLock(fgLock);
    }
  }
}

export { resetFinishGuardForTests };

if (new URL(import.meta.url).searchParams.get("lib") !== "1") {
  await runKmmboxRpa();
}
