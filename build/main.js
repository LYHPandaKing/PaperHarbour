import { TelegramClient, Api } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { zip } from "fflate";
import { buildSearchText, matchSearch } from "./search.js";
import { pickThumbSize, thumbTargetPx, shouldUseOriginalAsThumb } from "./thumbs.js";
import { topicIdOfMessage, topicTitleOf, categoryPath, catViewValue, parseCatView, fileInCategory, categoryCounts, buildCategoryTree, uploadTargetValue, parseUploadTarget, categoryTreeHtml, bindCategoryTree as bindCatTree, dialogCategoryRecord, sourceRecordFromDialog } from "./categories.js";
import { captionHtml, notePreview, captionEditability, attemptCaptionEdit, normalizeCaptionEntities, remapCaptionEntities, needsCaptionBackfill, telegramMessageLink } from "./notes.js";
import { dedupeNames, selectionSummary, zipMemoryWarning, ZIP_PART_MAX_BYTES, planZipParts, zipPartName, friendlyBulkError } from "./bulk.js";
import { normalizeZipName, defaultZipName, telegramUploadLimit, validatePack, zipExceedsLimit,
  createPackJob, transitionPack, shouldTrashOriginals, packTrashFields, clearPackFields,
  expiredPackFiles, groupTrashPacks, remainingLifeText } from "./pack.js";
import { normalizeVault, upsertAccount, removeAccount, activeAccount, recordKey, metaKey, ACCOUNT_META_KEYS, migrateLegacyRecords, filterAccountRecords, accountDisplayName } from "./accounts.js";
import { clearScopeKey, planClearIndex, isClearedScope, isFileSourceVisible, visibleSourceFiles, residualClearedFileIds } from "./clearindex.js";
import { TOPIC_ICON_COLORS, canCreateTopic, buildCreateTopicParams, extractCreatedTopicId, mergeCreatedTopic, keepTopicKey } from "./topics.js";
import { normalizeNotices, createNotice, addNotice, markNoticeRead, markAllNoticesRead, unreadNoticeCount } from "./notices.js";
import { planMove, transferLocalFields, runMoveQueue, summarizeMove, isSameLocation } from "./move.js";
import { normalizeAutoSyncMinutes, shouldRunAutoSync, nextAutoSyncDelayMs, syncStatusText, planMissingRecords } from "./autosync.js";
import { VERSION } from "./version.js";
import { hasActiveTasks, idleLockDecision, lockTaskStatusText, manualLockHint, shouldRecordLockedResult, unlockAction } from "./lock.js";
import { isStandaloneDisplay, isIosDevice } from "./pwa.js";
import { makeStagingRecord, stagingSummary, stagingAddMany, stagingList,
  stagingDeleteMany, stagingClear, canShareFiles, canShareText, storageStatusText,
  STAGING_DB_NAME } from "./staging.js";
import { LAYOUT_LIMITS, clampLayoutWidth, draggedWidth, loadLayoutWidths, saveLayoutWidths } from "./layout.js";
import { SHORTCUT_ACTIONS, comboFromEvent, assignShortcut, actionForCombo, formatCombo,
  isEditableTarget, shouldHandleShortcut, loadShortcuts, saveShortcuts, defaultShortcuts } from "./shortcuts.js";
import { rectFromPoints, idsInRect, bandSelection, applyRangeSelection, toggledSelection,
  shouldStartBand, createSweep, sweepPaint, fileClickAction, longPressAction, samplePoints, bandAutoScrollDelta,
  bulkBarVisible, shouldExitMultiSelect } from "./selection.js";
import { menuPosition, categoryMenuItems, topicMenuItems, fileMenuItems, resolveFileMenuSelection } from "./contextmenu.js";
import { createDetailDraft, detailSavePlan, parseTagsInput } from "./detail.js";
import { isHeicFile, shouldDecodeHeicThumb, decodeHeicBlob } from "./heic.js";
import { normalizeDeleteReason, deleteReasonLabel, markManualTrash, markDeletedRecord,
  markMissingExternal, clearMissingReason, clearDeleteReason } from "./trashreason.js";
import { shouldPersist, createTransferCode, decryptTransferCode, transferQrSvg,
  tempLockVerifier, verifyTempLock } from "./transfer.js";
import { normalizeLocation, sameLocation, rememberRecentLocation, categoryLocationNodes,
  folderLocationNodes, findLocationNode, locationParentPath, filterLocationNodes,
  pruneRecentLocations } from "./location.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmtSize(n) {
  if (n == null || isNaN(n)) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + " " + u[i];
}
function fmtDate(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
let toastTimer = null;
function toast(msg) {
  if (state.locked) return; // 鎖定畫面不顯示可能含檔名的提示
  const t = $("toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 3400);
}

/* ---------------- 長駐失敗通知 ---------------- */
// 任何操作失敗會記入通知欄（時間、操作、檔案、原因），持久儲存、按帳戶隔離，
// 重新整理／重開仍然顯示，直至使用者手動點「已讀」。成功訊息照舊短暫提示。
function fmtDateTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return fmtDate(ts) + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}
async function saveNotices() {
  try { await idb.setMeta("notices", state.notices); } catch (e) {}
}
function notifyFailure(op, file, reason) {
  state.notices = addNotice(state.notices, createNotice({
    id: uid(), at: Date.now(), op, file: file || "", reason: String(reason || "失敗。"),
  }));
  state.noticeCollapsed = false;
  renderNoticeBar();
  saveNotices();
}
function notifyTaskResult(op, file, reason) {
  // 未鎖定時成功只作短暫提示；鎖定期間完成／取消則入長駐通知欄，
  // 解鎖後才顯示檔名等細節。失敗本身已由 notifyFailure 入欄。
  if (!shouldRecordLockedResult(state.locked)) return;
  state.notices = addNotice(state.notices, createNotice({
    id: uid(), at: Date.now(), op, file: file || "", reason: String(reason || "已完成。"),
  }));
  state.noticeCollapsed = false;
  renderNoticeBar();
  saveNotices();
  refreshLockTaskStatus();
}
function renderNoticeBar() {
  const bar = $("noticeBar");
  const btn = $("noticeBtn");
  const count = unreadNoticeCount(state.notices);
  if (btn) {
    btn.innerHTML = icon("bell") + (count ? '<span class="noticeBadge">' + count + "</span>" : "");
    btn.title = count ? "通知（" + count + " 未讀）" : "通知";
  }
  if (!bar) return;
  if (!count) { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
  bar.classList.remove("hidden");
  const rows = state.noticeCollapsed ? "" : state.notices.map((x) =>
    '<div class="noticeRow"><div class="noticeText">' +
    '<span class="muted">' + esc(fmtDateTime(x.at)) + "</span> " +
    "<b>" + esc(x.op) + "</b>" +
    (x.file ? "「" + esc(x.file) + "」" : "") + "：" + esc(x.reason) +
    (x.count > 1 ? ' <span class="muted">（' + x.count + " 次）</span>" : "") +
    '</div><button data-notice-read="' + esc(x.id) + '">已讀</button></div>').join("");
  bar.innerHTML = '<div class="noticeHead"><span>通知（' + count + ' 未讀）</span><span class="spacer"></span>' +
    '<button data-notice-toggle="1">' + (state.noticeCollapsed ? "展開" : "收起") + "</button>" +
    '<button data-notice-all="1">全部已讀</button></div>' + rows;
  bar.querySelectorAll("[data-notice-read]").forEach((b) => b.onclick = async () => {
    state.notices = markNoticeRead(state.notices, b.dataset.noticeRead);
    renderNoticeBar();
    await saveNotices();
  });
  const all = bar.querySelector("[data-notice-all]");
  if (all) all.onclick = async () => {
    state.notices = markAllNoticesRead();
    renderNoticeBar();
    await saveNotices();
  };
  const tg = bar.querySelector("[data-notice-toggle]");
  if (tg) tg.onclick = () => { state.noticeCollapsed = !state.noticeCollapsed; renderNoticeBar(); };
}

/* ---------------- IndexedDB ---------------- */
const idb = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open("paperharbour", 2);
      r.onupgradeneeded = (e) => {
        const db = r.result;
        if (e.oldVersion < 1) {
          db.createObjectStore("files", { keyPath: "key" });
          db.createObjectStore("folders", { keyPath: "key" });
          db.createObjectStore("meta", { keyPath: "key" });
        } else if (e.oldVersion < 2) {
          // 多帳戶：files/folders 改用帶帳戶的複合 key，舊紀錄原封搬過去
          for (const store of ["files", "folders"]) {
            const getReq = r.transaction.objectStore(store).getAll();
            getReq.onsuccess = () => {
              const rows = getReq.result || [];
              db.deleteObjectStore(store);
              const os = db.createObjectStore(store, { keyPath: "key" });
              for (const row of rows) {
                row.key = recordKey(row.accountId, row.id);
                os.put(row);
              }
            };
          }
        }
      };
      r.onsuccess = () => { idb.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = idb.db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result);
      t.onerror = () => rej(t.error);
    });
  },
  // 臨時模式（或本機儲存尚未開啟）：讀取回預設值、寫入一律不落本機，
  // session、索引、整理資料只留記憶體，關閉頁面即清除。
  getAll(store) {
    if (!shouldPersist(state.tempMode) || !idb.db) return Promise.resolve([]);
    return idb.tx(store, "readonly", (s) => s.getAll());
  },
  stamp(store, val) {
    if (store === "files" || store === "folders") {
      if (!val.accountId) val.accountId = state.accountId;
      val.key = recordKey(val.accountId, val.id);
    }
    return val;
  },
  put(store, val) {
    idb.stamp(store, val);
    if (!shouldPersist(state.tempMode) || !idb.db) return Promise.resolve();
    return idb.tx(store, "readwrite", (s) => s.put(val));
  },
  putMany(store, vals) {
    (vals || []).forEach((v) => idb.stamp(store, v));
    if (!shouldPersist(state.tempMode) || !idb.db) return Promise.resolve();
    return new Promise((res, rej) => {
      const t = idb.db.transaction(store, "readwrite");
      const s = t.objectStore(store);
      vals.forEach((v) => s.put(idb.stamp(store, v)));
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
  del(store, key) {
    if (!shouldPersist(state.tempMode) || !idb.db) return Promise.resolve();
    if ((store === "files" || store === "folders") && state.accountId &&
        !String(key).startsWith(state.accountId + ":")) key = recordKey(state.accountId, key);
    return idb.tx(store, "readwrite", (s) => s.delete(key));
  },
  delMany(store, keys) {
    if (!shouldPersist(state.tempMode) || !idb.db) return Promise.resolve();
    return new Promise((res, rej) => {
      const t = idb.db.transaction(store, "readwrite");
      const os = t.objectStore(store);
      for (let key of keys || []) {
        if ((store === "files" || store === "folders") && state.accountId &&
            !String(key).startsWith(state.accountId + ":")) key = recordKey(state.accountId, key);
        os.delete(key);
      }
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
  async getMetaRaw(key, dflt) {
    if (!shouldPersist(state.tempMode) || !idb.db) return dflt;
    const row = await idb.tx("meta", "readonly", (s) => s.get(key));
    return row ? row.value : dflt;
  },
  setMetaRaw(key, value) { return idb.put("meta", { key, value }); },
  getMeta(key, dflt) { return idb.getMetaRaw(metaKey(key, state.accountId), dflt); },
  setMeta(key, value) { return idb.setMetaRaw(metaKey(key, state.accountId), value); },
};

/* ---------------- 加密儲存（PBKDF2 + AES-GCM） ---------------- */
const b64 = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))),
  dec: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};
async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 210000, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function vaultSave(password, data) {
  if (!shouldPersist(state.tempMode)) return; // 臨時模式絕不儲存登入資料
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(data)));
  localStorage.setItem("ph_vault", JSON.stringify({ v: 1, salt: b64.enc(salt), iv: b64.enc(iv), data: b64.enc(ct) }));
}
async function vaultLoad(password) {
  const raw = localStorage.getItem("ph_vault");
  if (!raw) return null;
  const o = JSON.parse(raw);
  const key = await deriveKey(password, b64.dec(o.salt));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64.dec(o.iv) }, key, b64.dec(o.data));
  return JSON.parse(new TextDecoder().decode(pt));
}
const hasVault = () => !!localStorage.getItem("ph_vault");

/* ---------------- 狀態 ---------------- */
const state = {
  client: null, me: null, creds: null, vaultPassword: null, saveVault: true,
  accountId: null, vault: null,
  files: new Map(), folders: new Map(), sources: [{ id: "me", title: "已儲存訊息", kind: "saved" }],
  entities: new Map(), dialogs: [], topics: {}, expandedCats: new Set(), topicBackfilled: {}, showDisabledCats: false,
  view: "inbox", search: "", sort: "dateDesc", viewMode: "grid",
  filterType: "all",
  selected: new Set(), selectAnchor: null, detailId: null, multiSelect: false, clipboard: null,
  settings: { idleMinutes: 15, theme: "auto", autoSyncMinutes: 30 },
  indexing: false, indexCancel: false, lastSync: {}, indexedSources: {},
  lastAutoSyncAt: 0, lastAutoSyncNew: null, lastSyncAttemptAt: 0, autoSyncTimer: null,
  thumbCache: new Map(), thumbQueue: [], thumbActive: 0,
  uploadQueue: [], uploading: false, uploadTarget: "me",
  packing: null, moving: false, downloading: 0, locked: false, lockedAt: 0, notices: [], noticeCollapsed: false, keepTopics: new Set(), clearedTopics: new Set(), packExpiryChecking: false, lastPackExpiryCheckAt: 0,
  tempMode: false, tempLockVerifier: null,
  staging: [], stagingSelected: new Set(), storageInfo: null, pendingStagingView: false, sharedResult: "", recentLocations: [],
};

/* ---------------- 左右欄闊度（可拖曳調整） ---------------- */
const layoutWidths = loadLayoutWidths(localStorage);
function detailPanelVisible() {
  const panel = $("detailPanel");
  return !!panel && !panel.classList.contains("hidden") && window.innerWidth > 900;
}
function applyLayoutWidths() {
  const vw = window.innerWidth;
  const rightVisible = detailPanelVisible();
  // 儲存的闊度不變；視窗較窄時只收窄實際顯示，保證中間內容有位。
  const left = clampLayoutWidth("left", layoutWidths.left, vw, layoutWidths.right, rightVisible);
  const right = clampLayoutWidth("right", layoutWidths.right, vw, left, true);
  const root = document.documentElement.style;
  root.setProperty("--sidebar-w", left + "px");
  root.setProperty("--detail-w", right + "px");
  const lh = $("leftResizer"), rh = $("rightResizer");
  if (lh) { lh.setAttribute("aria-valuenow", left); lh.setAttribute("aria-valuemin", LAYOUT_LIMITS.left.min); lh.setAttribute("aria-valuemax", LAYOUT_LIMITS.left.max); }
  if (rh) { rh.setAttribute("aria-valuenow", right); rh.setAttribute("aria-valuemin", LAYOUT_LIMITS.right.min); rh.setAttribute("aria-valuemax", LAYOUT_LIMITS.right.max); }
}
function setLayoutWidth(side, width, persist) {
  const other = side === "left" ? layoutWidths.right : layoutWidths.left;
  const otherVisible = side === "left" ? detailPanelVisible() : true;
  layoutWidths[side] = clampLayoutWidth(side, width, window.innerWidth, other, otherVisible);
  applyLayoutWidths();
  if (persist && shouldPersist(state.tempMode)) saveLayoutWidths(localStorage, layoutWidths);
}
function setupLayoutResizers() {
  applyLayoutWidths();
  for (const [side, id] of [["left", "leftResizer"], ["right", "rightResizer"]]) {
    const handle = $(id);
    if (!handle) continue;
    handle.addEventListener("pointerdown", (e) => {
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = layoutWidths[side];
      handle.classList.add("dragging");
      document.body.classList.add("resizing");
      try { handle.setPointerCapture(e.pointerId); } catch (err) {}
      const onMove = (ev) => setLayoutWidth(side, draggedWidth(side, startWidth, ev.clientX - startX), false);
      const onUp = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        handle.classList.remove("dragging");
        document.body.classList.remove("resizing");
        if (shouldPersist(state.tempMode)) saveLayoutWidths(localStorage, layoutWidths);
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    });
    handle.addEventListener("dblclick", (e) => {
      e.preventDefault();
      setLayoutWidth(side, LAYOUT_LIMITS[side].def, true);
    });
    handle.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 40 : 10;
      let delta = 0;
      if (e.key === "ArrowLeft") delta = -step;
      else if (e.key === "ArrowRight") delta = step;
      else if (e.key === "Home") { e.preventDefault(); setLayoutWidth(side, LAYOUT_LIMITS[side].def, true); return; }
      else return;
      e.preventDefault();
      setLayoutWidth(side, draggedWidth(side, layoutWidths[side], delta), true);
    });
  }
}
/* ---------------- 檔案選取：框選／Shift 範圍／觸控掃選 ---------------- */
// 操作方式：
// - 電腦：在檔案區空白處按住拖曳框選（網格／清單）；多選模式下亦可由檔案上開始拖曳。
//   鬆開滑鼠後按住 Shift 再拖拉框選：保留之前選擇，框內切換（已選收回、未選加入），
//   框外不變，可分段累加／收回；Ctrl/⌘+框選只加選；Esc 取消框選還原框選前選擇。
//   Shift+按（無拖拉）仍係範圍選：按第一個檔案後 Shift+按另一個，選取中間全部；
//   Ctrl/⌘+按逐個加入或取消。
// - 電腦：檔案上按滑鼠右鍵開啟動作選單；多選時右擊已選檔案，動作會套用至全部已選檔案，
//   右擊未選檔案會先改為選取該檔案。網格／清單、一般／多選模式一致。
// - 電腦／手機一般模式：第一下點按檔案只開啟詳情（property）頁，不進入選取模式；
//   電腦入選取靠工具列「多選」、框選、Ctrl/⌘+按、Shift+按範圍選或右擊選單「多選」。
// - 手機/PWA：長按任一檔案進入多選並選中該檔，之後手指滑動掃選／取消，
//   另一隻手指同時上下滑動捲動頁面，掃選不會中斷；長按期間移動手指即取消長按並捲動。
// 拖曳期間只更新有變的檔案格與批次列，不重繪成版，千幾個檔案亦流暢。
let suppressClickUntil = 0;
let touchMenuUntil = 0;
function displayedFileIds() {
  return [...$("fileArea").querySelectorAll("[data-id]")].map((el) => el.dataset.id);
}
function fileElMap() {
  const map = new Map();
  $("fileArea").querySelectorAll("[data-id]").forEach((el) => {
    map.set(el.dataset.id, { el, check: el.querySelector("[data-check]") });
  });
  return map;
}
function syncSelectionDom(changedIds, elMap) {
  const map = elMap || fileElMap();
  const ids = changedIds || map.keys();
  for (const id of ids) {
    const rec = map.get(id);
    if (!rec) continue;
    const on = state.selected.has(id);
    rec.el.classList.toggle("selected", on);
    if (rec.check) rec.check.checked = on;
  }
}
function applySelectionSet(next, elMap) {
  const changed = [];
  for (const id of next) if (!state.selected.has(id)) changed.push(id);
  for (const id of state.selected) if (!next.has(id)) changed.push(id);
  state.selected = next;
  if (changed.length) syncSelectionDom(changed, elMap);
  return changed.length > 0;
}
let selectionGestureActive = false; // 框選／掃選進行中：歸零不中途退出多選
let bulkPrevCount = 0;
function enterMultiSelect() {
  if (state.multiSelect) return;
  state.multiSelect = true;
  renderToolbar();
}
function handleFileClick(id, e) {
  const additive = !!(e && (e.ctrlKey || e.metaKey));
  const action = fileClickAction({
    multiSelect: state.multiSelect,
    shiftKey: !!(e && e.shiftKey),
    additive,
    hasAnchor: !!state.selectAnchor,
    sameAnchor: state.selectAnchor === id,
  });
  if (action === "range") {
    state.selected = applyRangeSelection(state.selected, displayedFileIds(), state.selectAnchor, id, additive);
    enterMultiSelect();
    renderFiles();
    return;
  }
  if (action === "toggle") {
    state.selected = toggledSelection(state.selected, id);
    state.selectAnchor = id;
    if (state.selected.size) enterMultiSelect();
    renderFiles();
    return;
  }
  // 一般模式首點：只開右方詳情頁（手機為詳情彈窗），不入選取模式、不出批次列
  state.selectAnchor = id;
  if (state.selected.size) { state.selected.clear(); renderFiles(); }
  openDetail(id);
}
function setupFileSelection() {
  const area = $("fileArea");
  if (!area) return;
  const interactive = (t) => t.closest && t.closest("button,input,select,textarea,a,label");
  const itemOf = (t) => (t.closest ? t.closest("[data-id]") : null);
  const usable = () => !state.locked && state.view !== "staging" &&
    !$("appScreen").classList.contains("hidden");
  // 拖曳／掃選／長按後放開會觸發 click，要吞掉，避免誤開檔案或反選
  area.addEventListener("click", (e) => {
    if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  area.addEventListener("contextmenu", (e) => {
    const item = itemOf(e.target);
    if (!item || !usable()) return;
    e.preventDefault();
    // 手機長按已入多選時，瀏覽器可能再派 contextmenu，避免誤開選單
    if (Date.now() < touchMenuUntil) return;
    const f = state.files.get(item.dataset.id);
    if (f) fileMenu(e, f);
  });

  /* ----- 電腦滑鼠框選 ----- */
  let band = null;
  const contentPoint = (clientX, clientY) => {
    const r = area.getBoundingClientRect();
    return { x: clientX - r.left + area.scrollLeft, y: clientY - r.top + area.scrollTop };
  };
  function bandUpdate() {
    if (!band || !band.active) return;
    const cur = contentPoint(band.lastX, band.lastY);
    const rect = rectFromPoints(band.start.x, band.start.y, cur.x, cur.y);
    const el = band.el;
    el.style.left = rect.left + "px"; el.style.top = rect.top + "px";
    el.style.width = (rect.right - rect.left) + "px";
    el.style.height = (rect.bottom - rect.top) + "px";
    const hits = idsInRect(band.items, rect);
    if (applySelectionSet(bandSelection(band.base, hits, band.toggle ? "toggle" : band.additive), band.elMap)) renderBulkBar();
  }
  function bandLoop() {
    if (!band || !band.active) return;
    const r = area.getBoundingClientRect();
    const delta = bandAutoScrollDelta(band.lastY, r.top, r.bottom);
    if (delta) { area.scrollTop += delta; bandUpdate(); }
    band.raf = requestAnimationFrame(bandLoop);
  }
  function endBand(cancelled) {
    if (!band) return;
    const wasActive = band.active;
    if (band.raf) cancelAnimationFrame(band.raf);
    if (band.el) band.el.remove();
    selectionGestureActive = false;
    document.body.classList.remove("bandSelecting");
    if (wasActive) {
      suppressClickUntil = Date.now() + 350;
      if (cancelled) {
        applySelectionSet(new Set(band.original), band.elMap);
      } else if (state.selected.size) {
        enterMultiSelect();
        const order = displayedFileIds();
        state.selectAnchor = order.find((id) => state.selected.has(id)) || state.selectAnchor;
      }
      renderBulkBar();
    }
    band = null;
  }
  // Esc 取消框選（登記次序在快捷鍵之前，唔會同時清除選取）
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && band && band.active) {
      e.preventDefault(); e.stopPropagation();
      endBand(true);
    }
  }, true);

  /* ----- 手機觸控掃選 ----- */
  let sweep = null;       // {pointerId, state, last:{x,y}, startId, active, timer, elMap}
  let scrollPointer = null; // 第二隻手指：{pointerId, lastY}
  function paintAt(x, y) {
    const t = document.elementFromPoint(x, y);
    const item = t && itemOf(t);
    if (!item || !area.contains(item)) return;
    if (sweepPaint(sweep.state, state.selected, item.dataset.id)) {
      syncSelectionDom([item.dataset.id], sweep.elMap);
      renderBulkBar();
    }
  }
  function activateSweep() {
    sweep.active = true;
    selectionGestureActive = true;
    sweep.elMap = fileElMap();
    try { area.setPointerCapture(sweep.pointerId); } catch (err) {}
    const startEl = sweep.elMap.get(sweep.startId);
    if (startEl && sweepPaint(sweep.state, state.selected, sweep.startId)) {
      syncSelectionDom([sweep.startId], sweep.elMap);
    }
    renderBulkBar();
  }
  function endSweep() {
    if (!sweep) return;
    if (sweep.timer) clearTimeout(sweep.timer);
    if (sweep.active) {
      suppressClickUntil = Date.now() + 350;
      selectionGestureActive = false;
      renderBulkBar();
    }
    sweep = null;
  }

  area.addEventListener("pointerdown", (e) => {
    if (!usable() || interactive(e.target)) return;
    if (e.pointerType === "touch") {
      // 已有掃選手指時，第二隻手指負責捲動頁面
      if (sweep && e.pointerId !== sweep.pointerId) {
        scrollPointer = { pointerId: e.pointerId, lastY: e.clientY };
        try { area.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
        return;
      }
      const item = itemOf(e.target);
      if (!item || sweep) return;
      const id = item.dataset.id;
      sweep = {
        pointerId: e.pointerId, startId: id, active: false, timer: null,
        start: { x: e.clientX, y: e.clientY }, last: { x: e.clientX, y: e.clientY },
        state: createSweep(state.selected.has(id)), elMap: null,
      };
      // 長按任一檔案進入選取模式並選中該檔（已在多選則開始掃選切換）；
      // 之後手指滑動即掃選，另一手指捲動。長按期間移動手指：一般模式即捲動取消長按，
      // 多選模式即開始掃選（見 pointermove）。動作改經詳情頁按鈕與多選批次列。
      sweep.timer = setTimeout(() => {
        if (!sweep || sweep.active || sweep.pointerId !== e.pointerId) return;
        suppressClickUntil = Date.now() + 600;
        touchMenuUntil = Date.now() + 800;
        if (navigator.vibrate) navigator.vibrate(10);
        if (longPressAction({ multiSelect: state.multiSelect }) === "enter-multi") {
          enterMultiSelect();
          state.selected.add(id);
          state.selectAnchor = id;
          sweep.state = createSweep(false); // 已選中，掃過其他檔案一律加入選取
          syncSelectionDom([id]);
        }
        activateSweep();
      }, 500);
      return;
    }
    // 滑鼠／筆框選
    if (band) return;
    const item = itemOf(e.target);
    if (!shouldStartBand({
      pointerType: e.pointerType, button: e.button,
      multiSelect: state.multiSelect, onItem: !!item, interactive: false,
      shiftKey: e.shiftKey,
    })) return;
    if (window.getSelection) window.getSelection().removeAllRanges();
    band = {
      pointerId: e.pointerId, active: false, additive: e.ctrlKey || e.metaKey,
      toggle: !!e.shiftKey,
      startClient: { x: e.clientX, y: e.clientY },
      start: contentPoint(e.clientX, e.clientY),
      lastX: e.clientX, lastY: e.clientY,
      original: new Set(state.selected),
      base: new Set(state.selected),
      items: null, elMap: null, el: null, raf: null,
    };
  });

  area.addEventListener("pointermove", (e) => {
    if (scrollPointer && e.pointerId === scrollPointer.pointerId) {
      e.preventDefault();
      area.scrollTop += scrollPointer.lastY - e.clientY;
      scrollPointer.lastY = e.clientY;
      // 內容在掃選手指下移動，新檔案掃到即選
      if (sweep && sweep.active) paintAt(sweep.last.x, sweep.last.y);
      return;
    }
    if (sweep && e.pointerId === sweep.pointerId) {
      const prev = sweep.last;
      sweep.last = { x: e.clientX, y: e.clientY };
      if (!sweep.active) {
        const dist = Math.hypot(e.clientX - sweep.start.x, e.clientY - sweep.start.y);
        if (state.multiSelect && dist > 8) { if (sweep.timer) clearTimeout(sweep.timer); activateSweep(); }
        else if (!state.multiSelect && dist > 10) endSweep(); // 移動即捲動，取消長按
        else return;
      }
      e.preventDefault();
      for (const p of samplePoints(prev, sweep.last)) paintAt(p.x, p.y);
      return;
    }
    if (!band || e.pointerId !== band.pointerId) return;
    band.lastX = e.clientX; band.lastY = e.clientY;
    if (!band.active) {
      if (e.shiftKey) band.toggle = true; // 未過門檻前補按 Shift 亦算切換框選
      const dist = Math.hypot(e.clientX - band.startClient.x, e.clientY - band.startClient.y);
      if (dist <= 4) return; // 未過門檻，保留正常點按
      band.active = true;
      selectionGestureActive = true;
      if (window.getSelection) window.getSelection().removeAllRanges();
      band.elMap = fileElMap();
      const areaRect = area.getBoundingClientRect();
      band.items = [...band.elMap.entries()].map(([id, rec]) => {
        const r = rec.el.getBoundingClientRect();
        return {
          id,
          left: r.left - areaRect.left + area.scrollLeft,
          top: r.top - areaRect.top + area.scrollTop,
          right: r.right - areaRect.left + area.scrollLeft,
          bottom: r.bottom - areaRect.top + area.scrollTop,
        };
      });
      band.el = document.createElement("div");
      band.el.className = "selectBand";
      area.appendChild(band.el);
      document.body.classList.add("bandSelecting");
      try { area.setPointerCapture(e.pointerId); } catch (err) {}
      bandLoop();
    }
    e.preventDefault();
    bandUpdate();
  });

  const onUp = (e) => {
    if (scrollPointer && e.pointerId === scrollPointer.pointerId) { scrollPointer = null; return; }
    if (sweep && e.pointerId === sweep.pointerId) { endSweep(); return; }
    if (band && e.pointerId === band.pointerId) endBand(false);
  };
  area.addEventListener("pointerup", onUp);
  area.addEventListener("pointercancel", onUp);
}
const displayName = (f) => f.displayName || f.name;
function kindOf(name, mime) {
  mime = mime || "";
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (mime.startsWith("image/") || ["jpg","jpeg","png","gif","webp","bmp","svg","heic","heif","heics","heifs"].includes(ext)) return "image";
  if (mime.startsWith("video/") || ["mp4","mkv","mov","webm","avi","m4v"].includes(ext)) return "video";
  if (mime.startsWith("audio/") || ["mp3","flac","ogg","wav","m4a","aac","opus"].includes(ext)) return "audio";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (["zip","rar","7z","tar","gz","xz"].includes(ext)) return "archive";
  if (mime.startsWith("text/") || ["txt","md","json","csv","log","srt","ass"].includes(ext)) return "text";
  if (["doc","docx","xls","xlsx","ppt","pptx","odt","epub","mobi"].includes(ext)) return "doc";
  return "file";
}
const KIND_LABEL = { image: "圖像", video: "影片", audio: "音訊", pdf: "PDF", archive: "壓縮檔", text: "文字", doc: "文件", file: "檔案" };
function kindIcon(kind, size) {
  const s = size || 40;
  const paths = {
    image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="M3 17l5-4 4 3 4-4 5 5"/>',
    video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5l5 2.5-5 2.5z" fill="currentColor"/>',
    audio: '<path d="M9 18V6l10-2v11"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15" r="2.5"/>',
    pdf: '<path d="M6 2h8l5 5v15H6z"/><path d="M14 2v5h5"/><path d="M9 17c1.5-3 3-3 4.5 0"/>',
    archive: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M10 3v4M14 3v4M10 10h4v4h-4z"/>',
    text: '<path d="M6 2h8l5 5v15H6z"/><path d="M14 2v5h5M9 12h7M9 16h7"/>',
    doc: '<path d="M6 2h8l5 5v15H6z"/><path d="M14 2v5h5M9 13h7M9 17h5"/>',
    file: '<path d="M6 2h8l5 5v15H6z"/><path d="M14 2v5h5"/>',
    folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  };
  return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + (paths[kind] || paths.file) + "</svg>";
}
const ICONS = {
  inbox: '<path d="M3 13l3-8h12l3 8v6a1 1 0 01-1 1H4a1 1 0 01-1-1z"/><path d="M3 13h6l1.5 2h3L15 13h6"/>',
  all: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="8" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/><rect x="13" y="13" width="8" height="8" rx="1.5"/>',
  recent: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  star: '<path d="M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.4l6.1-.8z"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M19.5 4.5l-1.4 1.4M5.9 18.1l-1.4 1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 119.5 4a7 7 0 0010.5 10.5z"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>',
  gear: '<polygon points="9.09,4.98 10.88,4.48 11.20,1.83 12.80,1.83 13.12,4.48 14.91,4.98 16.52,5.89 18.62,4.24 19.76,5.38 18.11,7.48 19.02,9.09 19.52,10.88 22.17,11.20 22.17,12.80 19.52,13.12 19.02,14.91 18.11,16.52 19.76,18.62 18.62,19.76 16.52,18.11 14.91,19.02 13.12,19.52 12.80,22.17 11.20,22.17 10.88,19.52 9.09,19.02 7.48,18.11 5.38,19.76 4.24,18.62 5.89,16.52 4.98,14.91 4.48,13.12 1.83,12.80 1.83,11.20 4.48,10.88 4.98,9.09 5.89,7.48 4.24,5.38 5.38,4.24 7.48,5.89"/><circle cx="12" cy="12" r="3.1"/>',
  upload: '<path d="M12 16V4M6.5 9.5L12 4l5.5 5.5"/><path d="M4 20h16"/>',
  download: '<path d="M12 4v12M6.5 10.5L12 16l5.5-5.5"/><path d="M4 20h16"/>',
  refresh: '<path d="M20 12a8 8 0 11-2.3-5.6M20 3v4h-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chevR: '<path d="M9 5l7 7-7 7"/>',
  chevL: '<path d="M15 5l-7 7 7 7"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/>',
  chevD: '<path d="M5 9l7 7 7-7"/>',
  channel: '<path d="M4 11l16-7-4.5 16-5-6.5z"/><path d="M10.5 13.5L20 4"/>',
  group: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5c.8-3 2.9-4.5 5.5-4.5s4.7 1.5 5.5 4.5"/><circle cx="17" cy="9.5" r="2.6"/><path d="M16.5 15.2c2 .2 3.4 1.6 4 4.3"/>',
  user: '<circle cx="12" cy="8" r="3.6"/><path d="M5 20c.9-3.6 3.6-5.4 7-5.4s6.1 1.8 7 5.4"/>',
  bot: '<rect x="4" y="8" width="16" height="11" rx="2"/><path d="M12 8V4M8 4h8"/><circle cx="9" cy="13" r="1"/><circle cx="15" cy="13" r="1"/><path d="M9 16.5h6"/>',
  topic: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12.5h5"/>',
  bell: '<path d="M18 9a6 6 0 10-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9"/><path d="M10 20a2.2 2.2 0 004 0"/>',
  saved: '<path d="M6 3h12v18l-6-4.5L6 21z"/>',
  staging: '<path d="M3 8l9-5 9 5v8l-9 5-9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
  share: '<circle cx="6" cy="12" r="3"/><circle cx="18" cy="5" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 10.6l6.8-4.2M8.6 13.4l6.8 4.2"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  pencil: '<path d="M16.5 3.5l4 4L8 20l-5 1 1-5z"/><path d="M14.5 5.5l4 4"/>',
  tag: '<path d="M3 3h8l10 10-8 8L3 11z"/><circle cx="8" cy="8" r="1.6"/>',
  checkSquare: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>',
  check: '<path d="M4.5 12.5l5 5L19.5 6.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  restore: '<path d="M4 10a8 8 0 111 6"/><path d="M4 16v-6h6"/>',
  archive: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M10 3v4M14 3v4M10 10h4v4h-4z"/>',
  moveArrows: '<path d="M12 3v18M3 12h18"/><path d="M8.5 6.5L12 3l3.5 3.5M8.5 17.5L12 21l3.5-3.5M6.5 8.5L3 12l3.5 3.5M17.5 8.5L21 12l-3.5 3.5"/>',
  dots: '<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
};
const icon = (name, size) => '<svg width="' + (size || 19) + '" height="' + (size || 19) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + "</svg>";

/* ---------------- 模態 / 對話方塊 ---------------- */
function openModal(html, wide) {
  const root = $("modalRoot");
  root.innerHTML = '<div class="modalBack"><div class="modal' + (wide ? " wide" : "") + '">' + html + "</div></div>";
  const back = root.firstChild;
  back.addEventListener("mousedown", (e) => { if (e.target === back) closeModal(); });
  return back.querySelector(".modal");
}
function closeModal() { $("modalRoot").innerHTML = ""; }
function promptDialog(title, label, initial, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const m = openModal("<h3>" + esc(title) + "</h3>" +
      (opts.desc ? '<p class="muted">' + esc(opts.desc) + "</p>" : "") +
      "<label>" + esc(label) + '</label><input id="pdInput" type="' + (opts.type || "text") + '" value="' + esc(initial || "") + '" autocomplete="off">' +
      '<div class="actions"><button id="pdCancel">取消</button><button class="primary" id="pdOk">' + esc(opts.okText || "確定") + "</button></div>");
    const input = m.querySelector("#pdInput");
    input.focus(); input.select();
    const done = (v) => { closeModal(); resolve(v); };
    m.querySelector("#pdOk").onclick = () => done(input.value.trim());
    m.querySelector("#pdCancel").onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === "Enter") done(input.value.trim()); };
  });
}
function confirmDialog(title, desc, okText, danger) {
  return new Promise((resolve) => {
    const m = openModal("<h3>" + esc(title) + '</h3><p class="muted">' + esc(desc) + "</p>" +
      '<div class="actions"><button id="cdCancel">取消</button><button class="' + (danger ? "danger" : "primary") + '" id="cdOk">' + esc(okText || "確定") + "</button></div>");
    m.querySelector("#cdOk").onclick = () => { closeModal(); resolve(true); };
    m.querySelector("#cdCancel").onclick = () => { closeModal(); resolve(false); };
  });
}
function selectDialog(title, label, options, initial) {
  return new Promise((resolve) => {
    const m = openModal("<h3>" + esc(title) + "</h3><label>" + esc(label) + '</label><select id="sdSel">' +
      options.map((o) => '<option value="' + esc(o.value) + '"' + (o.value === initial ? " selected" : "") + ">" + esc(o.label) + "</option>").join("") +
      '</select><div class="actions"><button id="sdCancel">取消</button><button class="primary" id="sdOk">確定</button></div>');
    m.querySelector("#sdOk").onclick = () => { const v = m.querySelector("#sdSel").value; closeModal(); resolve(v); };
    m.querySelector("#sdCancel").onclick = () => { closeModal(); resolve(null); };
  });
}

/* ---------------- 目標位置選擇（逐層瀏覽／最近使用） ---------------- */
function recentLocationContext() {
  return {
    sources: state.sources,
    topicsBySource: state.topics,
    knownTopicSources: new Set(Object.keys(state.topics || {})),
    clearedTopics: state.clearedTopics,
    folders: [...state.folders.values()],
  };
}
function pruneRecentLocationState(persist) {
  const result = pruneRecentLocations(state.recentLocations, recentLocationContext());
  const changed = result.removed > 0 || result.list.length !== (state.recentLocations || []).length;
  state.recentLocations = result.list;
  if (changed && persist && state.accountId) idb.setMeta("recentLocations", state.recentLocations).catch(() => {});
  return result.display;
}
function rememberLocation(loc) {
  const next = normalizeLocation(loc);
  if (!next) return;
  state.recentLocations = rememberRecentLocation(state.recentLocations, next);
  pruneRecentLocationState(false);
  if (state.accountId) idb.setMeta("recentLocations", state.recentLocations).catch(() => {});
}
function locationNodesFor(kind, excludeFolderId) {
  return kind === "folder"
    ? folderLocationNodes([...state.folders.values()], excludeFolderId || null)
    : categoryLocationNodes(state.sources, state.topics, state.clearedTopics);
}
function locationLabel(loc, opts) {
  opts = opts || {};
  const x = normalizeLocation(loc);
  if (!x) return "尚未選擇";
  if (x.kind === "folder" && x.folderId == null) return opts.rootLabel || "智能收件箱（未分類）";
  const node = findLocationNode(locationNodesFor(x.kind, opts.excludeFolderId), x);
  return node ? node.pathLabel : "尚未選擇";
}
function mountLocationPicker(container, opts) {
  opts = opts || {};
  const kind = opts.kind === "folder" ? "folder" : "category";
  const nodes = locationNodesFor(kind, opts.excludeFolderId);
  const rootLocation = kind === "folder" ? { kind: "folder", folderId: null } : null;
  const initial = normalizeLocation(opts.initial);
  const picker = {
    kind, nodes, rootLocation,
    rootLabel: opts.rootLabel || (kind === "folder" ? "智能收件箱（未分類）" : "全部位置"),
    current: initial && (sameLocation(initial, rootLocation) || findLocationNode(nodes, initial))
      ? initial : rootLocation,
    path: [],
    query: "",
    visible: [],
  };
  if (picker.current && !sameLocation(picker.current, rootLocation)) {
    picker.path = locationParentPath(nodes, picker.current);
    const currentNode = findLocationNode(nodes, picker.current);
    if (currentNode && currentNode.children.length) picker.path = [...picker.path, currentNode];
  }
  container.innerHTML =
    '<div class="locPicker">' +
    '<div class="locSearch">' + icon("search", 16) +
    '<input type="search" data-loc-search placeholder="搜尋位置" autocomplete="off"></div>' +
    '<div data-loc-body></div></div>';
  const body = container.querySelector("[data-loc-body]");
  const searchInput = container.querySelector("[data-loc-search]");
  const notify = () => { if (opts.onChange) opts.onChange(picker.current); };
  const rowHtml = (node, idx, sub) => {
    const selected = sameLocation(picker.current, node.location);
    return '<div class="locRow' + (selected ? " selected" : "") + '">' +
      '<button type="button" class="locMain" data-loc-row="' + idx + '">' +
      '<span class="locIcon">' + icon(node.icon || "folder", 18) + "</span>" +
      '<span class="locText"><span class="locName">' + esc(node.label) + "</span>" +
      (sub ? '<span class="locSub">' + esc(sub) + "</span>" : "") + "</span>" +
      (selected ? '<span class="locCheck">' + icon("check", 17) + "</span>" : "") +
      "</button>" +
      (node.children.length
        ? '<button type="button" class="locEnter" data-loc-enter="' + idx + '" title="進入" aria-label="進入">' +
          icon("chevR", 18) + "</button>"
        : "") +
      "</div>";
  };
  const render = () => {
    const query = picker.query.trim();
    let html = "";
    picker.visible = [];
    if (query) {
      const results = filterLocationNodes(nodes, query);
      html += '<div class="locSection">搜尋結果</div>';
      if (!results.length) html += '<p class="locEmpty">沒有符合的位置。</p>';
      html += results.map((node, i) => {
        picker.visible.push({ node, mode: "search" });
        return rowHtml(node, i, node.pathLabel === node.label ? node.detail : node.pathLabel);
      }).join("");
    } else {
      const crumbs = [{ label: picker.rootLabel, depth: -1 },
        ...picker.path.map((node, i) => ({ label: node.label, depth: i }))];
      html += '<div class="locNav">' +
        '<button type="button" class="locBack" data-loc-back' + (picker.path.length ? "" : " disabled") +
        ' title="返回上一層">' + icon("chevL", 17) + " 返回</button>" +
        '<div class="locCrumbs">' + crumbs.map((c, i) =>
          (i ? '<span class="locCrumbSep">/</span>' : "") +
          '<button type="button" data-loc-crumb="' + c.depth + '"' +
          (i === crumbs.length - 1 ? ' class="current"' : "") + ">" + esc(c.label) + "</button>").join("") +
        "</div></div>";
      if (!picker.path.length) {
        const recent = pruneRecentLocationState(true)
          .filter((loc) => loc.kind === kind)
          .map((loc) => findLocationNode(nodes, loc) ||
            (sameLocation(loc, rootLocation)
              ? { location: rootLocation, label: picker.rootLabel, pathLabel: picker.rootLabel,
                  detail: "資料夾", icon: "inbox", children: [] }
              : null))
          .filter(Boolean);
        if (recent.length) {
          html += '<div class="locSection">' + icon("recent", 15) + " 最近使用</div>";
          html += recent.map((node) => {
            const idx = picker.visible.length;
            picker.visible.push({ node, mode: "recent" });
            return rowHtml(node, idx, node.pathLabel === node.label ? node.detail : node.pathLabel);
          }).join("");
          html += '<div class="locSection">全部位置</div>';
        }
        if (kind === "folder") {
          const idx = picker.visible.length;
          const rootNode = { location: rootLocation, label: picker.rootLabel,
            pathLabel: picker.rootLabel, detail: "未分類", icon: "inbox", children: [] };
          picker.visible.push({ node: rootNode, mode: "row" });
          html += rowHtml(rootNode, idx, rootNode.detail);
        }
      }
      const level = picker.path.length ? picker.path[picker.path.length - 1].children : nodes;
      if (!level.length) html += '<p class="locEmpty">此層沒有其他位置。</p>';
      html += level.map((node) => {
        const idx = picker.visible.length;
        picker.visible.push({ node, mode: "row" });
        return rowHtml(node, idx, node.detail);
      }).join("");
    }
    body.innerHTML = html;
    body.querySelectorAll("[data-loc-row]").forEach((btn) => btn.onclick = () => {
      const item = picker.visible[Number(btn.dataset.locRow)];
      if (!item) return;
      choose(item, false);
    });
    body.querySelectorAll("[data-loc-enter]").forEach((btn) => btn.onclick = () => {
      const item = picker.visible[Number(btn.dataset.locEnter)];
      if (item) choose(item, true);
    });
    const back = body.querySelector("[data-loc-back]");
    if (back) back.onclick = () => {
      if (!picker.path.length) return;
      picker.path = picker.path.slice(0, -1);
      picker.current = picker.path.length
        ? picker.path[picker.path.length - 1].location : rootLocation;
      render(); notify();
    };
    body.querySelectorAll("[data-loc-crumb]").forEach((btn) => btn.onclick = () => {
      const depth = Number(btn.dataset.locCrumb);
      picker.path = depth < 0 ? [] : picker.path.slice(0, depth + 1);
      picker.current = depth < 0 ? rootLocation : picker.path[depth].location;
      render(); notify();
    });
  };
  const choose = (item, forceEnter) => {
    const node = item.node;
    picker.current = normalizeLocation(node.location);
    if (item.mode === "recent" || item.mode === "search") {
      picker.path = locationParentPath(nodes, picker.current);
      if (node.children.length) picker.path = [...picker.path, node];
      picker.query = "";
      searchInput.value = "";
      render(); notify();
      if (opts.onImmediate) opts.onImmediate(picker.current);
      return;
    }
    if (node.children.length && (forceEnter || !sameLocation(picker.current, rootLocation))) {
      if (!picker.path.some((x) => sameLocation(x.location, node.location))) {
        picker.path = [...locationParentPath(nodes, node.location), node];
      }
    }
    render(); notify();
  };
  searchInput.oninput = () => { picker.query = searchInput.value; render(); };
  render();
  notify();
  return picker;
}
function openLocationPicker(opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value ? normalizeLocation(value) : null);
    };
    const m = openModal("<h3>" + esc(opts.title || "選擇位置") + "</h3>" +
      (opts.desc ? '<p class="muted">' + esc(opts.desc) + "</p>" : "") +
      '<div id="locPickerMount"></div>' +
      '<div class="locChosen"><span>已選</span><b id="locChosenLabel">尚未選擇</b></div>' +
      '<div class="actions"><button id="locCancel">取消</button>' +
      '<button class="primary" id="locOk">' + esc(opts.confirmText || "選擇此位置") + "</button></div>");
    const okBtn = m.querySelector("#locOk");
    const chosenLabel = m.querySelector("#locChosenLabel");
    const picker = mountLocationPicker(m.querySelector("#locPickerMount"), {
      kind: opts.kind,
      initial: opts.initial,
      excludeFolderId: opts.excludeFolderId,
      rootLabel: opts.rootLabel,
      onImmediate: opts.immediateRecent ? done : null,
      onChange: (loc) => {
        chosenLabel.textContent = locationLabel(loc, opts);
        okBtn.disabled = !loc;
      },
    });
    okBtn.onclick = () => done(picker.current);
    m.querySelector("#locCancel").onclick = () => done(null);
  });
}

/* ---------------- 登入 ---------------- */
function authMsg(msg, isErr) {
  const el = $("authMsg");
  el.textContent = msg || "";
  el.className = isErr ? "err" : "muted";
}
function tempEntryHtml() {
  return '<div class="authDivider"><span>或</span></div>' +
    '<button id="tempLoginBtn" style="width:100%">臨時登入</button>' +
    '<p class="muted" style="text-align:center;margin-top:8px">在原裝置產生登入轉移碼，掃描或貼上即可登入，不在此裝置儲存登入資料與索引。</p>';
}
function bindTempEntry() {
  const b = $("tempLoginBtn");
  if (b) b.onclick = () => { authMsg(""); renderTempAuth(); };
}
// 清除此裝置全部 PaperHarbour 本機資料：登入 vault、版面／快捷鍵設定、
// 檔案索引與整理資料（IndexedDB）、暫存區。Telegram 上的檔案不受影響。
async function clearLocalData() {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith("ph_")) localStorage.removeItem(k);
    }
  } catch (e) {}
  const delDb = (name) => Promise.race([
    new Promise((res) => {
      try {
        const r = indexedDB.deleteDatabase(name);
        r.onsuccess = r.onerror = () => res();
        // 被其他連接阻擋時不無限等待；刪除會在連接關閉後完成，
        // 重新整理後仍是登入表單（vault 已清除）。
        r.onblocked = () => setTimeout(res, 800);
      } catch (e) { res(); }
    }),
    new Promise((res) => setTimeout(res, 3000)),
  ]);
  await Promise.all([delDb("paperharbour"), delDb(STAGING_DB_NAME)]);
}
function renderAuth() {
  const body = $("authBody");
  if (state.tempMode && state.locked) {
    body.innerHTML =
      '<p class="tempBadge" style="text-align:center">臨時模式</p>' +
      '<label>轉移密碼</label><input id="tempUnlockPw" type="password" autocomplete="off" placeholder="輸入登入轉移密碼">' +
      '<button class="primary" id="tempUnlockBtn">解鎖</button>' +
      '<p class="muted" style="text-align:center;margin-top:14px"><a href="#" id="tempEndLink">結束臨時登入</a></p>';
    const go = async () => {
      if (await verifyTempLock($("tempUnlockPw").value, state.tempLockVerifier)) finishUnlock();
      else authMsg("密碼不正確。", true);
    };
    $("tempUnlockBtn").onclick = go;
    $("tempUnlockPw").onkeydown = (e) => { if (e.key === "Enter") go(); };
    $("tempEndLink").onclick = (e) => { e.preventDefault(); endTempLogin(); };
    setTimeout(() => { const el = $("tempUnlockPw"); if (el) el.focus(); }, 50);
    return;
  }
  if (hasVault()) {
    // 臨時登入入口必須與解鎖表單一次過寫入：綁定處理器後再用
    // innerHTML += 追加會令瀏覽器重新解析成個表單，先前綁定的
    // 解鎖與清除處理器會一併消失（按鈕按落無反應）。
    body.innerHTML =
      '<label>解鎖密碼</label><input id="unlockPw" type="password" autocomplete="current-password" placeholder="輸入你所設定的密碼">' +
      '<button class="primary" id="unlockBtn">' + "解鎖" + '</button>' +
      (state.locked ? "" : '<p class="muted" style="text-align:center;margin-top:14px">忘記密碼？<a href="#" id="resetVault">清除本機儲存，重新登入</a></p>') +
      tempEntryHtml();
    const go = async () => {
      const pw = $("unlockPw").value;
      if (!pw) { authMsg("請輸入密碼。", true); return; }
      authMsg("解鎖中…");
      try {
        const data = await vaultLoad(pw);
        const action = unlockAction({ locked: state.locked, hasClient: !!state.client, passwordOk: true });
        state.vaultPassword = pw; state.saveVault = true;
        state.vault = normalizeVault(data);
        if (action === "restore-session") {
          // 鎖定期間連接與任務一直保留：只驗證密碼並還原介面，
          // 不重新連接、不重載索引、不中斷進行中任務。
          const acct = (state.vault.accounts || []).find((a) => a.id === state.accountId) || activeAccount(state.vault);
          if (acct) state.creds = acct.creds;
          finishUnlock();
          return;
        }
        const acct = activeAccount(state.vault);
        await connect(acct ? acct.creds : state.vault.legacyCreds, true);
      } catch (e) { authMsg("密碼不正確，或已儲存資料已損壞。", true); }
    };
    $("unlockBtn").onclick = go;
    $("unlockPw").onkeydown = (e) => { if (e.key === "Enter") go(); };
    if ($("resetVault")) $("resetVault").onclick = async (e) => {
      e.preventDefault();
      const ok = await confirmDialog("清除本機儲存？",
        "將清除此裝置儲存的登入資料（api_id、api_hash 與 session）、檔案索引與整理資料（資料夾、標籤、星標等），之後須重新輸入並以驗證碼登入。Telegram 上的檔案不受影響。此操作不可復原。",
        "清除", true);
      if (!ok) return; // 取消：不清除任何資料，仍可正常解鎖
      authMsg("清除中…");
      await clearLocalData();
      state.vault = null; state.vaultPassword = null; state.creds = null;
      authMsg("");
      renderAuth(); // 已無 vault，即時顯示 api_id／api_hash／電話重新登入表單
    };
    bindTempEntry();
    setTimeout(() => { const el = $("unlockPw"); if (el) el.focus(); }, 50);
  } else {
    body.innerHTML =
      '<label>api_id</label><input id="apiId" inputmode="numeric" placeholder="例如 12345678" autocomplete="off">' +
      '<label>api_hash</label><input id="apiHash" placeholder="32 位字串" autocomplete="off">' +
      '<label>電話號碼（包括國家碼）</label><input id="phone" type="tel" placeholder="+852..." autocomplete="tel">' +
      '<label>設定解鎖密碼（加密儲存登入資料）</label><input id="setPw" type="password" autocomplete="new-password" placeholder="至少 6 個字元">' +
      '<label>再次輸入密碼</label><input id="setPw2" type="password" autocomplete="new-password">' +
      '<div class="checkRow"><input type="checkbox" id="saveVault" checked><span>加密儲存登入資料，下次無須驗證碼</span></div>' +
      '<button class="primary" id="loginBtn">登入 Telegram</button>' + tempEntryHtml();
    bindTempEntry();
    $("loginBtn").onclick = async () => {
      const apiId = parseInt($("apiId").value.trim(), 10);
      const apiHash = $("apiHash").value.trim();
      const phone = $("phone").value.trim();
      const save = $("saveVault").checked;
      const pw = $("setPw").value;
      if (!apiId || !apiHash || !phone) { authMsg("請填寫 api_id、api_hash 與電話號碼。", true); return; }
      if (save) {
        if (pw.length < 6) { authMsg("解鎖密碼至少 6 個字元。", true); return; }
        if (pw !== $("setPw2").value) { authMsg("兩次輸入的密碼不一致。", true); return; }
      }
      state.vaultPassword = save ? pw : null;
      state.saveVault = save;
      state.vault = normalizeVault(null);
      await connect({ apiId, apiHash, phone, session: "" }, false);
    };
  }
}


/* ---------------- 登入轉移 / 臨時模式 ---------------- */
// 臨時模式：session 與索引只留記憶體，不寫 localStorage／IndexedDB；
// 關閉頁面或按「結束」即清除。暫存區在臨時模式停用。
function renderTempBadge() {
  const badge = $("tempBadge"), end = $("tempEndBtn");
  if (badge) badge.classList.toggle("hidden", !state.tempMode);
  if (end) end.classList.toggle("hidden", !state.tempMode);
}
function canScanQr() {
  return "BarcodeDetector" in window && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}
function renderTempAuth() {
  const body = $("authBody");
  body.innerHTML =
    '<p class="tempBadge" style="text-align:center">臨時模式</p>' +
    '<p class="muted">在已登入裝置的設定或帳戶中按「登入轉移」產生轉移碼，再在此掃描或貼上。登入資料與索引只留記憶體，不會儲存於此裝置；關閉頁面即清除。</p>' +
    '<label>轉移碼</label><textarea id="tempCode" rows="4" autocomplete="off" placeholder="貼上轉移碼" style="word-break:break-all"></textarea>' +
    (canScanQr() ? '<button id="tempScanBtn" style="width:100%;margin-top:8px">掃描 QR</button><div id="tempScanBox"></div>' : "") +
    '<label>轉移密碼</label><input id="tempPw" type="password" autocomplete="off" placeholder="產生轉移碼時所設定的密碼">' +
    '<button class="primary" id="tempGoBtn">臨時登入</button>' +
    '<p class="muted" style="text-align:center;margin-top:14px"><a href="#" id="tempBack">返回</a></p>';
  let stopScan = null;
  const stop = () => { if (stopScan) { stopScan(); stopScan = null; } };
  $("tempBack").onclick = (e) => { e.preventDefault(); stop(); authMsg(""); renderAuth(); };
  if (canScanQr()) $("tempScanBtn").onclick = async () => {
    if (stopScan) { stop(); $("tempScanBox").innerHTML = ""; return; }
    try {
      stopScan = await scanQrInto($("tempScanBox"), (text) => {
        $("tempCode").value = text;
        stop(); $("tempScanBox").innerHTML = "";
        authMsg("已掃描轉移碼，請輸入轉移密碼。");
        $("tempPw").focus();
      });
    } catch (e) { authMsg("未能開啟相機，請改為貼上轉移碼。", true); }
  };
  $("tempGoBtn").onclick = async () => {
    const code = $("tempCode").value.trim();
    const pw = $("tempPw").value;
    if (!code) { authMsg("請掃描或貼上轉移碼。", true); return; }
    if (!pw) { authMsg("請輸入轉移密碼。", true); return; }
    authMsg("解密中…");
    try {
      const data = await decryptTransferCode(code, pw);
      stop();
      state.tempMode = true;
      state.tempLockVerifier = await tempLockVerifier(pw);
      state.saveVault = false; state.vaultPassword = null; state.vault = null;
      resetAccountState();
      const ok = await connect({ apiId: data.apiId, apiHash: data.apiHash, phone: "", session: data.session }, false);
      if (!ok) renderTempAuth();
    } catch (e) { authMsg(e && e.message || "未能解密轉移碼。", true); }
  };
  setTimeout(() => { const el = $("tempCode"); if (el) el.focus(); }, 50);
}
async function scanQrInto(box, onText) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  box.innerHTML = '<video id="tempScanVideo" playsinline muted style="width:100%;border-radius:10px;margin-top:8px"></video>' +
    '<p class="muted" style="text-align:center">將相機對準原裝置顯示的 QR。</p>';
  const video = box.querySelector("#tempScanVideo");
  video.srcObject = stream;
  await video.play();
  const detector = new BarcodeDetector({ formats: ["qr_code"] });
  let alive = true;
  const stop = () => { alive = false; stream.getTracks().forEach((t) => t.stop()); };
  (async () => {
    while (alive) {
      try {
        const codes = await detector.detect(video);
        const hit = (codes || []).find((c) => c.rawValue && c.rawValue.startsWith("PH1."));
        if (hit) { onText(hit.rawValue); return; }
      } catch (e) {}
      await new Promise((r) => setTimeout(r, 250));
    }
  })();
  return stop;
}
function openTransferDialog() {
  if (state.tempMode) { toast("臨時模式不能產生轉移碼。"); return; }
  if (!state.client || !state.creds) { toast("請先登入。"); return; }
  const m = openModal("<h3>登入轉移</h3>" +
    '<p class="muted">在臨時使用的電腦開啟 PaperHarbour，按「臨時登入」掃描此 QR 或貼上轉移碼，再輸入轉移密碼即可登入，無須輸入 api_hash 與驗證碼。轉移碼 10 分鐘內有效。</p>' +
    '<p class="err">轉移碼連同轉移密碼等同登入憑證，請勿傳送給其他人，用完即棄。</p>' +
    '<label>設定轉移密碼</label><input id="trPw" type="password" autocomplete="new-password" placeholder="至少 6 個字元">' +
    '<label>再次輸入密碼</label><input id="trPw2" type="password" autocomplete="new-password">' +
    '<p class="muted">請勿使用弱密碼，亦不要與其他重要密碼相同。</p>' +
    '<div id="trResult"></div>' +
    '<div class="actions"><button id="trClose">關閉</button><button class="primary" id="trMake">產生</button></div>');
  m.querySelector("#trClose").onclick = closeModal;
  m.querySelector("#trMake").onclick = async () => {
    const pw = m.querySelector("#trPw").value;
    if (pw.length < 6) { toast("轉移密碼至少 6 個字元。"); return; }
    if (pw !== m.querySelector("#trPw2").value) { toast("兩次輸入的密碼不一致。"); return; }
    try {
      const session = state.client.session.save();
      const { code, exp } = await createTransferCode({
        apiId: state.creds.apiId, apiHash: state.creds.apiHash,
        session, name: accountDisplayName(state.me),
      }, pw);
      const d = new Date(exp);
      const hhmm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      m.querySelector("#trResult").innerHTML =
        '<div class="transferQr">' + transferQrSvg(code) + "</div>" +
        '<p class="muted" style="text-align:center">有效至 ' + hhmm + '（10 分鐘內）</p>' +
        '<label>轉移碼</label><textarea id="trCode" rows="4" readonly style="word-break:break-all">' + esc(code) + "</textarea>" +
        '<div style="display:flex;gap:8px;margin-top:8px"><button id="trCopy">複製轉移碼</button></div>';
      m.querySelector("#trCopy").onclick = async () => {
        try { await navigator.clipboard.writeText(code); toast("已複製轉移碼。"); }
        catch (e) { m.querySelector("#trCode").select(); toast("請手動複製轉移碼。"); }
      };
      m.querySelector("#trMake").textContent = "重新產生";
    } catch (e) { toast(e && e.message || "未能產生轉移碼。"); }
  };
}
async function endTempLogin() {
  const m = openModal("<h3>結束臨時登入？</h3>" +
    '<p class="muted">將斷開連接並清除此裝置記憶體內的登入資料與索引，然後返回登入畫面。Telegram 上的檔案不受影響。</p>' +
    '<div class="checkRow"><input type="checkbox" id="tempRevoke"><span>同時撤銷此 session（原裝置亦會登出，須重新登入）</span></div>' +
    '<div class="actions"><button id="teCancel">取消</button><button class="danger" id="teOk">結束</button></div>');
  m.querySelector("#teCancel").onclick = closeModal;
  m.querySelector("#teOk").onclick = async () => {
    const revoke = m.querySelector("#tempRevoke").checked;
    closeModal();
    stopAutoSync(); state.indexCancel = true;
    try { if (revoke && state.client) await state.client.logOut(); } catch (e) {}
    try { if (state.client) await state.client.disconnect(); } catch (e) {}
    // 臨時模式從未寫入本機儲存，重新載入即清除全部記憶體痕跡。
    location.reload();
  };
}

async function connect(creds, fromVault) {
  authMsg("連接 Telegram 中…");
  try {
    const client = new TelegramClient(new StringSession(creds.session || ""), creds.apiId, creds.apiHash, {
      connectionRetries: 5, useWSS: true,
    });
    state.client = client; state.creds = creds;
    await client.connect();
    let authorized = false;
    try { authorized = await client.isUserAuthorized(); } catch (e) {}
    if (!authorized && state.tempMode) {
      throw new Error("轉移碼的 session 已失效，請在原裝置重新產生轉移碼。");
    }
    if (!authorized) {
      await client.start({
        phoneNumber: async () => creds.phone || (await promptDialog("登入", "電話號碼（包括國家碼）", "+852")) || "",
        phoneCode: async () => {
          authMsg("驗證碼已發送，請查收 Telegram 訊息。");
          return (await promptDialog("輸入驗證碼", "Telegram 傳送的驗證碼", "", { okText: "登入" })) || "";
        },
        password: async () => (await promptDialog("兩步驗證", "輸入你的兩步驗證密碼", "", { type: "password", okText: "登入" })) || "",
        onError: (err) => { authMsg("登入錯誤：" + (err && err.message || err), true); },
      });
    }
    state.me = await client.getMe();
    state.accountId = String(state.me.id);
    creds.session = client.session.save();
    let avatar = "";
    try {
      const photo = await client.downloadProfilePhoto(state.me, { isBig: false });
      if (photo && photo.length && photo.length < 200000) {
        avatar = "data:image/jpeg;base64," + b64.enc(photo);
      }
    } catch (e) {}
    if (!state.tempMode && state.saveVault && state.vaultPassword) {
      state.vault = upsertAccount(state.vault || normalizeVault(null), {
        id: state.accountId, name: accountDisplayName(state.me),
        username: state.me.username || "", avatar, creds,
      });
      await vaultSave(state.vaultPassword, state.vault);
    }
    authMsg("");
    if (!state.tempMode) await ensureLocalStore();
    await enterApp();
    return true;
  } catch (e) {
    try { if (state.client) await state.client.disconnect(); } catch (err) {}
    state.client = null;
    if (state.tempMode && $("appScreen").classList.contains("hidden")) {
      state.tempMode = false; state.tempLockVerifier = null;
    }
    if (!$("appScreen").classList.contains("hidden")) toast("連接失敗。");
    else authMsg("連接失敗：" + (e && e.message || e), true);
    return false;
  }
}
function resetAccountState() {
  state.files = new Map(); state.folders = new Map();
  state.sources = [{ id: "me", title: "已儲存訊息", kind: "saved" }];
  state.entities = new Map(); state.dialogs = []; state.topics = {};
  state.expandedCats = new Set(); state.topicBackfilled = {}; state.showDisabledCats = false;
  state.view = "inbox"; state.search = ""; state.filterType = "all";
  const si = $("searchInput"); if (si) si.value = "";
  state.selected.clear(); state.detailId = null; state.multiSelect = false;
  state.lastSync = {}; state.indexedSources = {}; state.lastAutoSyncAt = 0; state.lastAutoSyncNew = null;
  state.thumbCache.clear(); state.thumbQueue = [];
  state.uploadQueue = []; state.uploadTarget = "me";
  state.packing = null; state.moving = false; state.downloading = 0; state.notices = []; state.noticeCollapsed = false; state.keepTopics = new Set(); state.clearedTopics = new Set(); state.recentLocations = []; renderNoticeBar(); state.lastPackExpiryCheckAt = 0;
}
async function switchToCreds(creds) {
  const prevCreds = state.creds;
  stopAutoSync(); state.indexCancel = true;
  try { if (state.client) await state.client.disconnect(); } catch (e) {}
  state.client = null;
  resetAccountState();
  closeModal();
  const ok = await connect(creds, false);
  if (!ok && prevCreds && prevCreds !== creds) {
    resetAccountState();
    await connect(prevCreds, false);
  }
  return ok;
}
function renderAccountBtn() {
  const btn = $("accountBtn");
  if (!btn) return;
  const acct = state.vault ? (state.vault.accounts || []).find((a) => a.id === state.accountId) : null;
  const name = (acct && acct.name) || accountDisplayName(state.me);
  btn.innerHTML = (acct && acct.avatar
    ? '<img class="acctAvatar" src="' + esc(acct.avatar) + '" alt="">'
    : '<span class="acctAvatar acctInitial">' + esc(name.slice(0, 1)) + "</span>") +
    '<span class="acctName">' + esc(name) + "</span>";
  btn.title = "帳戶";
}
function openAccounts() {
  if (state.tempMode) {
    const m = openModal("<h3>帳戶</h3>" +
      '<p class="tempBadge" style="text-align:center">臨時模式</p>' +
      '<p class="muted">已登入：' + esc(accountDisplayName(state.me)) +
      '。登入資料與索引只留記憶體，不會儲存於此裝置。</p>' +
      '<div class="actions"><button id="acctTempClose">關閉</button>' +
      '<button class="danger" id="acctTempEnd">結束臨時登入</button></div>');
    m.querySelector("#acctTempClose").onclick = closeModal;
    m.querySelector("#acctTempEnd").onclick = () => { closeModal(); endTempLogin(); };
    return;
  }
  const accounts = state.vault ? state.vault.accounts || [] : [];
  const rows = accounts.map((a) =>
    '<div class="acctRow">' +
    (a.avatar ? '<img class="acctAvatar" src="' + esc(a.avatar) + '" alt="">'
      : '<span class="acctAvatar acctInitial">' + esc((a.name || "?").slice(0, 1)) + "</span>") +
    '<span class="acctInfo"><b>' + esc(a.name || "Telegram 帳戶") + "</b>" +
    (a.username ? '<span class="muted">@' + esc(a.username) + "</span>" : "") + "</span>" +
    (a.id === state.accountId
      ? '<span class="muted">使用中</span><button data-acct-logout="' + esc(a.id) + '">登出</button>'
      : '<button data-acct-switch="' + esc(a.id) + '">切換</button>' +
        '<button data-acct-logout="' + esc(a.id) + '">登出</button>') +
    "</div>").join("");
  const m = openModal("<h3>帳戶</h3>" + (rows || '<p class="muted">尚無已儲存帳戶。</p>') +
    '<div class="actions"><button id="acctTransfer" title="產生登入轉移碼">登入轉移</button><button id="acctAdd" title="新增帳戶">新增</button><button class="primary" id="acctClose">關閉</button></div>');
  m.querySelector("#acctClose").onclick = closeModal;
  m.querySelector("#acctAdd").onclick = addAccountDialog;
  m.querySelector("#acctTransfer").onclick = () => { closeModal(); openTransferDialog(); };
  m.querySelectorAll("[data-acct-switch]").forEach((b) => b.onclick = () => {
    const acct = accounts.find((a) => a.id === b.dataset.acctSwitch);
    if (acct) switchToCreds(acct.creds);
  });
  m.querySelectorAll("[data-acct-logout]").forEach((b) => b.onclick = () => logoutAccount(b.dataset.acctLogout));
}
function addAccountDialog() {
  if (state.tempMode) { toast("臨時模式不能新增帳戶。"); return; }
  const cur = state.creds || {};
  const needPw = !state.vaultPassword;
  const m = openModal("<h3>新增帳戶</h3>" +
    '<label>api_id</label><input id="aaApiId" inputmode="numeric" value="' + esc(cur.apiId || "") + '" autocomplete="off">' +
    '<label>api_hash</label><input id="aaApiHash" value="' + esc(cur.apiHash || "") + '" autocomplete="off">' +
    '<label>電話號碼（包括國家碼）</label><input id="aaPhone" type="tel" placeholder="+852..." autocomplete="tel">' +
    (needPw ? '<label>設定解鎖密碼</label><input id="aaPw" type="password" autocomplete="new-password" placeholder="至少 6 個字元">' : "") +
    '<div class="actions"><button id="aaCancel">取消</button><button class="primary" id="aaOk">登入</button></div>');
  m.querySelector("#aaCancel").onclick = closeModal;
  m.querySelector("#aaOk").onclick = async () => {
    const apiId = parseInt(m.querySelector("#aaApiId").value.trim(), 10);
    const apiHash = m.querySelector("#aaApiHash").value.trim();
    const phone = m.querySelector("#aaPhone").value.trim();
    if (!apiId || !apiHash || !phone) { toast("請填寫 api_id、api_hash 與電話號碼。"); return; }
    if (needPw) {
      const pw = m.querySelector("#aaPw").value;
      if (pw.length < 6) { toast("解鎖密碼至少 6 個字元。"); return; }
      state.vaultPassword = pw; state.saveVault = true;
      if (!state.vault) state.vault = normalizeVault(null);
      // 先儲存目前帳戶，之後新增失敗都唔會遺失
      if (state.accountId && state.creds) {
        state.vault = upsertAccount(state.vault, {
          id: state.accountId, name: accountDisplayName(state.me),
          username: (state.me && state.me.username) || "", avatar: "", creds: state.creds,
        });
        await vaultSave(pw, state.vault);
      }
    }
    await switchToCreds({ apiId, apiHash, phone, session: "" });
  };
}
async function deleteAccountData(accountId) {
  for (const store of ["files", "folders"]) {
    const rows = await idb.getAll(store);
    for (const r of rows) if (r.accountId === accountId) await idb.del(store, r.key);
  }
  for (const k of ACCOUNT_META_KEYS) await idb.del("meta", "acct:" + accountId + ":" + k);
}
async function logoutAccount(id) {
  const isCurrent = id === state.accountId;
  const ok = await confirmDialog("登出此帳戶？", "將清除此帳戶在此裝置的登入資料與索引。Telegram 上的檔案不受影響。", "登出", true);
  if (!ok) return;
  closeModal();
  if (isCurrent) {
    stopAutoSync(); state.indexCancel = true;
    try { if (state.client) await state.client.disconnect(); } catch (e) {}
    state.client = null;
  }
  await deleteAccountData(id);
  if (state.vault) state.vault = removeAccount(state.vault, id);
  const remaining = state.vault ? state.vault.accounts : [];
  if (remaining.length && state.vaultPassword) await vaultSave(state.vaultPassword, state.vault);
  if (!remaining.length) {
    localStorage.removeItem("ph_vault");
    await new Promise((res) => { const r = indexedDB.deleteDatabase("paperharbour"); r.onsuccess = r.onerror = r.onblocked = () => res(); });
    await new Promise((res) => { const r = indexedDB.deleteDatabase(STAGING_DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => res(); });
    location.reload();
    return;
  }
  if (isCurrent) {
    const next = activeAccount(state.vault);
    resetAccountState();
    await connect(next.creds, false);
  } else {
    toast("已登出該帳戶。");
    renderAccountBtn();
  }
}

async function ensureLocalStore() {
  if (!idb.db) await idb.open();
  requestPersistentStorage();
}
async function enterApp() {
  state.locked = false; state.lockedAt = 0;
  document.body.classList.remove("locked");
  stopLockStatusTimer();
  $("authScreen").classList.add("hidden");
  $("appScreen").classList.remove("hidden");
  await loadLocalData();
  if (!state.tempMode) await loadStaging();
  renderAccountBtn();
  renderTempBadge();
  if (state.pendingStagingView && !state.tempMode) {
    state.pendingStagingView = false;
    state.view = "staging";
    if (state.sharedResult === "1") toast("已接收分享檔案，並已存入暫存區。");
    else if (state.sharedResult === "empty") toast("分享內容為空。");
    else if (state.sharedResult === "error") toast("未能接收分享檔案。");
    state.sharedResult = "";
  }
  renderAll();
  resetIdleTimer();
  // 背景載入對話（供來源選擇與 entity 解析），再增量同步
  loadDialogs().then(async () => {
    renderSidebar();
    if (state.files.size === 0) {
      const ok = await confirmDialog("建立檔案索引", "首次使用須掃描「已儲存訊息」及已選來源的全部檔案訊息，以建立本機索引。檔案愈多，所需時間愈久，期間可繼續瀏覽。", "開始掃描");
      if (ok) await runIndex(false);
    } else {
      await runIndex(true);
    }
    scheduleAutoSync();
  }).catch((e) => { notifyFailure("載入對話", "", e && e.message || e); toast("載入對話失敗。"); scheduleAutoSync(); });
}

async function adoptLegacyMeta() {
  // 舊版單帳戶 meta（無帳戶前綴）只俾升級後第一個登入帳戶承繼一次
  if (await idb.getMetaRaw("accountsMigrated", false)) return;
  for (const k of ACCOUNT_META_KEYS) {
    const v = await idb.getMetaRaw(k, undefined);
    if (v !== undefined) await idb.setMeta(k, v);
  }
  await idb.setMetaRaw("accountsMigrated", true);
}
async function loadLocalData() {
  await adoptLegacyMeta();
  const [allFiles, allFolders, sources, settings, lastSync, viewMode, sort, topics, expandedCats, topicBackfilled, autoSync, showDisabledCats, indexedSources, notices, clearedTopics, recentLocations] = await Promise.all([
    idb.getAll("files"), idb.getAll("folders"),
    idb.getMeta("sources", null), idb.getMeta("settings", null),
    idb.getMeta("lastSync", {}), idb.getMeta("viewMode", "grid"), idb.getMeta("sort", "dateDesc"),
    idb.getMeta("topics", {}), idb.getMeta("expandedCats", []), idb.getMeta("topicBackfilled", {}),
    idb.getMeta("autoSync", null), idb.getMeta("showDisabledCats", false),
    idb.getMeta("indexedSources", {}), idb.getMeta("notices", []), idb.getMeta("clearedTopics", []), idb.getMeta("recentLocations", []),
  ]);
  if (autoSync) { state.lastAutoSyncAt = autoSync.at || 0; state.lastAutoSyncNew = autoSync.newCount ?? null; }
  state.showDisabledCats = !!showDisabledCats;
  state.topics = topics || {};
  state.expandedCats = new Set(expandedCats || []);
  state.topicBackfilled = topicBackfilled || {};
  // 舊索引遷移：無 topic 欄位的紀錄視為無 topic（forum 群組即 General），整理資料原封不動
  const migrated = [];
  for (const f of allFiles) {
    if (f.topicId === undefined) {
      f.topicId = null; f.topicTitle = "";
      refreshSearchText(f);
      migrated.push(f);
    }
  }
  if (migrated.length) idb.putMany("files", migrated).catch(() => {});
  const legacyChanged = [
    ...migrateLegacyRecords(allFiles, state.accountId),
    ...migrateLegacyRecords(allFolders, state.accountId),
  ];
  if (legacyChanged.length) {
    await idb.putMany("files", legacyChanged.filter((r) => allFiles.includes(r))).catch(() => {});
    await idb.putMany("folders", legacyChanged.filter((r) => allFolders.includes(r))).catch(() => {});
  }
  const files = filterAccountRecords(allFiles, state.accountId);
  const folders = filterAccountRecords(allFolders, state.accountId);
  state.files = new Map(files.map((f) => [f.id, f]));
  state.folders = new Map(folders.map((f) => [f.id, f]));
  state.sources = sources && sources.length ? sources : [{ id: "me", title: "已儲存訊息", kind: "saved" }];
  if (settings) state.settings = Object.assign(state.settings, settings);
  state.settings.autoSyncMinutes = normalizeAutoSyncMinutes(state.settings.autoSyncMinutes);
  state.lastSync = lastSync || {};
  // 已完成索引的分類（檔案數可信，0 檔案會自動隱藏）。舊版無此紀錄：
  // 由 lastSync／話題回填／已有檔案紀錄推斷曾完成索引，避免升級後空分類不隱藏。
  state.indexedSources = Object.assign({}, indexedSources || {});
  for (const id of Object.keys(state.lastSync)) if (state.lastSync[id] > 0) state.indexedSources[id] = true;
  for (const id of Object.keys(state.topicBackfilled)) if (state.topicBackfilled[id]) state.indexedSources[id] = true;
  const enabledIds = new Set(state.sources.map((x) => String(x.id)));
  for (const f of state.files.values()) {
    if (enabledIds.has(String(f.sourceId))) state.indexedSources[f.sourceId] = true;
  }
  state.viewMode = viewMode; state.sort = sort;
  state.notices = normalizeNotices(notices);
  state.clearedTopics = new Set(clearedTopics || []);
  state.recentLocations = Array.isArray(recentLocations) ? recentLocations : [];
  pruneRecentLocationState(true);
  // 自動清理已清除範圍的殘留紀錄（清除中斷／同時索引重新加入／舊版殘留），
  // 包括回收站；使用者重新整理即不再見到，不用手動再清。
  const residualIds = residualClearedFileIds(state.files.values(), state.clearedTopics);
  if (residualIds.length) {
    for (const id of residualIds) { state.files.delete(id); state.selected.delete(id); }
    if (state.detailId && residualIds.includes(state.detailId)) state.detailId = null;
    await idb.delMany("files", residualIds).catch(() => {});
  }
  state.noticeCollapsed = false;
  renderNoticeBar();
  applyTheme();
}

async function loadDialogs() {
  const dialogs = await state.client.getDialogs({ limit: 200 });
  state.dialogs = [];
  state.entities.set("me", "me");
  for (const d of dialogs) {
    const rec = dialogCategoryRecord(d, state.accountId);
    if (!rec) continue;
    state.entities.set(rec.id, d.entity);
    state.dialogs.push(rec);
  }
  // 同步已啟用來源的最新名稱 / 類型 / forum 狀態（包括私人對話與 Bot）
  let changed = false;
  for (const src of state.sources) {
    const d = state.dialogs.find((x) => x.id === src.id);
    if (!d) continue;
    const fresh = sourceRecordFromDialog(d);
    if (Object.keys(fresh).some((k) => src[k] !== fresh[k])) {
      Object.assign(src, fresh);
      changed = true;
    }
  }
  if (changed) await idb.setMeta("sources", state.sources);
  // 已啟用的話題群組：背景讀取 topic 清單
  for (const src of state.sources) {
    if (src.forum) fetchTopics(src).then(() => renderSidebar()).catch(() => {});
  }
}

// 讀取 forum topics（分頁），更新本機 topic 清單與檔案的 topic 名稱
async function fetchTopics(source) {
  const entity = state.entities.get(source.id);
  if (!entity || entity === "me" || !state.client) return [];
  const all = [];
  const seen = new Set();
  let offsetDate = 0, offsetId = 0, offsetTopic = 0;
  for (let page = 0; page < 20; page++) {
    const res = await state.client.getForumTopics(entity, { limit: 100, offsetDate, offsetId, offsetTopic });
    const topics = (res && res.topics) || [];
    let added = 0;
    for (const t of topics) {
      if (!t || t.className !== "ForumTopic" || seen.has(t.id)) continue;
      seen.add(t.id); added++;
      all.push({
        id: Number(t.id),
        title: t.title === "General" ? "一般話題" : (t.title || ("話題 " + t.id)),
        pinned: !!t.pinned, closed: !!t.closed,
      });
    }
    if (!added || topics.length < 100) break;
    const last = topics[topics.length - 1];
    offsetDate = last.date || 0; offsetId = last.topMessage || 0; offsetTopic = last.id || 0;
  }
  all.sort((a, b) => (a.id === 1 ? -1 : b.id === 1 ? 1 : (b.pinned - a.pinned) || a.id - b.id));
  state.topics[source.id] = all;
  await idb.setMeta("topics", state.topics);
  // 回填已有檔案的 topic 名稱與搜尋文字
  const changedFiles = [];
  for (const f of state.files.values()) {
    if (f.sourceId !== source.id) continue;
    const title = topicTitleOf(all, f.topicId == null ? 1 : f.topicId);
    if (f.topicTitle !== title) { f.topicTitle = title; refreshSearchText(f); changedFiles.push(f); }
  }
  if (changedFiles.length) await idb.putMany("files", changedFiles);
  return all;
}
const sourceEnabled = (id) => state.sources.some((s) => String(s.id) === String(id));
const enabledSourceIds = () => new Set(state.sources.map((s) => String(s.id)));
const fileSourceVisible = (f) => isFileSourceVisible(f, enabledSourceIds(), state.clearedTopics);
async function purgeSourceRecords(sourceId) {
  const ids = [...state.files.values()].filter((f) => String(f.sourceId) === String(sourceId)).map((f) => f.id);
  for (const id of ids) {
    state.files.delete(id); state.selected.delete(id);
    if (state.detailId === id) state.detailId = null;
  }
  if (ids.length) await idb.delMany("files", ids);
  return ids.length;
}
async function toggleSource(id, enable) {
  if (id === "me") return;
  if (enable) {
    if (sourceEnabled(id)) return;
    const d = state.dialogs.find((x) => String(x.id) === String(id));
    if (!d) { toast("對話清單載入中，請稍候再試。"); return; }
    // 曾清除索引（有清除標記，或增量狀態已清但仍有殘留紀錄，如舊版
    // SenPlayer 殘留）：重新啟用前先刪殘留，再全量索引，不帶返舊整理資料。
    // 只停用過的分類有 lastSync/indexed 狀態，紀錄保留並重新出現。
    const wasCleared = state.clearedTopics.has(String(id)) ||
      (!state.lastSync[id] && !state.indexedSources[id] &&
       [...state.files.values()].some((f) => String(f.sourceId) === String(id)));
    if (wasCleared) await purgeSourceRecords(id);
    state.clearedTopics.delete(String(id));
    state.sources.push(sourceRecordFromDialog(d));
    await Promise.all([
      idb.setMeta("sources", state.sources),
      idb.setMeta("clearedTopics", [...state.clearedTopics]),
    ]);
    renderAll();
    toast("已啟用「" + d.title + "」，開始索引…");
    await runIndex(!wasCleared && !!state.lastSync[id], id);
  } else {
    state.sources = state.sources.filter((s) => String(s.id) !== String(id));
    await idb.setMeta("sources", state.sources);
    for (const fid of [...state.selected]) {
      const f = state.files.get(fid);
      if (f && String(f.sourceId) === String(id)) state.selected.delete(fid);
    }
    const detail = state.detailId ? state.files.get(state.detailId) : null;
    if (detail && String(detail.sourceId) === String(id)) state.detailId = null;
    renderAll();
    toast("已停用此分類，不再更新索引；檔案暫時隱藏，重新啟用後會再次顯示。");
  }
}

/* ---------------- 索引 ---------------- */
function extractFile(source, m) {
  const media = m.media;
  if (!media) return null;
  let name = null, size = null, mime = "", hasThumb = false;
  if (media.document) {
    const doc = media.document;
    mime = doc.mimeType || "";
    size = doc.size != null ? Number(doc.size) : null;
    hasThumb = !!(doc.thumbs && doc.thumbs.length);
    for (const a of doc.attributes || []) {
      if (a.className === "DocumentAttributeFilename") name = a.fileName;
      if (a.className === "DocumentAttributeAudio" && !name && a.title) name = a.title;
    }
    if (!name) name = "document_" + m.id;
  } else if (media.photo) {
    const sizes = media.photo.sizes || [];
    const largest = sizes[sizes.length - 1];
    size = largest && largest.size != null ? Number(largest.size) : null;
    mime = "image/jpeg";
    name = "photo_" + m.id + ".jpg";
    hasThumb = sizes.length > 1;
  } else return null;
  const topicId = topicIdOfMessage(m, !!source.forum);
  return {
    id: source.id + ":" + m.id, accountId: state.accountId,
    sourceId: source.id, sourceTitle: source.title, msgId: m.id,
    sourceUsername: source.username || "", sourceChatId: source.chatId || "",
    sourceKind: source.kind || "", sourceIsPrivateChat: !!source.isPrivateChat, sourceIsBot: !!source.isBot,
    sourceIsChannel: !!source.isChannel, sourceForum: !!source.forum,
    topicId, topicTitle: topicId != null ? topicTitleOf(state.topics[source.id], topicId) : "",
    name, size, mime, kind: kindOf(name, mime),
    date: (m.date || 0) * 1000, caption: m.message || "",
    captionEntities: normalizeCaptionEntities(m.entities, m.message || ""), out: !!m.out, hasThumb,
    folderId: null, tags: [], star: false, alias: "", displayName: "", trashed: false, missing: false, deleteReason: null,
    packId: null, packZipName: "", packZipFileId: null, packTrashedAt: null, packExpiresAt: null, packPurgeFailed: false,
  };
}
function refreshSearchText(f) {
  f._search = buildSearchText([displayName(f), f.name, f.alias, f.caption, (f.tags || []).join(" "),
    f.sourceTitle || "", f.sourceUsername || "", f.sourceKind || "", f.topicTitle || "", f.packZipName || ""].join(" "));
}
// 索引重掃時保留本機整理資料，包括 ZIP 包裝／回收站倒數欄位
function preserveLocalFields(rec, old) {
  rec.folderId = old.folderId; rec.tags = old.tags; rec.star = old.star;
  rec.alias = old.alias; rec.displayName = old.displayName; rec.trashed = old.trashed;
  // 訊息仍在（今次掃描讀到）：仍在回收站者保留原因，否則清除舊刪除原因
  rec.deleteReason = old.trashed ? normalizeDeleteReason(old.deleteReason) : null;
  rec.packId = old.packId || null; rec.packZipName = old.packZipName || "";
  rec.packZipFileId = old.packZipFileId || null;
  rec.packTrashedAt = old.packTrashedAt || null; rec.packExpiresAt = old.packExpiresAt || null;
  rec.packPurgeFailed = !!old.packPurgeFailed;
}
// opts: { auto: 定時自動（失敗靜默）, manual: 「立即更新」按鈕（顯示進度與結果） }
async function runIndex(incremental, onlySourceId, opts) {
  opts = opts || {};
  if (state.indexing || !state.client) return { skipped: true };
  state.indexing = true; state.indexCancel = false;
  state.lastSyncAttemptAt = Date.now();
  // 開頁／解鎖／手動與定時更新時，先處理回收站包裝到期（滿 30 日）永久刪除
  if (!onlySourceId) { try { await checkPackExpiry(); } catch (e) {} }
  let totalNew = 0, totalMissing = 0, failed = false;
  renderToolbar(); renderSidebar();
  try {
    for (const source of [...state.sources]) {
      if (state.indexCancel) break;
      if (onlySourceId && source.id !== onlySourceId) continue;
      if (!sourceEnabled(source.id) || state.clearedTopics.has(String(source.id))) continue;
      const entity = state.entities.get(source.id);
      if (!entity) continue;
      if (opts.manual) showIndexProgress(source.title, 0, 0);
      if (source.forum) { try { await fetchTopics(source); } catch (e) {} }
      // 話題群組首次（或舊索引未有 topic 資料）需完整掃描回填 topic 歸屬
      const needBackfill = source.forum && !state.topicBackfilled[source.id];
      const effIncremental = incremental && !needBackfill;
      const minId = effIncremental ? (state.lastSync[source.id] || 0) : 0;
      let scanned = 0, found = 0, maxId = minId;
      const batch = [];
      const seenIds = [];
      const params = effIncremental && minId ? { minId } : {};
      for await (const m of state.client.iterMessages(entity, params)) {
        if (state.indexCancel || !sourceEnabled(source.id) || state.clearedTopics.has(String(source.id))) break;
        scanned++;
        seenIds.push(m.id);
        if (m.id > maxId) maxId = m.id;
        const rec = extractFile(source, m);
        if (rec && isClearedScope(rec, state.clearedTopics)) {
          // 已清除索引的話題/已儲存訊息：增量唔自動重新加入
        } else if (rec) {
          found++;
          const old = state.files.get(rec.id);
          if (old) {
            preserveLocalFields(rec, old);
          } else totalNew++;
          refreshSearchText(rec);
          state.files.set(rec.id, rec);
          batch.push(rec);
          if (batch.length >= 200) {
            const flush = batch.splice(0).filter((r) => fileSourceVisible(r));
            if (flush.length) await idb.putMany("files", flush);
            renderFiles();
          }
        }
        if (scanned % 200 === 0) showIndexProgress(source.title, scanned, found);
      }
      if (batch.length) {
        const flush = batch.filter((r) => fileSourceVisible(r));
        if (flush.length) await idb.putMany("files", flush);
      }
      if (source.forum && !effIncremental && !state.indexCancel) {
        state.topicBackfilled[source.id] = true;
        await idb.setMeta("topicBackfilled", state.topicBackfilled);
      }
      if (maxId > (state.lastSync[source.id] || 0)) {
        state.lastSync[source.id] = maxId;
        await idb.setMeta("lastSync", state.lastSync);
      }
      // Telegram 端刪除核對：完整掃描可全面判斷；增量時核對最近 200 則視窗。
      // 被刪紀錄只標記 missing 移入回收站，整理資料（資料夾/標籤/星標/別名）保留，
      // 不會自動永久刪除；訊息重新出現會自動清除標記。
      if (!state.indexCancel && state.client) {
        try {
          let fetchedIds, windowMinId = null, windowComplete = false;
          if (!effIncremental) {
            fetchedIds = seenIds; windowComplete = true;
          } else {
            fetchedIds = [];
            for await (const m of state.client.iterMessages(entity, { limit: 200 })) {
              if (state.indexCancel || !sourceEnabled(source.id) || state.clearedTopics.has(String(source.id))) break;
              fetchedIds.push(m.id);
              if (windowMinId == null || m.id < windowMinId) windowMinId = m.id;
              const rec = extractFile(source, m);
              if (rec && !isClearedScope(rec, state.clearedTopics)) {
                const old = state.files.get(rec.id);
                if (old) {
                  preserveLocalFields(rec, old);
                } else totalNew++;
                refreshSearchText(rec);
                state.files.set(rec.id, rec);
                await idb.put("files", rec);
              }
            }
            windowComplete = fetchedIds.length < 200;
          }
          if (!state.indexCancel) {
            const records = [...state.files.values()].filter((f) => f.sourceId === source.id);
            const plan = planMissingRecords(records, fetchedIds, windowMinId, windowComplete);
            const changed = [];
            for (const id of plan.mark) {
              const f = state.files.get(id);
              if (f && !f.missing) { markMissingExternal(f); changed.push(f); totalMissing++; }
            }
            for (const id of plan.clear) {
              const f = state.files.get(id);
              if (f && f.missing) { clearMissingReason(f); changed.push(f); }
            }
            if (changed.length) await idb.putMany("files", changed);
          }
        } catch (e) { /* 核對失敗不影響索引，下次再試 */ }
      }
      // 掃描完整完成（非取消）先標記已索引：此後檔案數可信，
      // 0 檔案的分類／話題會自動隱藏，下次索引發現有檔案自動再次顯示。
      // 增量掃描只在已有完整索引基礎（或由頭掃描）時才標記，避免未掃完舊訊息就誤隱藏。
      if (!state.indexCancel && (!effIncremental || !minId || state.indexedSources[source.id])) {
        if (!state.indexedSources[source.id]) {
          state.indexedSources[source.id] = true;
          await idb.setMeta("indexedSources", state.indexedSources).catch(() => {});
        }
      }
      hideIndexProgress();
      renderAll();
    }
    if (!state.indexCancel && !onlySourceId) {
      state.lastAutoSyncAt = Date.now();
      state.lastAutoSyncNew = totalNew;
      await idb.setMeta("autoSync", { at: state.lastAutoSyncAt, newCount: totalNew }).catch(() => {});
    }
    if (opts.manual && !state.indexCancel) {
      toast("更新完成，新增 " + totalNew + " 個檔案" +
        (totalMissing ? "，" + totalMissing + " 個已在 Telegram 刪除並移至回收站" : "") +
        "（" + syncStatusText(state.lastAutoSyncAt, null, false).replace("上次更新 ", "") + "）。");
    } else if (!opts.auto && !state.indexCancel && totalNew > 0 && incremental) {
      toast("索引更新完成，新增 " + totalNew + " 個檔案。");
    }
    if (!incremental && !state.indexCancel && !opts.auto) toast("索引完成，共 " + visibleSourceFiles(state.files.values(), enabledSourceIds(), state.clearedTopics).length + " 個檔案。");
    if (!state.indexCancel) notifyTaskResult("索引更新", "", "已完成，新增 " + totalNew + " 個檔案。");
  } catch (e) {
    failed = true;
    notifyFailure("索引更新", "", e && e.message || e);
    if (!opts.auto) toast("索引中斷：" + (e && e.message || e));
    // 自動更新失敗靜默，下個間隔再試
  } finally {
    state.indexing = false;
    hideIndexProgress();
    renderAll();
    refreshLockTaskStatus();
    scheduleAutoSync();
  }
  return { newCount: totalNew, missingCount: totalMissing, failed, cancelled: state.indexCancel };
}

/* ---------------- 定時增量更新 ---------------- */
const isUnlocked = () => !!state.client && !state.locked && !$("appScreen").classList.contains("hidden");
function stopAutoSync() {
  if (state.autoSyncTimer) { clearTimeout(state.autoSyncTimer); state.autoSyncTimer = null; }
}
function scheduleAutoSync() {
  stopAutoSync();
  const delay = nextAutoSyncDelayMs({
    now: Date.now(),
    lastRunAt: Math.max(state.lastAutoSyncAt || 0, state.lastSyncAttemptAt || 0),
    intervalMinutes: state.settings.autoSyncMinutes,
    unlocked: isUnlocked(),
  });
  if (delay == null) return;
  // 最少等 1 秒，避免設定變更或解鎖時立即連環觸發
  state.autoSyncTimer = setTimeout(() => maybeAutoSync(), Math.max(1000, delay));
}
async function maybeAutoSync() {
  if (!isUnlocked()) return;
  const busy = hasActiveTasks(state);
  const due = shouldRunAutoSync({
    now: Date.now(),
    lastRunAt: Math.max(state.lastAutoSyncAt || 0, state.lastSyncAttemptAt || 0),
    intervalMinutes: state.settings.autoSyncMinutes,
    unlocked: true, busy: false,
  });
  if (!due) { scheduleAutoSync(); return; }
  if (busy) {
    // 掃描或上載進行中：不撞車，1 分鐘後再試
    stopAutoSync();
    state.autoSyncTimer = setTimeout(() => maybeAutoSync(), 60000);
    return;
  }
  await runIndex(true, null, { auto: true });
}
function showIndexProgress(title, scanned, found) {
  let el = $("indexBar");
  if (!el) {
    el = document.createElement("div");
    el.id = "indexBar";
    el.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:70px;z-index:80;background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);border-radius:999px;padding:8px 16px;font-size:13.5px;display:flex;gap:12px;align-items:center";
    document.body.appendChild(el);
  }
  el.innerHTML = "<span>索引「" + esc(title) + "」中：已掃描 " + scanned + " 則，找到 " + found + ' 個檔案</span><button id="indexCancelBtn" style="padding:3px 10px">停止</button>';
  el.querySelector("#indexCancelBtn").onclick = () => { state.indexCancel = true; };
}
function hideIndexProgress() { const el = $("indexBar"); if (el) el.remove(); }

/* ---------------- 渲染 ---------------- */
function applyTheme() {
  const t = state.settings.theme;
  const dark = t === "dark" || (t === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("themeBtn").innerHTML = icon(dark ? "sun" : "moon");
}
function folderChildren(parentId) {
  return [...state.folders.values()].filter((f) => (f.parentId || null) === (parentId || null))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
}
function folderPath(id) {
  const parts = []; let cur = state.folders.get(id);
  while (cur) { parts.unshift(cur.name); cur = cur.parentId ? state.folders.get(cur.parentId) : null; }
  return parts.join(" / ");
}
function counts() {
  let inbox = 0, all = 0, star = 0, trash = 0;
  const perFolder = {};
  for (const f of visibleSourceFiles(state.files.values(), enabledSourceIds(), state.clearedTopics)) {
    if (f.trashed || f.missing) { trash++; continue; }
    all++;
    if (!f.folderId) inbox++;
    if (f.star) star++;
    if (f.folderId) perFolder[f.folderId] = (perFolder[f.folderId] || 0) + 1;
  }
  const cc = categoryCounts(visibleSourceFiles(state.files.values(), enabledSourceIds(), state.clearedTopics));
  return { inbox, all, star, trash, perFolder, perSource: cc.perSource, perTopic: cc.perTopic };
}
function renderCategoryTree(c) {
  const enabledIds = new Set(state.sources.map((x) => x.id));
  const tree = buildCategoryTree(state.dialogs, enabledIds, state.topics, c, state.indexedSources, state.clearedTopics);
  const cat = parseCatView(state.view);
  // 目前正睇未啟用分類時自動展開摺疊區，唔好令使用者搵唔返自己位置
  const showDisabled = state.showDisabledCats || !!(cat && !enabledIds.has(cat.sourceId));
  return categoryTreeHtml({
    tree, view: state.view, expandedCats: state.expandedCats,
    showDisabled, dialogsLoaded: state.dialogs.length > 0, esc, icon, keepTopics: state.keepTopics,
  });
}
async function promptEnableCategory(id, topicId) {
  const d = state.dialogs.find((x) => x.id === id);
  const ok = await confirmDialog("啟用此分類？",
    "「" + (d ? d.title : id) + "」尚未啟用。啟用後會索引其檔案" +
    (topicId != null ? "，並進入所選話題" : "") + "。", "啟用並索引");
  if (!ok) return;
  closeModal();
  await toggleSource(id, true);
  setView(catViewValue(id, topicId));
}
/* ---------------- 新增 sub group（forum topic） ---------------- */
// 只限已開 Topics 且有管理話題權限的群組（按鈕只在有權限時顯示）。
// 開完立即進入新話題並例外保留顯示（空話題平時自動隱藏），
// 有檔案後自然顯示；重新整理後跟返空隱藏規則。失敗入長駐通知欄。
function createTopicDialog(groupTitle) {
  return new Promise((resolve) => {
    const swatches = TOPIC_ICON_COLORS.map((c, i) => {
      const hex = "#" + c.toString(16).padStart(6, "0");
      return '<label style="display:inline-flex;align-items:center;gap:4px;margin:0 10px 0 0;cursor:pointer">' +
        '<input type="radio" name="ctColor" value="' + c + '"' + (i === 0 ? " checked" : "") + ' style="width:auto">' +
        '<span style="display:inline-block;width:20px;height:20px;border-radius:50%;background:' + hex + ';border:1px solid var(--border)"></span></label>';
    }).join("");
    const m = openModal("<h3>新增 sub group</h3>" +
      '<p class="muted">' + esc(groupTitle) + "</p>" +
      '<label>話題名稱</label><input id="ctTitle" autocomplete="off" maxlength="128">' +
      '<label>圖示顏色</label><div>' + swatches + "</div>" +
      '<p class="err" id="ctErr"></p>' +
      '<div class="actions"><button id="ctCancel">取消</button><button class="primary" id="ctOk">建立</button></div>');
    const done = (v) => { closeModal(); resolve(v); };
    m.querySelector("#ctCancel").onclick = () => done(null);
    m.querySelector("#ctOk").onclick = () => {
      const picked = m.querySelector('input[name="ctColor"]:checked');
      const built = buildCreateTopicParams(m.querySelector("#ctTitle").value, picked ? Number(picked.value) : null);
      if (!built.ok) { m.querySelector("#ctErr").textContent = built.error; return; }
      done(built.params);
    };
    m.querySelector("#ctTitle").focus();
  });
}
async function createSubGroup(sourceId) {
  const d = state.dialogs.find((x) => x.id === sourceId);
  const src = state.sources.find((x) => x.id === sourceId);
  if (!d || !canCreateTopic(d)) return;
  const params = await createTopicDialog(d.title);
  if (!params) return;
  const entity = state.entities.get(sourceId);
  if (!entity || !state.client) {
    notifyFailure("新增 sub group", d.title, "分類載入中，請稍候再試。");
    toast("新增失敗。");
    return;
  }
  try {
    const updates = await state.client.createForumTopic(entity, params);
    let topicId = extractCreatedTopicId(updates);
    if (!topicId) {
      // 回傳讀不到 id：重新讀話題清單，按名稱找最新一個
      const topics = await fetchTopics(src);
      const found = [...topics].reverse().find((t) => t.title === params.title);
      topicId = found ? found.id : null;
    }
    if (!topicId) throw new Error("未能確認話題已建立，請按「更新」後查看。");
    state.topics[sourceId] = mergeCreatedTopic(state.topics[sourceId], { id: topicId, title: params.title });
    await idb.setMeta("topics", state.topics);
    state.keepTopics.add(keepTopicKey(sourceId, topicId));
    state.expandedCats.add(sourceId);
    await idb.setMeta("expandedCats", [...state.expandedCats]);
    closeModal();
    setView(catViewValue(sourceId, topicId));
    toast("已建立 sub group「" + params.title + "」。");
  } catch (e) {
    notifyFailure("新增 sub group", d.title, e && e.message || e);
    toast("新增失敗。");
  }
}

/* ---------------- 清除分類索引 ---------------- */
// 只刪除本機索引紀錄（檔案紀錄、縮圖快取、增量狀態），唔刪 Telegram 任何檔案。
// channel/group 清除後同時停用，重新啟用先全量索引；
// sub group 清除只清除該話題並抑制增量重新加入，選單可重新索引該話題；
// 已儲存訊息清除後抑制，選單可重新索引。整理資料跟檔案紀錄一併清除，
// 回收站內屬於該範圍的紀錄一併清除，唔留孤兒；其他分類包裝唔受影響。
// 分類／話題操作：小型子選單貼住游標或「•••」行，唔再全畫面彈窗。
function categoryMenu(sourceId, x, y) {
  const d = state.dialogs.find((v) => String(v.id) === String(sourceId));
  const items = categoryMenuItems({
    isMe: sourceId === "me",
    enabled: sourceEnabled(sourceId),
    cleared: state.clearedTopics.has(String(sourceId)),
    canCreate: canCreateTopic(d),
  });
  showContextMenu(items, x, y, async (act) => {
    if (act === "createTopic") createSubGroup(sourceId);
    else if (act === "enable") toggleSource(sourceId, true);
    else if (act === "disable") toggleSource(sourceId, false);
    else if (act === "update") runIndex(true, sourceId === "me" ? "me" : sourceId, { manual: true });
    else if (act === "reindex") {
      if (sourceId !== "me" && !sourceEnabled(sourceId)) { await toggleSource(sourceId, true); return; }
      state.clearedTopics.delete(String(sourceId));
      await idb.setMeta("clearedTopics", [...state.clearedTopics]);
      renderAll();
      runIndex(false, sourceId);
    }
    else if (act === "clear") clearCategoryIndex(sourceId, null);
  });
}
function topicMenu(sourceId, topicId, x, y) {
  const d = state.dialogs.find((v) => String(v.id) === String(sourceId));
  const items = topicMenuItems({
    cleared: state.clearedTopics.has(clearScopeKey(sourceId, topicId)),
    canCreate: canCreateTopic(d),
  });
  showContextMenu(items, x, y, async (act) => {
    if (act === "open") {
      if (sourceEnabled(sourceId)) { closeModal(); setView(catViewValue(sourceId, topicId)); }
      else promptEnableCategory(sourceId, topicId);
    }
    else if (act === "createTopic") createSubGroup(sourceId);
    else if (act === "update") runIndex(true, sourceId, { manual: true });
    else if (act === "reindex") {
      state.clearedTopics.delete(clearScopeKey(sourceId, topicId));
      await idb.setMeta("clearedTopics", [...state.clearedTopics]);
      renderAll();
      runIndex(false, sourceId);
    }
    else if (act === "clear") clearCategoryIndex(sourceId, topicId);
  });
}
async function clearCategoryIndex(sourceId, topicId) {
  const isTopic = topicId != null;
  const label = isTopic ? topicTitleOf(state.topics[sourceId], topicId)
    : sourceId === "me" ? "已儲存訊息"
    : ((state.dialogs.find((x) => x.id === sourceId) || {}).title || sourceId);
  const plan = planClearIndex(state.files.values(), { sourceId, topicId });
  const ok = await confirmDialog("清除「" + label + "」索引？",
    "將清除 " + plan.count + " 個檔案的本機索引紀錄" +
    (plan.trashed ? "（包括回收站內 " + plan.trashed + " 個）" : "") +
    "，資料夾、標籤、星標等整理資料一併清除。Telegram 上的檔案與訊息不會被刪除。" +
    (isTopic ? "只清除此話題，不影響同群組其他話題；之後增量更新不會自動重新加入，可在話題選單重新索引。"
      : sourceId === "me" ? "之後增量更新不會自動重新加入，可在選單重新索引。"
      : "此分類會同時停用，不再自動索引；重新啟用後會以全量索引重新建立清單。"),
    "清除索引", true);
  if (!ok) return;
  try {
    // 先寫入清除標記並停用分類、持久儲存，再刪紀錄。舊做法最後先停用，
    // 刪除千幾個紀錄期間重新整理或同時索引，會令檔案殘留／重新加入首頁。
    // 標記存在時介面即時隱藏，載入時亦會自動清理殘留。
    if (isTopic || sourceId === "me") {
      state.clearedTopics.add(clearScopeKey(sourceId, topicId));
      await idb.setMeta("clearedTopics", [...state.clearedTopics]);
    } else {
      state.sources = state.sources.filter((x) => String(x.id) !== String(sourceId));
      delete state.lastSync[sourceId];
      delete state.indexedSources[sourceId];
      delete state.topicBackfilled[sourceId];
      delete state.topics[sourceId];
      state.expandedCats.delete(sourceId);
      for (const k of [...state.clearedTopics]) {
        if (k.startsWith(sourceId + ":")) state.clearedTopics.delete(k);
      }
      state.clearedTopics.add(String(sourceId));
      await Promise.all([
        idb.setMeta("sources", state.sources),
        idb.setMeta("lastSync", state.lastSync),
        idb.setMeta("indexedSources", state.indexedSources),
        idb.setMeta("topicBackfilled", state.topicBackfilled),
        idb.setMeta("topics", state.topics),
        idb.setMeta("expandedCats", [...state.expandedCats]),
        idb.setMeta("clearedTopics", [...state.clearedTopics]),
      ]);
      if (parseCatView(state.view) && parseCatView(state.view).sourceId === sourceId) state.view = "inbox";
    }
    for (const id of plan.ids) {
      state.files.delete(id);
      state.selected.delete(id);
      if (state.detailId === id) state.detailId = null;
      for (const k of [...state.thumbCache.keys()]) {
        if (k.startsWith(id + "@")) { URL.revokeObjectURL(state.thumbCache.get(k)); state.thumbCache.delete(k); }
      }
    }
    closeModal();
    renderAll();
    await idb.delMany("files", plan.ids);
    toast("已清除「" + label + "」索引 " + plan.count + " 個檔案。");
  } catch (e) {
    notifyFailure("清除索引", label, e && e.message || e);
    toast("清除索引失敗。");
    renderAll();
  }
}

function bindCategoryTree(root) {
  bindCatTree(root, {
    onCategory: (id) => { closeModal(); setView(catViewValue(id)); },
    onTopic: (sourceId, topicId, enabled) => {
      if (enabled || sourceEnabled(sourceId)) { closeModal(); setView(catViewValue(sourceId, topicId)); }
      else promptEnableCategory(sourceId, topicId);
    },
    onEnableCategory: (id) => promptEnableCategory(id, null),
    onToggleExpand: async (id) => {
      if (state.expandedCats.has(id)) state.expandedCats.delete(id);
      else {
        state.expandedCats.add(id);
        const src = state.sources.find((x) => x.id === id);
        if (src && src.forum && !(state.topics[id] || []).length) {
          fetchTopics(src).then(() => { renderSidebar(); if ($("catSheet")) openFolderSheet(); })
            .catch((e) => { notifyFailure("讀取話題", "", e && e.message || e); toast("讀取話題失敗。"); });
        }
      }
      idb.setMeta("expandedCats", [...state.expandedCats]);
      renderSidebar();
      if ($("catSheet")) openFolderSheet();
    },
    onToggleSource: (id, checked) => toggleSource(id, checked),
    onCreateTopic: (id) => createSubGroup(id),
    onCategoryMenu: (id, x, y) => categoryMenu(id, x, y),
    onTopicMenu: (id, topicId, x, y) => topicMenu(id, topicId, x, y),
    onToggleDisabled: () => {
      state.showDisabledCats = !state.showDisabledCats;
      idb.setMeta("showDisabledCats", state.showDisabledCats);
      renderSidebar();
      if ($("catSheet")) openFolderSheet();
    },
  });
}
function bindFolderTree(root) {
  root.querySelectorAll("[data-folder]").forEach((row) => {
    row.onclick = (e) => {
      const act = e.target.closest("[data-fact]");
      if (act) { e.stopPropagation(); folderAction(act.dataset.fact, row.dataset.folder, e); return; }
      closeModal(); setView("folder:" + row.dataset.folder);
    };
  });
}
function renderSidebar() {
  const c = counts();
  const nav = [
    ["inbox", "inbox", "智能收件箱", c.inbox],
    ["all", "all", "全部檔案", c.all],
    ["recent", "recent", "最近檔案", ""],
    ["starred", "star", "星標檔案", c.star],
    ["trash", "trash", "回收站", c.trash],
    ["staging", "staging", "暫存區", state.staging.length],
  ];
  let html = nav.map(([v, ic, label, n]) =>
    '<button class="navItem' + (state.view === v ? " active" : "") + '" data-view="' + v + '">' + icon(ic) + esc(label) +
    (n !== "" ? '<span class="count">' + n + "</span>" : "") + "</button>").join("");
  if (state.packing) {
    html += '<div class="sideHead"><span>壓縮中</span></div>' +
      '<button class="folderRow' + (state.view === "pack" ? " active" : "") + '" data-pack-view="1">' +
      icon("folder", 17) +
      '<span class="fname">' + esc(state.packing.zipName) + '</span>' +
      '<span class="muted" style="font-size:12px">' + state.packing.fileIds.size + "</span></button>";
  }
  html += '<div class="sideHead"><span>分類（Telegram）</span></div>';
  html += '<div class="catTree">' + renderCategoryTree(c) + "</div>";
  html += '<div class="sideHead"><span>資料夾</span><button class="iconBtn" id="newFolderBtn" style="width:26px;height:26px" title="新增資料夾">' + icon("plus", 15) + "</button></div>";
  html += '<div class="folderTree">' + renderFolderTree(null, 0, c.perFolder) + "</div>";
  if (!state.folders.size) html += '<p class="muted" style="padding:2px 12px">尚未建立資料夾。</p>';
  const totalSize = visibleSourceFiles(state.files.values(), enabledSourceIds(), state.clearedTopics).filter((f) => !f.trashed && !f.missing).reduce((s, f) => s + (f.size || 0), 0);
  const autoMins = normalizeAutoSyncMinutes(state.settings.autoSyncMinutes);
  html += '<div class="sideFoot">' +
    "<div>已索引 " + c.all + " 個檔案 · " + fmtSize(totalSize) + "</div>" +
    "<div style=\"margin-top:4px\">" + esc(syncStatusText(state.lastAutoSyncAt, state.lastAutoSyncNew, state.indexing)) +
    (autoMins ? " · 每 " + autoMins + " 分鐘自動更新" : " · 自動更新已關閉") + "</div>" +
    '<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">' +
    '<button id="resyncBtn" style="font-size:12.5px;padding:5px 10px"' + (state.indexing ? " disabled" : "") + ">" +
    (state.indexing ? "更新中…" : "更新") + "</button></div></div>";
  $("sidebar").innerHTML = html;
  $("sidebar").querySelectorAll("[data-view]").forEach((b) => b.onclick = () => setView(b.dataset.view));
  const pv = $("sidebar").querySelector("[data-pack-view]");
  if (pv) pv.onclick = () => setView("pack");
  $("newFolderBtn").onclick = () => createFolder(null);
  $("resyncBtn").onclick = () => runIndex(true, null, { manual: true });
  bindCategoryTree($("sidebar"));
  bindFolderTree($("sidebar"));
  renderBottomNav();
}
function renderFolderTree(parentId, depth, perFolder) {
  return folderChildren(parentId).map((f) =>
    '<button class="folderRow' + (state.view === "folder:" + f.id ? " active" : "") + '" data-folder="' + f.id + '" style="padding-left:' + (10 + depth * 16) + 'px">' +
    icon("folder", 17) + '<span class="fname">' + esc(f.name) + "</span>" +
    '<span class="muted" style="font-size:12px">' + (perFolder[f.id] || 0) + "</span>" +
    '<span class="fbtn" data-fact="menu" title="資料夾操作">•••</span></button>' +
    renderFolderTree(f.id, depth + 1, perFolder)).join("");
}
function renderBottomNav() {
  const items = [["inbox", "inbox", "收件箱"], ["all", "all", "全部"], ["folders", "folder", "分類"], ["staging", "staging", "暫存"], ["starred", "star", "星標"], ["trash", "trash", "回收站"]];
  $("bottomNav").innerHTML = items.map(([v, ic, label]) =>
    '<button data-bnav="' + v + '"' + (state.view === v ? ' class="active"' : "") + ">" + icon(ic, 21) + esc(label) + "</button>").join("");
  $("bottomNav").querySelectorAll("[data-bnav]").forEach((b) => b.onclick = () => {
    if (b.dataset.bnav === "folders") openFolderSheet();
    else setView(b.dataset.bnav);
  });
}
function openFolderSheet() {
  const c = counts();
  const m = openModal("<h3>分類與資料夾</h3>" +
    (state.packing
      ? '<div class="sideHead" style="padding-left:0"><span>壓縮中</span></div>' +
        '<button class="folderRow" data-pack-view="1">' + icon("folder", 17) +
        '<span class="fname">' + esc(state.packing.zipName) + '</span>' +
        '<span class="muted" style="font-size:12px">' + state.packing.fileIds.size + "</span></button>"
      : "") +
    '<div class="sideHead" style="padding-left:0"><span>分類（Telegram）</span></div>' +
    '<div class="catTree">' + renderCategoryTree(c) + "</div>" +
    '<div class="sideHead" style="padding-left:0"><span>資料夾</span></div>' +
    (state.folders.size ? '<div class="folderTree">' + renderFolderTree(null, 0, c.perFolder) + "</div>" : '<p class="muted">尚未建立資料夾。</p>') +
    '<div class="actions"><button id="fsNew" title="新增資料夾">新增</button><button class="primary" id="fsClose">關閉</button></div>');
  m.id = "catSheet";
  m.querySelector("#fsClose").onclick = closeModal;
  m.querySelector("#fsNew").onclick = () => { closeModal(); createFolder(null); };
  bindCategoryTree(m);
  bindFolderTree(m);
  const pv = m.querySelector("[data-pack-view]");
  if (pv) pv.onclick = () => { closeModal(); setView("pack"); };
}
function setView(v) {
  state.view = v; state.selected.clear(); state.selectAnchor = null; state.stagingSelected.clear(); state.detailId = null;
  const cat = parseCatView(v);
  if (cat && sourceEnabled(cat.sourceId)) state.uploadTarget = uploadTargetValue(cat.sourceId, cat.topicId);
  renderAll();
}
function viewTitle() {
  if (state.search) return "搜尋結果";
  if (state.view === "pack") return state.packing ? state.packing.zipName : "壓縮中";
  const cat = parseCatView(state.view);
  if (cat) {
    const d = state.dialogs.find((x) => x.id === cat.sourceId);
    const title = cat.sourceId === "me" ? "已儲存訊息" : (d ? d.title : cat.sourceId);
    return categoryPath(title, cat.topicId != null ? topicTitleOf(state.topics[cat.sourceId], cat.topicId) : "");
  }
  if (state.view.startsWith("folder:")) {
    const f = state.folders.get(state.view.slice(7));
    return f ? folderPath(f.id) : "資料夾";
  }
  return { inbox: "智能收件箱", all: "全部檔案", recent: "最近檔案", starred: "星標檔案", trash: "回收站", staging: "暫存區" }[state.view] || "檔案";
}
function visibleFiles() {
  // 已停用分類保留紀錄但隱藏；已清除分類殘留亦隱藏。
  // 智能收件箱／全部／最近／星標／搜尋／資料夾／回收站共用此篩選。
  let list = visibleSourceFiles(state.files.values(), enabledSourceIds(), state.clearedTopics);
  const alive = (f) => !f.trashed && !f.missing;
  if (state.search) {
    list = list.filter((f) => alive(f) && matchSearch(f._search || (refreshSearchText(f), f._search), state.search));
  } else if (state.view === "pack") list = state.packing ? list.filter((f) => state.packing.fileIds.has(f.id)) : [];
  else if (state.view === "trash") list = list.filter((f) => f.trashed || f.missing);
  else if (state.view === "inbox") list = list.filter((f) => alive(f) && !f.folderId);
  else if (state.view === "starred") list = list.filter((f) => alive(f) && f.star);
  else if (state.view.startsWith("folder:")) {
    const fid = state.view.slice(7);
    list = list.filter((f) => alive(f) && f.folderId === fid);
  } else if (parseCatView(state.view)) {
    const cat = parseCatView(state.view);
    list = list.filter((f) => alive(f) && fileInCategory(f, cat));
  } else list = list.filter(alive);
  if (state.filterType !== "all") list = list.filter((f) => f.kind === state.filterType);
  const byName = (a, b) => displayName(a).localeCompare(displayName(b), "zh-Hant");
  const sorters = {
    dateDesc: (a, b) => b.date - a.date, dateAsc: (a, b) => a.date - b.date,
    nameAsc: byName, nameDesc: (a, b) => byName(b, a),
    sizeDesc: (a, b) => (b.size || 0) - (a.size || 0), sizeAsc: (a, b) => (a.size || 0) - (b.size || 0),
  };
  list.sort(sorters[state.sort] || sorters.dateDesc);
  if (state.view === "recent" && !state.search) list = list.slice(0, 100);
  return list;
}
function targetSourceLabel(src) {
  return src.title + (src.isPrivateChat ? "（" + src.kind + "）" : "");
}
function uploadTargetLabel() {
  const target = parseUploadTarget(state.uploadTarget);
  const loc = { kind: "category", sourceId: target.sourceId, topicId: target.topicId };
  const label = locationLabel(loc);
  if (label === "尚未選擇") {
    state.uploadTarget = "me";
    return locationLabel({ kind: "category", sourceId: "me", topicId: null });
  }
  return label;
}
function renderToolbar() {
  if (state.view === "staging" && !state.search) {
    const sum = stagingSummary(state.staging);
    const sel = state.staging.filter((x) => state.stagingSelected.has(x.id));
    const selSum = stagingSummary(sel);
    $("toolbar").innerHTML =
      "<h2>暫存區</h2><span class=\"muted\">" + sum.count + " 個檔案 · " + fmtSize(sum.totalSize) + "</span>" +
      '<span class="spacer"></span>' +
      (sel.length ? '<span class="muted">已選 ' + sel.length + " 個 · " + fmtSize(selSum.totalSize) + "</span>" : "") +
      '<button id="stagingSelectAll">全選</button>' +
      '<button id="stagingAddBtn">' + icon("plus", 15) + " 加入</button>" +
      '<button class="primary" id="stagingUploadBtn"' + (sel.length ? "" : " disabled") + '>' + icon("upload", 16) + " 上載</button>" +
      '<button id="stagingClearBtn"' + (sum.count ? "" : " disabled") + ' style="color:var(--danger)">清除</button>';
    $("stagingAddBtn").onclick = () => $("stagingPicker").click();
    $("stagingUploadBtn").onclick = () => uploadStagingSelected();
    $("stagingClearBtn").onclick = () => clearStagingAll();
    $("stagingSelectAll").onclick = () => {
      if (state.stagingSelected.size === state.staging.length) state.stagingSelected.clear();
      else state.staging.forEach((x) => state.stagingSelected.add(x.id));
      renderToolbar(); renderFiles();
    };
    return;
  }
  const list = visibleFiles();
  const typeOpts = [["all", "全部類型"], ["image", "圖像"], ["video", "影片"], ["audio", "音訊"], ["pdf", "PDF"], ["doc", "文件"], ["archive", "壓縮檔"], ["text", "文字"], ["file", "其他"]]
    .map(([v, l]) => '<option value="' + v + '"' + (state.filterType === v ? " selected" : "") + ">" + l + "</option>").join("");
  $("toolbar").innerHTML =
    "<h2>" + esc(viewTitle()) + '</h2><span class="muted">' + list.length + " 個檔案</span>" +
    '<span class="spacer"></span>' +
    '<select id="filterType" title="類型篩選">' + typeOpts + "</select>" +
    '<select id="sortSel" title="排序">' +
    [["dateDesc", "日期：新至舊"], ["dateAsc", "日期：舊至新"], ["nameAsc", "名稱：A 至 Z"], ["nameDesc", "名稱：Z 至 A"], ["sizeDesc", "大小：大至小"], ["sizeAsc", "大小：小至大"]]
      .map(([v, l]) => '<option value="' + v + '"' + (state.sort === v ? " selected" : "") + ">" + l + "</option>").join("") + "</select>" +
    '<span class="seg"><button id="viewGrid" class="' + (state.viewMode === "grid" ? "active" : "") + '">網格</button>' +
    '<button id="viewList" class="' + (state.viewMode === "list" ? "active" : "") + '">清單</button></span>' +
    (state.view.startsWith("folder:")
      ? '<button id="newSubFolderBtn">' + icon("plus", 15) + " 子資料夾</button>" : "") +
    '<button id="uploadTargetBtn" class="uploadTargetBtn" title="選擇上載位置">' +
    icon("folder", 15) + '<span>上載至：' + esc(uploadTargetLabel()) + "</span>" + icon("chevD", 14) + "</button>" +
    '<button id="syncNowBtn" title="立即增量更新所有已啟用分類"' + (state.indexing ? " disabled" : "") + ">" +
    icon("refresh", 16) + (state.indexing ? " 更新中…" : " 更新") + "</button>" +
    '<button id="multiBtn" class="' + (state.multiSelect ? "primary" : "") + '" title="多選：拖曳框選、Shift+拖拉框選保留舊選取並切換框內檔案（已選收回、未選加入）、Shift+按範圍選取、Ctrl/⌘ 逐個加入或取消；點按檔案開詳情；手機長按檔案入多選後手指滑動掃選，另一手指捲動">' +
    icon("checkSquare", 15) + (state.multiSelect ? " 完成" : " 多選") + "</button>" +
    '<button class="primary" id="uploadBtn">' + icon("upload", 16) + " 上載</button>";
  $("filterType").onchange = (e) => { state.filterType = e.target.value; renderFiles(); renderToolbar(); };
  $("sortSel").onchange = (e) => { state.sort = e.target.value; idb.setMeta("sort", state.sort); renderFiles(); };
  $("viewGrid").onclick = () => { state.viewMode = "grid"; idb.setMeta("viewMode", "grid"); renderToolbar(); renderFiles(); };
  $("viewList").onclick = () => { state.viewMode = "list"; idb.setMeta("viewMode", "list"); renderToolbar(); renderFiles(); };
  $("uploadBtn").onclick = () => $("filePicker").click();
  $("multiBtn").onclick = () => {
    state.multiSelect = !state.multiSelect;
    if (!state.multiSelect) { state.selected.clear(); state.selectAnchor = null; }
    renderToolbar(); renderFiles();
  };
  $("syncNowBtn").onclick = () => runIndex(true, null, { manual: true });
  const targetBtn = $("uploadTargetBtn");
  if (targetBtn) targetBtn.onclick = async () => {
    const cur = parseUploadTarget(state.uploadTarget);
    const loc = await openLocationPicker({
      title: "上載位置", confirmText: "上載至此", immediateRecent: true,
      initial: { kind: "category", sourceId: cur.sourceId, topicId: cur.topicId },
    });
    if (!loc) return;
    state.uploadTarget = uploadTargetValue(loc.sourceId, loc.topicId);
    rememberLocation(loc);
    renderToolbar();
  };
  const sub = $("newSubFolderBtn");
  if (sub) sub.onclick = () => createFolder(state.view.slice(7));
}
function noteLineHtml(f) {
  const np = notePreview(f);
  return np ? '<div class="fmeta fnote" title="' + esc(f.caption) + '">' + esc(np.text) + "</div>" : "";
}
function fileEditability(f) {
  const src = state.sources.find((x) => x.id === f.sourceId);
  const d = state.dialogs.find((x) => x.id === f.sourceId);
  return captionEditability({
    sourceId: f.sourceId, kind: (src && src.kind) || (d && d.kind) || (f.sourceId === "me" ? "saved" : "群組"),
    out: f.out, missing: f.missing,
    creator: (d && d.creator) ?? (src && src.creator),
    canEditMessages: (d && d.canEditMessages) ?? (src && src.canEditMessages),
  });
}
// 本機 entities 轉返 Telegram formattingEntities（編輯備註時回寫，保留未改動嘅連結／格式）
function toTelegramEntities(entities) {
  const cls = {
    text_link: Api.MessageEntityTextUrl, url: Api.MessageEntityUrl, email: Api.MessageEntityEmail,
    bold: Api.MessageEntityBold, italic: Api.MessageEntityItalic, underline: Api.MessageEntityUnderline,
    strike: Api.MessageEntityStrike, code: Api.MessageEntityCode, spoiler: Api.MessageEntitySpoiler,
    blockquote: Api.MessageEntityBlockquote,
  };
  return (entities || []).filter((e) => cls[e.type] || e.type === "pre").map((e) =>
    e.type === "pre"
      ? new Api.MessageEntityPre({ offset: e.offset, length: e.length, language: "" })
      : new cls[e.type](e.type === "text_link"
          ? { offset: e.offset, length: e.length, url: e.url }
          : { offset: e.offset, length: e.length }));
}
async function saveCaption(f, newText, opts) {
  opts = opts || {};
  const entity = state.entities.get(f.sourceId) || "me";
  // 未改動嘅連結／格式保留（offset 平移），改咗文字嘅連結捨棄，以新文字為準
  const newEntities = remapCaptionEntities(f.caption || "", newText, f.captionEntities);
  const res = await attemptCaptionEdit(f, newText, () =>
    state.client.editMessage(entity, { message: f.msgId, text: newText, formattingEntities: toTelegramEntities(newEntities) }), newEntities);
  if (res.ok) {
    f.caption = res.caption;
    f.captionEntities = res.captionEntities;
    await saveFile(f);
    if (!opts.quiet) toast("備註已儲存。");
  } else {
    notifyFailure("儲存備註", displayName(f), res.reason || "未能儲存備註。");
    if (!opts.quiet) toast("未能儲存備註。");
  }
  if (opts.rerender !== false) { renderAll(); refreshDetailModal(f); }
  return res.ok;
}
function fileItemsHtml(list) {
  if (state.viewMode === "grid") {
    return '<div class="grid">' + list.map((f) =>
      '<div class="card' + (state.selected.has(f.id) ? " selected" : "") + (state.detailId === f.id && !state.multiSelect ? " detailActive" : "") + (isCutFile(f) ? " cutMark" : "") + '" data-id="' + esc(f.id) + '">' +
      '<input type="checkbox" class="check" data-check="' + esc(f.id) + '"' + (state.selected.has(f.id) ? " checked" : "") + ">" +
      (f.star ? '<span class="starMark">★</span>' : "") +
      '<div class="thumb" data-thumb="' + esc(f.id) + '">' + kindIcon(f.kind, 44) + "</div>" +
      '<div class="fname">' + esc(displayName(f)) + "</div>" +
      '<div class="fmeta">' + fmtSize(f.size) + " · " + fmtDate(f.date) + "</div>" +
      '<div class="fmeta catPath">' + esc(categoryPath(f.sourceTitle, f.topicTitle)) + "</div>" +
      (state.packing && state.packing.fileIds.has(f.id) ? '<div class="fmeta">壓縮中：' + esc(state.packing.zipName) + "</div>" : "") +
      (f.trashed && f.packExpiresAt ? '<div class="fmeta">' + esc(remainingLifeText(f.packExpiresAt, Date.now())) + "</div>" : "") +
      noteLineHtml(f) +
      (deleteReasonLabel(f) ? '<div class="fmeta"' + (f.missing ? ' style="color:var(--danger)"' : "") + ">" + esc(deleteReasonLabel(f)) + "</div>" : "") +
      (f.tags && f.tags.length ? "<div>" + f.tags.map((t) => '<span class="tagChip">' + esc(t) + "</span>").join("") + "</div>" : "") +
      "</div>").join("") + "</div>";
  } else {
    return '<table class="list"><thead><tr><th style="width:36px"></th><th style="width:60px"></th><th>名稱</th><th>大小</th><th>日期</th><th>分類</th><th>標籤</th></tr></thead><tbody>' +
      list.map((f) =>
        '<tr class="fileRow' + (state.selected.has(f.id) ? " selected" : "") + (state.detailId === f.id && !state.multiSelect ? " detailActive" : "") + (isCutFile(f) ? " cutMark" : "") + '" data-id="' + esc(f.id) + '">' +
        '<td><input type="checkbox" data-check="' + esc(f.id) + '"' + (state.selected.has(f.id) ? " checked" : "") + ' style="width:auto"></td>' +
        '<td><div class="listThumb" data-thumb="' + esc(f.id) + '">' + kindIcon(f.kind, 20) + "</div></td>" +
        "<td>" + (f.star ? '<span style="color:#e8a812">★</span> ' : "") + esc(displayName(f)) +
        (deleteReasonLabel(f) ? ' <span style="font-size:12px' + (f.missing ? ";color:var(--danger)" : "") + '">' + esc(deleteReasonLabel(f)) + "</span>" : "") +
        (state.packing && state.packing.fileIds.has(f.id) ? ' <span class="muted" style="font-size:12px">壓縮中：' + esc(state.packing.zipName) + "</span>" : "") +
        (f.trashed && f.packExpiresAt ? ' <span class="muted" style="font-size:12px">' + esc(remainingLifeText(f.packExpiresAt, Date.now())) + "</span>" : "") +
        noteLineHtml(f) + "</td>" +
        "<td>" + fmtSize(f.size) + "</td><td>" + fmtDate(f.date) + "</td><td>" + esc(categoryPath(f.sourceTitle, f.topicTitle)) + "</td>" +
        "<td>" + (f.tags || []).map((t) => '<span class="tagChip">' + esc(t) + "</span>").join("") + "</td></tr>").join("") +
      "</tbody></table>";
  }
}
function renderFiles() {
  if (state.view === "staging") { renderStagingFiles(); renderBulkBar(); return; }
  const list = visibleFiles();
  const area = $("fileArea");
  if (!list.length) {
    const cat = parseCatView(state.view);
    if (cat && !state.search && !sourceEnabled(cat.sourceId)) {
      const d = state.dialogs.find((x) => x.id === cat.sourceId);
      area.innerHTML = '<div class="empty"><div class="big">此分類尚未啟用</div>' +
        "<div>啟用後會索引「" + esc(d ? d.title : cat.sourceId) + "」的檔案" + (d && d.forum ? "，並讀取其話題作為子分類" : "") + '。</div>' +
        '<div style="margin-top:16px"><button class="primary" id="enableCatBtn">啟用</button></div></div>';
      $("enableCatBtn").onclick = () => toggleSource(cat.sourceId, true);
      renderBulkBar();
      return;
    }
    if (cat && !state.search && sourceEnabled(cat.sourceId)) {
      area.innerHTML = '<div class="empty"><div class="big">' +
        (cat.topicId != null ? "此話題尚無已索引檔案" : "此分類尚無已索引檔案") + "</div>" +
        "<div>如剛在 Telegram 上載，可立即更新索引；話題檔案會按所屬話題歸類。</div>" +
        '<div style="margin-top:16px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
        '<button class="primary" id="emptySyncBtn">更新</button>' +
        (cat.topicId != null ? '<button id="emptyCatBtn" title="查看此分類全部檔案">全部</button>' : "") +
        "</div></div>";
      $("emptySyncBtn").onclick = () => runIndex(true, null, { manual: true });
      const cb = $("emptyCatBtn");
      if (cb) cb.onclick = () => setView(catViewValue(cat.sourceId));
      renderBulkBar();
      return;
    }
    area.innerHTML = '<div class="empty"><div class="big">' +
      (state.search ? "無法找到符合的檔案" : state.view === "trash" ? "回收站目前為空" : "此處尚無檔案") + "</div>" +
      '<div>' + (state.search ? "請嘗試其他關鍵字，或用粵拼、拼音搜尋。" :
        state.view === "inbox" ? "未分類檔案會顯示於此處；可將檔案拖放至視窗上載。" :
        "可按「上載」，或將檔案拖放至視窗。") + "</div></div>";
    renderBulkBar();
    return;
  }
  if (state.view === "trash" && !state.search) {
    const { groups, ungrouped } = groupTrashPacks(list, Date.now());
    const head = (title, sub, packId) =>
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:18px 2px 10px">' +
      "<b>" + esc(title) + '</b><span class="muted">' + esc(sub) + "</span>" +
      (packId
        ? '<span style="flex:1"></span><button data-pack-restore="' + esc(packId) + '">還原</button>' +
          '<button data-pack-purge="' + esc(packId) + '" style="color:var(--danger)">永久刪除</button>'
        : "") + "</div>";
    let html = "";
    for (const g of groups) {
      const sub = g.files.length + " 個檔案 · " +
        (g.expired ? "已到期" : "尚餘 " + g.daysLeft + " 日（" + fmtDate(g.expiresAt) + " 到期）") +
        (g.purgeFailed ? " · 未能刪除，已保留" : "");
      html += head(g.zipName, sub, g.packId) + fileItemsHtml(g.files);
    }
    if (ungrouped.length) {
      html += (groups.length ? head("其他", ungrouped.length + " 個檔案", null) : "") + fileItemsHtml(ungrouped);
    }
    area.innerHTML = html;
    area.querySelectorAll("[data-pack-restore]").forEach((b) => b.onclick = async () => {
      const files = [...state.files.values()].filter((f) => f.packId === b.dataset.packRestore && !f.missing);
      files.forEach((f) => { f.trashed = false; clearPackFields(f); clearDeleteReason(f); });
      await idb.putMany("files", files); state.selected.clear(); renderAll(); toast("已還原。");
    });
    area.querySelectorAll("[data-pack-purge]").forEach((b) => b.onclick = () => {
      const files = [...state.files.values()].filter((f) => f.packId === b.dataset.packPurge);
      purgeFiles(files);
    });
  } else {
    area.innerHTML = fileItemsHtml(list);
  }
  area.querySelectorAll("[data-check]").forEach((cb) => {
    cb.onclick = (e) => {
      e.stopPropagation();
      cb._shiftKey = e.shiftKey;
      cb._additive = e.ctrlKey || e.metaKey;
    };
    cb.onchange = () => {
      const id = cb.dataset.check;
      if (cb._shiftKey && state.selectAnchor && state.selectAnchor !== id) {
        state.selected = applyRangeSelection(state.selected, displayedFileIds(), state.selectAnchor, id, cb._additive);
        enterMultiSelect();
      } else {
        if (cb.checked) state.selected.add(id); else state.selected.delete(id);
        state.selectAnchor = id;
        if (state.selected.size) enterMultiSelect();
      }
      cb._shiftKey = false; cb._additive = false;
      renderFiles();
    };
  });
  area.querySelectorAll("[data-id]").forEach((el) => {
    el.onclick = (e) => handleFileClick(el.dataset.id, e);
    el.ondblclick = (e) => {
      if (!state.multiSelect && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        previewFile(state.files.get(el.dataset.id));
      }
    };
  });
  observeThumbs(area);
  renderBulkBar();
}

/* ---------------- 暫存區 ---------------- */
// 暫存檔案只存本機 IndexedDB（與索引、外殼快取分開），不自動過期；
// 上載成功後即移除該暫存檔案，失敗保留；清除暫存不影響 Telegram 檔案與索引。
async function loadStaging() {
  if (state.tempMode) { state.staging = []; state.stagingSelected.clear(); return; }
  try { state.staging = await stagingList(); }
  catch (e) { state.staging = []; }
  state.stagingSelected = new Set([...state.stagingSelected].filter((id) =>
    state.staging.some((x) => x.id === id)));
  refreshStorageInfo();
}
async function refreshStorageInfo() {
  try {
    if (!navigator.storage) { state.storageInfo = null; return; }
    const [persisted, estimate] = await Promise.all([
      navigator.storage.persisted ? navigator.storage.persisted() : Promise.resolve(false),
      navigator.storage.estimate ? navigator.storage.estimate() : Promise.resolve({}),
    ]);
    state.storageInfo = { persisted: !!persisted, usage: estimate.usage, quota: estimate.quota };
  } catch (e) { state.storageInfo = null; }
  const el = $("storageStatus");
  if (el) el.textContent = storageStatusText(state.storageInfo, fmtSize);
  const el2 = $("setStorageStatus");
  if (el2) el2.textContent = storageStatusText(state.storageInfo, fmtSize);
}
async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
  } catch (e) {}
  refreshStorageInfo();
}
function stagingVisibleItems() {
  if (!state.search) return state.staging;
  const q = state.search.toLowerCase();
  return state.staging.filter((x) =>
    (x.name + " " + (x.title || "") + " " + (x.text || "") + " " + (x.url || "")).toLowerCase().includes(q));
}
function renderStagingFiles() {
  const area = $("fileArea");
  if (state.tempMode) {
    area.innerHTML = '<div class="empty"><div class="big">臨時模式不使用暫存區</div>' +
      "<div>暫存區會將檔案儲存於此裝置，臨時模式只留記憶體。請直接上載檔案。</div></div>";
    return;
  }
  const items = stagingVisibleItems();
  const sum = stagingSummary(state.staging);
  const ios = isIosDevice({ userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints });
  let html = '<div class="stagingHead"><b>本機暫存</b>' +
    '<div class="muted" style="margin-top:4px">' + sum.count + " 個檔案 · 共 " + fmtSize(sum.totalSize) +
    "。暫存檔案只儲存於此裝置，不會自動刪除；上載成功後會移除該暫存檔案。</div>" +
    '<p class="muted" id="storageStatus" style="margin:6px 0 0">' +
    esc(storageStatusText(state.storageInfo, fmtSize)) + "</p>" +
    (ios ? '<p class="muted" style="margin:6px 0 0">iOS 不支援由其他應用程式分享至 PaperHarbour，請在此選擇檔案加入暫存或直接上載。</p>' : "") +
    '<div class="row"><button id="stagingAddBtn2">加入</button>' +
    (sum.count ? '<button id="stagingClearBtn2" style="color:var(--danger)">清除</button>' : "") +
    "</div></div>";
  if (!items.length) {
    html += '<div class="empty"><div class="big">' +
      (state.search ? "無法找到符合的暫存檔案" : "暫存區目前為空") + "</div>" +
      "<div>" + (state.search ? "請嘗試其他關鍵字。" :
        "Android 可在其他應用程式 按分享，選 PaperHarbour，檔案會儲存於此處；亦可按「加入」。") + "</div></div>";
    area.innerHTML = html;
  } else {
    html += items.map((x) => {
      const note = [x.title, x.text, x.url].filter(Boolean).join(" · ");
      return '<div class="stagingRow' + (state.stagingSelected.has(x.id) ? " selected" : "") + '">' +
        '<input type="checkbox" data-staging-check="' + esc(x.id) + '"' +
        (state.stagingSelected.has(x.id) ? " checked" : "") + ' aria-label="選取暫存檔案">' +
        '<div class="sinfo"><div class="sname">' + esc(x.name) + "</div>" +
        '<div class="smeta">' + fmtSize(x.size) + " · " + esc(x.source || "") + " · " + fmtDateTime(x.createdAt) + "</div>" +
        (note ? '<div class="smeta">' + esc(note) + "</div>" : "") + "</div>" +
        (canShareFiles(navigator) ? '<button data-staging-share="' + esc(x.id) + '">' + icon("share", 15) + ' 分享</button>' : "") +
        '<button data-staging-upload="' + esc(x.id) + '">' + icon("upload", 15) + ' 上載</button>' +
        '<button data-staging-del="' + esc(x.id) + '" style="color:var(--danger)">' + icon("trash", 15) + ' 刪除</button>' +
        "</div>";
    }).join("");
    area.innerHTML = html;
  }
  const add2 = $("stagingAddBtn2");
  if (add2) add2.onclick = () => $("stagingPicker").click();
  const clear2 = $("stagingClearBtn2");
  if (clear2) clear2.onclick = () => clearStagingAll();
  area.querySelectorAll("[data-staging-check]").forEach((cb) => {
    cb.onchange = () => {
      if (cb.checked) state.stagingSelected.add(cb.dataset.stagingCheck);
      else state.stagingSelected.delete(cb.dataset.stagingCheck);
      renderToolbar(); renderFiles();
    };
  });
  area.querySelectorAll("[data-staging-del]").forEach((b) => b.onclick = async () => {
    await stagingDeleteMany([b.dataset.stagingDel]).catch((e) =>
      notifyFailure("刪除暫存檔案", "", e && e.message || e));
    await loadStaging(); renderAll(); toast("已刪除暫存檔案。");
  });
  area.querySelectorAll("[data-staging-upload]").forEach((b) => b.onclick = () => {
    state.stagingSelected = new Set([b.dataset.stagingUpload]);
    uploadStagingSelected();
  });
  area.querySelectorAll("[data-staging-share]").forEach((b) => b.onclick = async () => {
    const item = state.staging.find((x) => x.id === b.dataset.stagingShare);
    if (item) shareLocalFiles([stagingItemToFile(item)], item.name);
  });
  refreshStorageInfo();
}
function stagingItemToFile(item) {
  try {
    return new File([item.blob], item.name, { type: item.type || "application/octet-stream", lastModified: item.createdAt || Date.now() });
  } catch (e) {
    const blob = item.blob;
    blob.name = item.name;
    return blob;
  }
}
async function addFilesToStaging(fileList, source) {
  if (state.tempMode) { toast("臨時模式不使用暫存區，請直接上載。"); return; }
  const files = [...(fileList || [])];
  if (!files.length) return;
  try {
    const records = files.map((f) => makeStagingRecord({
      blob: f, name: f.name, type: f.type, size: f.size, source: source || "手動加入",
    }));
    await stagingAddMany(records);
    await loadStaging();
    if (state.view !== "staging") state.view = "staging";
    renderAll();
    toast("已加入暫存區 " + records.length + " 個檔案。");
  } catch (e) {
    notifyFailure("加入暫存區", files.length + " 個檔案", e && e.message || e);
    toast("未能加入暫存區，可能是手機空間不足。");
  }
}
async function clearStagingAll() {
  if (state.tempMode) { toast("臨時模式不使用暫存區。"); return; }
  const sum = stagingSummary(state.staging);
  if (!sum.count) return;
  const ok = await confirmDialog("清除暫存？",
    "將刪除暫存區全部 " + sum.count + " 個檔案（共 " + fmtSize(sum.totalSize) +
    "）。Telegram 上的檔案與索引不受影響。", "清除暫存", true);
  if (!ok) return;
  try {
    await stagingClear();
    state.stagingSelected.clear();
    await loadStaging(); renderAll(); toast("暫存已清除。");
  } catch (e) {
    notifyFailure("清除暫存", "", e && e.message || e);
    toast("未能清除暫存。");
  }
}
async function uploadStagingSelected() {
  const items = state.staging.filter((x) => state.stagingSelected.has(x.id));
  if (!items.length) { toast("請先選取暫存檔案。"); return; }
  const cur = parseUploadTarget(state.uploadTarget);
  const loc = await openLocationPicker({
    title: "上載暫存檔案", confirmText: "上載至此", immediateRecent: true,
    desc: "上載 " + items.length + " 個檔案（上載成功後會移除暫存檔案）",
    initial: { kind: "category", sourceId: cur.sourceId, topicId: cur.topicId },
  });
  if (!loc) return;
  const files = items.map(stagingItemToFile);
  const caption = await uploadCaptionDialog(files);
  if (caption == null) return;
  const target = { sourceId: loc.sourceId, topicId: loc.topicId };
  items.forEach((item, i) => {
    state.uploadQueue.push({
      file: files[i], caption: caption || item.text || item.url || "",
      folderId: null, sourceId: target.sourceId, topicId: target.topicId,
      progress: 0, status: "等待中", cancel: null, stagingId: item.id,
    });
  });
  rememberLocation(loc);
  state.stagingSelected.clear();
  renderQueue(); renderToolbar(); renderFiles();
  pumpUploads();
}

/* ---------------- 系統分享（分享至其他應用程式） ---------------- */
async function shareLocalFiles(files, label) {
  if (!canShareFiles(navigator, files)) {
    notifyFailure("分享", label || "", "此裝置不支援分享此類檔案。");
    toast("此裝置不支援分享此類檔案。");
    return;
  }
  try {
    await navigator.share({ files, title: label || "PaperHarbour" });
  } catch (e) {
    if (e && e.name === "AbortError") return; // 使用者取消，不當失敗
    notifyFailure("分享", label || "", e && e.message || e);
    toast("分享失敗。");
  }
}
async function shareTelegramFiles(files) {
  const alive = (files || []).filter((f) => f && !f.missing);
  if (!alive.length) return;
  const total = alive.reduce((s, f) => s + (f.size || 0), 0);
  if (total > ZIP_PART_MAX_BYTES) {
    await confirmDialog("檔案總量過大",
      "已選檔案共 " + fmtSize(total) + "，超出此裝置可一次分享的上限。請改用批次下載，系統會自動分拆為多個 ZIP 逐個下載。", "知道了");
    return;
  }
  if (total > 500 * 1024 * 1024) {
    const ok = await confirmDialog("檔案較大",
      "已選檔案共 " + fmtSize(total) + "，分享前須先下載至此裝置，並佔用相若記憶體，在手機上可能失敗。是否繼續？", "繼續");
    if (!ok) return;
  }
  const pm = progressModal("準備分享", alive.length + " 個檔案");
  state.downloading++;
  try {
    const out = [];
    let done = 0;
    for (let i = 0; i < alive.length; i++) {
      const f = alive[i];
      if (pm.cancelRef.cancelled) break;
      pm.setLabel("第 " + (i + 1) + " / " + alive.length + " 個：" + displayName(f));
      const blob = await downloadBlob(f, (r) => pm.update(done + r, total), pm.cancelRef);
      out.push(new File([blob], f.name, { type: f.mime || blob.type || "application/octet-stream" }));
      done += f.size || blob.size;
    }
    pm.close();
    if (pm.cancelRef.cancelled) { notifyTaskResult("分享", alive.length + " 個檔案", "已取消。"); return; }
    await shareLocalFiles(out, alive.length === 1 ? displayName(alive[0]) : alive.length + " 個檔案");
  } catch (e) {
    pm.close();
    if (!pm.cancelRef.cancelled) { notifyFailure("分享", alive.length + " 個檔案", friendlyBulkError(e)); toast("分享失敗。"); }
    else notifyTaskResult("分享", alive.length + " 個檔案", "已取消。");
  } finally { state.downloading--; refreshLockTaskStatus(); }
}

function renderBulkBar() {
  const bar = $("bulkBar");
  if (state.view === "staging") { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
  const n = state.selected.size;
  // 已選歸零即退出多選模式（剛進入多選的零選取除外；框選／掃選進行中不中途退出）
  if (shouldExitMultiSelect({ multiSelect: state.multiSelect, prevCount: bulkPrevCount,
      selectedCount: n, gestureActive: selectionGestureActive })) {
    state.multiSelect = false;
    state.selectAnchor = null;
    renderToolbar();
  }
  if (!selectionGestureActive) bulkPrevCount = n;
  document.body.classList.toggle("multiSelect", state.multiSelect);
  // 批次列只在多選且已選至少一個時顯示，不長駐下端
  if (!bulkBarVisible({ multiSelect: state.multiSelect, selectedCount: n, view: state.view })) {
    bar.classList.add("hidden"); bar.innerHTML = ""; return;
  }
  const inTrash = state.view === "trash";
  const selFiles = [...state.selected].map((id) => state.files.get(id)).filter(Boolean);
  const sum = selectionSummary(selFiles);
  bar.classList.remove("hidden");
  bar.innerHTML = "<span style='padding:0 6px'>已選 " + n + " 個 · " + fmtSize(sum.totalSize) + "</span>" +
    '<button data-bulk="selectAll">' + icon("checkSquare", 15) + ' 全選</button>' +
    (n && !inTrash ? '<button class="primary" data-bulk="packUpload">' + icon("archive", 15) + ' 壓縮上載</button><button data-bulk="realMove" title="真實移動至其他分類">' + icon("moveArrows", 15) + ' 移動</button>' : "") +
    (n ? '<button data-bulk="zip">' + icon("archive", 15) + ' ZIP 下載</button><button data-bulk="download">' + icon("download", 15) + ' 下載</button>' : "") +
    (n && !inTrash && canShareFiles(navigator) ? '<button data-bulk="share">' + icon("share", 15) + ' 分享</button>' : "") +
    (n ? (inTrash
      ? '<button data-bulk="restore">' + icon("restore", 15) + ' 還原</button><button data-bulk="purge" style="color:var(--danger)">' + icon("trash", 15) + ' 永久刪除</button>'
      : '<button data-bulk="move" title="歸類至資料夾">' + icon("folder", 15) + ' 歸類</button><button data-bulk="tag">' + icon("tag", 15) + ' 標籤</button><button data-bulk="star">' + icon("star", 15) + ' 星標</button><button data-bulk="trash">' + icon("trash", 15) + ' 回收站</button>') : "") +
    '<button data-bulk="clear" title="取消選取">' + icon("x", 15) + ' 取消</button>';
  bar.querySelectorAll("[data-bulk]").forEach((b) => b.onclick = () => bulkAction(b.dataset.bulk));
}
function renderAll() { renderSidebar(); renderToolbar(); renderFiles(); renderDetail(); }

/* ---------------- 詳情面板 ---------------- */
// 舊索引檔案未儲存 caption entities：開啟詳情時靜默補讀原訊息回填，
// 連結立即變可點；增量更新（最近 200 則）同完整重新掃描亦會回填。
const captionBackfillInFlight = new Set();
async function ensureCaptionEntities(f) {
  if (!needsCaptionBackfill(f) || !state.client || captionBackfillInFlight.has(f.id)) return;
  captionBackfillInFlight.add(f.id);
  const captionAtStart = f.caption;
  try {
    const entity = state.entities.get(f.sourceId) || "me";
    const msgs = await state.client.getMessages(entity, { ids: [f.msgId] });
    const m = msgs && msgs[0];
    if (!m || f.caption !== captionAtStart) return; // 期間使用者已改備註，唔覆蓋
    f.caption = m.message || "";
    f.captionEntities = normalizeCaptionEntities(m.entities, f.caption);
    await saveFile(f);
    renderFiles();
    const ta = document.querySelector("#detailNote");
    const editing = (ta && ta.value.trim() !== captionAtStart.trim()) ||
      (detailDraft && detailDraft.fileId === f.id && detailDraft.note.trim() !== captionAtStart.trim());
    if (!editing && state.detailId === f.id) { renderDetail(); refreshDetailModal(f); }
  } catch (e) { /* 補讀失敗保持純文字，下次開啟再試 */ }
  finally { captionBackfillInFlight.delete(f.id); }
}
function openDetail(id) {
  if (detailDraft && detailDraft.fileId && detailDraft.fileId !== id) {
    const prev = state.files.get(detailDraft.fileId);
    if (prev) saveDetailEdits(prev, { manual: false });
  }
  state.detailId = id;
  document.querySelectorAll("#fileArea [data-id]").forEach((el) =>
    el.classList.toggle("detailActive", el.dataset.id === id && !state.multiSelect));
  const f0 = state.files.get(id);
  if (f0) ensureCaptionEntities(f0);
  renderDetail();
  if (window.innerWidth <= 900) {
    const f = state.files.get(id);
    if (f) showDetailModal(f);
  }
}
function telegramLinkRowHtml(f) {
  if (f.missing) return "";
  const link = fileTelegramLink(f);
  if (!link) return "";
  return '<div class="row detailLinkRow">' +
    (link.url ? '<button data-act="openTg" title="在 Telegram 開啟">TG 開啟</button>' : "") +
    '<button data-act="copyTg" title="複製 Telegram 連結">複製連結</button>' +
    (link.url && link.url.startsWith("http") && canShareText(navigator) ? '<button data-act="shareTg" title="分享 Telegram 連結">分享連結</button>' : "") +
    "</div>" +
    '<p class="detailLinkText" title="' + esc(link.copyText) + '">' + esc(link.copyText) + "</p>";
}
function fileTelegramLink(f) {
  const src = state.sources.find((x) => x.id === f.sourceId);
  const d = state.dialogs.find((x) => x.id === f.sourceId);
  return telegramMessageLink({
    sourceId: f.sourceId,
    username: f.sourceUsername || (d && d.username) || (src && src.username) || "",
    chatId: f.sourceChatId || (d && d.chatId) || (src && src.chatId) || "",
    kind: f.sourceKind || (d && d.kind) || (src && src.kind) || "",
    isPrivateChat: f.sourceIsPrivateChat ?? (d && d.isPrivateChat) ?? (src && src.isPrivateChat),
    isChannel: f.sourceIsChannel ?? (d && d.isChannel) ?? (src && src.isChannel),
    forum: f.sourceForum ?? (d && d.forum) ?? (src && src.forum),
    topicId: f.topicId, msgId: f.msgId,
    meUsername: (state.me && state.me.username) || "", meId: state.accountId,
    dateText: fmtDate(f.date),
  });
}
let detailDraft = null;
function ensureDetailDraft(f) {
  if (!detailDraft || detailDraft.fileId !== f.id) detailDraft = createDetailDraft(f);
  return detailDraft;
}
function detailHtml(f) {
  const draft = ensureDetailDraft(f);
  const folder = f.folderId ? folderPath(f.folderId) : "智能收件箱（未分類）";
  const ed = fileEditability(f);
  const noteLinks = f.caption && f.captionEntities && f.captionEntities.length
    ? '<div class="noteBox" data-note-box>' + captionHtml(f.caption, f.captionEntities) + "</div>"
    : "";
  return '<div class="detailHero"><div class="dthumb" data-thumb="' + esc(f.id) + '">' + kindIcon(f.kind, 64) + "</div></div>" +
    '<div class="detailTitle"><h3>' + esc(displayName(f)) + "</h3>" +
    (f.displayName && f.displayName !== f.name ? '<p class="muted">原檔名：' + esc(f.name) + "</p>" : "") +
    '<p class="detailMeta">' + esc(KIND_LABEL[f.kind]) + " · " + fmtSize(f.size) + " · " + fmtDate(f.date) + "</p></div>" +
    (f.missing
      ? '<p class="detailAlert">' + esc(deleteReasonLabel(f)) + ' · 紀錄保留於回收站。</p>'
      : '<div class="row detailActions detailPrimary"><button class="primary" data-act="preview">' + icon("eye", 16) + ' 預覽</button><button data-act="download">' + icon("download", 16) + ' 下載</button>' +
        (canShareFiles(navigator) ? '<button data-act="share">' + icon("share", 16) + ' 分享</button>' : "") + "</div>") +
    '<div class="row detailActions"><button data-act="star" aria-pressed="' + !!f.star + '" title="' + (f.star ? "取消星標" : "加入星標") + '">' + icon("star", 16) + " 星標" + '</button><button data-act="move" title="歸類至資料夾">' + icon("folder", 16) + ' 歸類</button>' +
    (!f.trashed && !f.missing ? '<button data-act="realMove" title="真實移動至其他分類">' + icon("moveArrows", 16) + ' 移動</button>' : "") +
    '<button class="iconOnly" data-act="menu" title="更多操作" aria-label="更多操作">' + icon("dots", 16) + '</button></div>' +
    telegramLinkRowHtml(f) +
    '<section class="detailSection"><h4>資料</h4><div class="kv">' +
    "<div><span>類型</span><span>" + KIND_LABEL[f.kind] + (f.mime ? "（" + esc(f.mime) + "）" : "") + "</span></div>" +
    "<div><span>大小</span><span>" + fmtSize(f.size) + "</span></div>" +
    "<div><span>日期</span><span>" + fmtDate(f.date) + "</span></div>" +
    "<div><span>分類</span><span>" + esc(categoryPath(f.sourceTitle, f.topicTitle)) + "</span></div>" +
    "<div><span>資料夾</span><span>" + esc(folder) + "</span></div>" +
    (deleteReasonLabel(f) ? "<div><span>狀態</span><span" + (f.missing ? ' style="color:var(--danger)"' : "") + ">" + esc(deleteReasonLabel(f)) + "</span></div>" : "") +
    (f.packId && f.trashed ? "<div><span>包裝</span><span>" + esc(f.packZipName) +
      (f.packExpiresAt ? " · " + remainingLifeText(f.packExpiresAt, Date.now()) + "（" + fmtDate(f.packExpiresAt) + " 到期）" : "") + "</span></div>" : "") +
    "</div></section>" +
    '<section class="detailSection"><h4>編輯</h4>' +
    '<label for="detailNote">備註' + (ed.editable ? '<span class="detailHint">同步至 Telegram</span>' : "") + "</label>" +
    (ed.editable
      ? '<textarea id="detailNote" rows="3" placeholder="輸入備註">' + esc(draft.note) + "</textarea>" + noteLinks
      : (f.caption ? '<div class="noteBox" data-note-box>' + captionHtml(f.caption, f.captionEntities) + "</div>"
          : '<p class="muted detailNoNote">沒有備註。</p>')) +
    '<label for="detailTags">標籤</label><input id="detailTags" value="' + esc(draft.tags) + '" placeholder="以逗號分隔，例如：工作, 2026">' +
    '<label for="detailAlias">別名</label><input id="detailAlias" value="' + esc(draft.alias) + '" placeholder="供搜尋使用，例如譯名">' +
    '<div class="detailSaveBar"><span id="detailSaveStatus" role="status">' + esc(draft.status) + '</span>' +
    '<button class="primary" data-act="saveDetail">' + icon("check", 15) + ' 儲存</button></div></section>';
}
function updateDetailSaveStatus() {
  document.querySelectorAll("#detailSaveStatus").forEach((el) => {
    if (detailDraft) el.textContent = detailDraft.status;
  });
}
function scheduleDetailSave(f, delay) {
  const draft = ensureDetailDraft(f);
  const plan = detailSavePlan(draft, f, fileEditability(f).editable);
  draft.status = plan.dirty ? "尚未儲存" : "已儲存";
  updateDetailSaveStatus();
  clearTimeout(draft.timer);
  if (!plan.dirty) return;
  draft.timer = setTimeout(() => saveDetailEdits(f, { manual: false }), delay == null ? 1200 : delay);
}
async function saveDetailEdits(f, opts) {
  opts = opts || {};
  const draft = ensureDetailDraft(f);
  clearTimeout(draft.timer);
  if (draft.saving) {
    draft.timer = setTimeout(() => saveDetailEdits(f, opts), 350);
    return false;
  }
  const editable = fileEditability(f).editable;
  const plan = detailSavePlan(draft, f, editable);
  if (!plan.dirty) {
    draft.status = "已儲存";
    updateDetailSaveStatus();
    if (opts.manual) toast("沒有需要儲存的修改。");
    return true;
  }
  const snapshot = { note: draft.note, tags: draft.tags, alias: draft.alias };
  draft.saving = true;
  draft.status = "儲存中…";
  updateDetailSaveStatus();
  let ok = true;
  try {
    if (plan.tagsChanged) f.tags = parseTagsInput(snapshot.tags);
    if (plan.aliasChanged) f.alias = snapshot.alias.trim();
    if (plan.tagsChanged || plan.aliasChanged) await saveFile(f);
    if (plan.noteChanged) {
      ok = await saveCaption(f, snapshot.note.trim(), { quiet: true, rerender: false });
    }
  } catch (e) {
    ok = false;
    notifyFailure("儲存詳情", displayName(f), e && e.message || e);
  } finally {
    draft.saving = false;
  }
  const stillDirty = detailSavePlan(draft, f, editable).dirty;
  draft.status = !ok ? "未能儲存" : stillDirty ? "尚未儲存" : "已儲存";
  updateDetailSaveStatus();
  if (ok) {
    document.querySelectorAll("[data-note-box]").forEach((box) => {
      box.innerHTML = captionHtml(f.caption, f.captionEntities);
    });
    renderFiles();
    if (opts.manual) toast("已儲存。");
    if (stillDirty) scheduleDetailSave(f, 500);
  } else if (opts.manual) {
    toast("未能儲存，請查看通知。");
  }
  return ok;
}
function bindDetailActions(root, f) {
  const draft = ensureDetailDraft(f);
  const bindDraftInput = (selector, key) => {
    const input = root.querySelector(selector);
    if (!input) return;
    input.addEventListener("input", () => {
      draft[key] = input.value;
      scheduleDetailSave(f);
    });
    input.addEventListener("blur", () => {
      draft[key] = input.value;
      scheduleDetailSave(f, 0);
    });
  };
  bindDraftInput("#detailNote", "note");
  bindDraftInput("#detailTags", "tags");
  bindDraftInput("#detailAlias", "alias");
  root.querySelectorAll("[data-act]").forEach((b) => b.onclick = async (e) => {
    const act = b.dataset.act;
    if (act === "preview") previewFile(f);
    else if (act === "download") downloadFile(f);
    else if (act === "share") shareTelegramFiles([f]);
    else if (act === "shareTg") {
      const link = fileTelegramLink(f);
      if (link && link.url) {
        try { await navigator.share({ title: displayName(f), url: link.url }); }
        catch (err) { if (!err || err.name !== "AbortError") notifyFailure("分享", displayName(f), err && err.message || err); }
      }
    }
    else if (act === "star") { f.star = !f.star; await saveFile(f); renderAll(); refreshDetailModal(f); }
    else if (act === "move") moveFiles([f]);
    else if (act === "realMove") realMove([f]);
    else if (act === "menu") fileMenu(e, f, { forceSingle: true });
    else if (act === "saveDetail") await saveDetailEdits(f, { manual: true });
    else if (act === "openTg") {
      const link = fileTelegramLink(f);
      if (link && link.url) {
        if (link.url.startsWith("tg://")) location.href = link.url;
        else window.open(link.url, "_blank", "noopener");
      }
    }
    else if (act === "copyTg") {
      const link = fileTelegramLink(f);
      if (link) {
        try { await navigator.clipboard.writeText(link.copyText); }
        catch (err) {
          const ta = document.createElement("textarea");
          ta.value = link.copyText; document.body.appendChild(ta);
          ta.select(); document.execCommand("copy"); ta.remove();
        }
        toast(link.exact ? "已複製連結。" : "已複製訊息資料。");
      }
    }
  });
  observeThumbs(root);
}
function renderDetail() {
  const panel = $("detailPanel");
  const f = state.detailId ? state.files.get(state.detailId) : null;
  if (!f || !fileSourceVisible(f) || window.innerWidth <= 900) {
    panel.classList.add("hidden"); panel.innerHTML = "";
    $("rightResizer").classList.toggle("hidden", panel.classList.contains("hidden"));
    applyLayoutWidths();
    return;
  }
  panel.classList.remove("hidden");
  $("rightResizer").classList.toggle("hidden", panel.classList.contains("hidden"));
  applyLayoutWidths();
  const editing = panel.contains(document.activeElement) &&
    ["detailNote", "detailTags", "detailAlias"].includes(document.activeElement.id) &&
    detailDraft && detailDraft.fileId === f.id;
  if (editing) return;
  panel.innerHTML = detailHtml(f);
  bindDetailActions(panel, f);
}
function showDetailModal(f) {
  const m = openModal('<div class="detail">' + detailHtml(f) + '</div><div class="actions"><button id="dmClose">關閉</button></div>');
  m.id = "detailModal";
  m.style.maxWidth = "560px";
  m.querySelector("#dmClose").onclick = () => {
    saveDetailEdits(f, { manual: false });
    closeModal();
  };
  bindDetailActions(m, f);
}
function refreshDetailModal(f) {
  const m = $("detailModal");
  if (!m) return;
  const editing = m.contains(document.activeElement) &&
    ["detailNote", "detailTags", "detailAlias"].includes(document.activeElement.id) &&
    detailDraft && detailDraft.fileId === f.id;
  if (!editing) showDetailModal(f);
}
async function saveFile(f) {
  refreshSearchText(f);
  await idb.put("files", f);
}
// 小型子選單：電腦貼游標位置、邊界自動翻向；手機分類長按用底部彈出（sheet）。
// 項目一律 SVG 圖示加短文字；按選單以外位置／Esc／捲動／縮放即關閉（sheet 本身可捲動）。
let menuCleanup = null;
function showContextMenu(items, x, y, onPick, opts) {
  opts = opts || {};
  closeMenu();
  const menu = document.createElement("div");
  menu.className = "menuPop" + (opts.sheet ? " sheet" : "");
  menu.id = "menuPop"; menu.setAttribute("role", "menu");
  menu.innerHTML =
    (opts.title ? '<div class="menuTitle">' + esc(opts.title) + "</div>" : "") +
    items.map((it) =>
      '<button type="button" role="menuitem" data-mi="' + esc(it.id) + '"' +
      (it.danger ? ' style="color:var(--danger)"' : "") + (it.disabled ? " disabled" : "") + (it.title ? ' title="' + esc(it.title) + '"' : "") + ">" +
      (it.icon && ICONS[it.icon] ? icon(it.icon, 18) : '<span class="menuIconSpacer"></span>') +
      "<span>" + esc(it.label) + "</span></button>").join("");
  document.body.appendChild(menu);
  if (!opts.sheet) {
    const pos = menuPosition(x == null ? 100 : x, y == null ? 100 : y,
      menu.offsetWidth || 200, menu.offsetHeight || items.length * 42 + 12,
      window.innerWidth, window.innerHeight);
    menu.style.left = pos.left + "px"; menu.style.top = pos.top + "px";
  }
  menu.querySelectorAll("[data-mi]").forEach((b) => b.onclick = () => { closeMenu(); onPick(b.dataset.mi); });
  const onDoc = (e) => { if (!e.target.closest || !e.target.closest("#menuPop")) closeMenu(); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); closeMenu(); } };
  const onScroll = (e) => { if (!e.target.closest || !e.target.closest("#menuPop")) closeMenu(); };
  menuCleanup = () => {
    document.removeEventListener("mousedown", onDoc, true);
    document.removeEventListener("touchstart", onDoc, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", closeMenu);
  };
  setTimeout(() => {
    if (!$("menuPop")) return;
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("touchstart", onDoc, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", closeMenu);
  }, 0);
}
function closeMenu() {
  const m = $("menuPop"); if (m) m.remove();
  if (menuCleanup) { menuCleanup(); menuCleanup = null; }
}
// 檔案動作選單：電腦右擊／詳情「更多」共用同一套動作。
// 多選時撳中已選檔案，動作會套用至全部已選檔案；撳中未選檔案，先改選該檔。
function fileMenu(e, f, opts) {
  opts = opts || {};
  const resolved = resolveFileMenuSelection(state.selected, f.id, opts.forceSingle);
  if (resolved.changed) {
    state.selected = new Set(resolved.ids);
    state.selectAnchor = f.id;
    syncSelectionDom();
    renderBulkBar();
  }
  const files = resolved.ids.map((id) => state.files.get(id)).filter(Boolean);
  if (!files.length) return;
  const batch = files.length > 1;
  const items = fileMenuItems({
    count: files.length,
    trashed: files.every((x) => x.trashed),
    missing: files.every((x) => x.missing),
    canShare: canShareFiles(navigator),
    multiSelect: state.multiSelect,
  });
  showContextMenu(items, e && e.clientX, e && e.clientY, async (act) => {
    if (act === "multi") {
      enterMultiSelect();
      if (!state.selected.has(f.id)) state.selected.add(f.id);
      state.selectAnchor = f.id;
      syncSelectionDom();
      renderBulkBar();
      toast("已進入多選，滑動可掃選檔案。");
    }
    else if (act === "preview") previewFile(f);
    else if (act === "download") { if (batch) downloadMany(files, "each"); else downloadFile(f); }
    else if (act === "zip") downloadZip(files);
    else if (act === "share") shareTelegramFiles(files);
    else if (act === "rename") renameFile(f);
    else if (act === "alias") {
      const v = await promptDialog("別名", "別名（供搜尋使用，例如譯名）", f.alias || "");
      if (v != null) { f.alias = v; await saveFile(f); renderAll(); refreshDetailModal(f); }
    } else if (act === "move") moveFiles(files);
    else if (act === "realMove") realMove(files);
    else if (act === "tag") {
      const v = await promptDialog("標籤", "標籤（以逗號分隔）", "");
      if (!v) return;
      const tags = v.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
      for (const x of files) { x.tags = [...new Set([...(x.tags || []), ...tags])]; refreshSearchText(x); }
      await idb.putMany("files", files); renderAll(); toast("標籤已加入。");
    } else if (act === "star") {
      const target = !files.every((x) => x.star);
      files.forEach((x) => x.star = target);
      await idb.putMany("files", files); renderAll();
    } else if (act === "trash") {
      files.forEach((x) => markManualTrash(x));
      await idb.putMany("files", files);
      state.selected.clear(); state.detailId = null; closeModal(); renderAll();
      toast(batch ? "已移至回收站 " + files.length + " 個檔案。" : "已移至回收站。");
    } else if (act === "restore") {
      const restorable = files.filter((x) => !x.missing);
      if (!restorable.length) { toast("此檔案已在 Telegram 刪除，無法還原。"); return; }
      restorable.forEach((x) => { x.trashed = false; clearPackFields(x); clearDeleteReason(x); });
      await idb.putMany("files", restorable);
      state.selected.clear(); state.detailId = null; closeModal(); renderAll();
      toast(restorable.length < files.length
        ? "已還原 " + restorable.length + " 個；Telegram 已刪除的紀錄無法還原。"
        : "已還原。");
    }
    else if (act === "purge" || act === "purgeRecord") purgeFiles(files);
  }, {
    sheet: !!opts.sheet,
    title: batch ? "已選 " + files.length + " 個檔案"
      : displayName(f) + (deleteReasonLabel(f) ? " · " + deleteReasonLabel(f) : ""),
  });
}

/* ---------------- 資料夾操作 ---------------- */
async function createFolder(parentId) {
  const name = await promptDialog("新增資料夾", "資料夾名稱", "", { okText: "建立" });
  if (!name) return;
  const folder = { id: uid(), name, parentId: parentId || null, created: Date.now(), accountId: state.accountId };
  state.folders.set(folder.id, folder);
  await idb.put("folders", folder);
  renderSidebar();
  toast("資料夾「" + name + "」已建立。");
}
async function folderAction(act, folderId, e) {
  const folder = state.folders.get(folderId);
  if (!folder) return;
  showContextMenu([
    { id: "sub", label: "子資料夾", icon: "plus" }, { id: "rename", label: "改名", icon: "pencil" },
    { id: "move", label: "移動", icon: "folder" }, { id: "delete", label: "刪除", icon: "trash", danger: true },
  ], e && e.clientX, e && e.clientY, async (a) => {
    if (a === "sub") createFolder(folderId);
    else if (a === "rename") {
      const v = await promptDialog("資料夾改名", "新名稱", folder.name);
      if (v) { folder.name = v; await idb.put("folders", folder); renderAll(); }
    } else if (a === "move") {
      const loc = await openLocationPicker({
        title: "移動資料夾", kind: "folder", confirmText: "移動至此", immediateRecent: true,
        rootLabel: "最上層", excludeFolderId: folderId,
        initial: { kind: "folder", folderId: folder.parentId || null },
      });
      if (loc) {
        folder.parentId = loc.folderId || null;
        await idb.put("folders", folder);
        rememberLocation(loc);
        renderAll();
      }
    } else if (a === "delete") {
      const ok = await confirmDialog("刪除資料夾「" + folder.name + "」？",
        "資料夾內的檔案會返回智能收件箱，子資料夾會移至上一層。Telegram 上的檔案不受影響。", "刪除", true);
      if (!ok) return;
      const changed = [];
      for (const f of state.files.values()) if (f.folderId === folderId) { f.folderId = null; changed.push(f); }
      await idb.putMany("files", changed);
      for (const sub of folderChildren(folderId)) { sub.parentId = folder.parentId; await idb.put("folders", sub); }
      state.folders.delete(folderId);
      await idb.del("folders", folderId);
      if (state.view === "folder:" + folderId) state.view = "inbox";
      renderAll();
      toast("資料夾已刪除。");
    }
  });
}
async function moveFiles(files) {
  const loc = await openLocationPicker({
    title: "歸類", kind: "folder", confirmText: "歸類至此", immediateRecent: true,
    initial: { kind: "folder", folderId: files[0].folderId || null },
  });
  if (!loc) return;
  for (const f of files) f.folderId = loc.folderId || null;
  await idb.putMany("files", files);
  rememberLocation(loc);
  state.selected.clear();
  renderAll();
  toast("已移動 " + files.length + " 個檔案。");
}
// 永久刪除核心：真刪 Telegram 原訊息；刪唔到保留紀錄並標示，唔扮刪咗。
// 回傳 { deleted: [file], failed: [file], failedDetails: [{file,error}] }
async function purgeFilesInternal(files, reason) {
  const deleted = [], failed = [], failedDetails = [];
  const bySource = {};
  for (const f of files) {
    if (f.missing) {
      state.files.delete(f.id); state.selected.delete(f.id);
      await idb.del("files", f.id); deleted.push(f); continue;
    }
    (bySource[f.sourceId] = bySource[f.sourceId] || []).push(f);
  }
  for (const [sourceId, list] of Object.entries(bySource)) {
    const entity = state.entities.get(sourceId);
    const tryDelete = async (batch) => {
      if (!entity || !state.client) throw new Error("無法找到來源");
      await state.client.deleteMessages(entity, batch.map((f) => f.msgId), { revoke: true });
    };
    try {
      await tryDelete(list);
      for (const f of list) {
        // 保留紀錄於回收站並標明原因（手動刪除／壓縮到期刪除），可再移除紀錄
        clearPackFields(f); markDeletedRecord(f, reason || "manual");
        state.selected.delete(f.id);
        await idb.put("files", f); deleted.push(f);
      }
    } catch (e) {
      // 整批失敗且數量不多時逐個試，隔離個別壞訊息；其餘標示保留
      if (list.length > 1 && list.length <= 20) {
        for (const f of list) {
          try {
            await tryDelete([f]);
            clearPackFields(f); markDeletedRecord(f, reason || "manual");
            state.selected.delete(f.id);
            await idb.put("files", f); deleted.push(f);
          } catch (err) {
            f.packPurgeFailed = true; failed.push(f);
            failedDetails.push({ file: f, error: err && err.message || err });
          }
        }
      } else {
        for (const f of list) {
          f.packPurgeFailed = true; failed.push(f);
          failedDetails.push({ file: f, error: e && e.message || e });
        }
      }
      if (failed.length) await idb.putMany("files", failed).catch(() => {});
    }
  }
  return { deleted, failed, failedDetails };
}
async function purgeFiles(files) {
  const missingOnly = files.every((f) => f.missing);
  const ok = await confirmDialog("永久刪除 " + files.length + " 個檔案？",
    missingOnly ? "這些檔案的訊息已在 Telegram 刪除，只會移除本機紀錄與整理資料，此操作無法復原。"
      : "將刪除 Telegram 原訊息，紀錄保留於回收站並標示「手動刪除」，可再移除紀錄。此操作無法復原。", "永久刪除", true);
  if (!ok) return;
  const { deleted, failed, failedDetails } = await purgeFilesInternal(files, "manual");
  state.detailId = null; closeModal();
  renderAll();
  for (const x of failedDetails) notifyFailure("永久刪除", displayName(x.file),
    "未能刪除，已保留" + (x.error ? "（" + x.error + "）" : "") + "。");
  if (failed.length) toast("已刪除 " + deleted.length + " 個，" + failed.length + " 個未能刪除，已保留。");
  else toast("已永久刪除。");
}
// 回收站 ZIP 包裝滿 30 日自動永久刪除。
// 純 Pages 無後端：只在開頁／解鎖／手動或定時更新／回到前景時檢查；
// 頁面完全關閉期間不會刪除，重新開啟後才執行。失敗保留紀錄，下次檢查再試（節流 30 分鐘）。
async function checkPackExpiry() {
  if (!state.client || state.locked || state.packExpiryChecking || state.packing || state.uploading || state.moving) return;
  const now = Date.now();
  if (now - state.lastPackExpiryCheckAt < 30 * 60 * 1000) return;
  const expired = expiredPackFiles(state.files.values(), now);
  state.lastPackExpiryCheckAt = now;
  if (!expired.length) return;
  state.packExpiryChecking = true;
  try {
    const { deleted, failed, failedDetails } = await purgeFilesInternal(expired, "packExpired");
    if (deleted.length) toast("回收站到期檔案已永久刪除 " + deleted.length + " 個。");
    for (const x of failedDetails) notifyFailure("回收站到期刪除", displayName(x.file),
      "未能刪除，已保留，下次檢查再試" + (x.error ? "（" + x.error + "）" : "") + "。");
    if (!deleted.length && failed.length) toast("有到期檔案未能刪除，已保留。");
    renderAll();
  } finally {
    state.packExpiryChecking = false;
  }
}
async function bulkAction(act) {
  const files = [...state.selected].map((id) => state.files.get(id)).filter(Boolean);
  if (act === "selectAll") { visibleFiles().forEach((f) => state.selected.add(f.id)); renderFiles(); return; }
  if (act === "selectNone" || act === "clear") { state.selected.clear(); renderFiles(); return; }
  if (!files.length) return;
  if (act === "packUpload") packAndUpload(files);
  else if (act === "realMove") realMove(files);
  else if (act === "zip") downloadZip(files);
  else if (act === "download") downloadMany(files, "each");
  else if (act === "share") shareTelegramFiles(files);
  else if (act === "move") moveFiles(files);
  else if (act === "star") {
    const target = !files.every((f) => f.star);
    files.forEach((f) => f.star = target);
    await idb.putMany("files", files); renderAll();
  } else if (act === "tag") {
    const v = await promptDialog("加標籤", "標籤（以逗號分隔）", "");
    if (!v) return;
    const tags = v.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    for (const f of files) { f.tags = [...new Set([...(f.tags || []), ...tags])]; refreshSearchText(f); }
    await idb.putMany("files", files); renderAll(); toast("標籤已加入。");
  } else if (act === "trash") {
    files.forEach((f) => markManualTrash(f));
    await idb.putMany("files", files); state.selected.clear(); renderAll(); toast("已移至回收站。");
  } else if (act === "restore") {
    const restorable = files.filter((f) => !f.missing);
    restorable.forEach((f) => { f.trashed = false; clearPackFields(f); clearDeleteReason(f); });
    await idb.putMany("files", restorable); state.selected.clear(); renderAll();
    toast(restorable.length < files.length
      ? "已還原 " + restorable.length + " 個；Telegram 已刪除的紀錄無法還原。"
      : "已還原。");
  } else if (act === "purge") purgeFiles(files);
}

/* ---------------- 縮圖 ---------------- */
let thumbObserver = null;
// 縮圖分桶：清單細圖 / 網格 / 詳情大圖，各自按顯示尺寸×DPR 揀足夠像素
function thumbBucket(el) {
  if (el.classList.contains("dthumb")) return { key: "detail", css: el.clientWidth || 264, cap: 900 };
  if (el.classList.contains("listThumb")) return { key: "list", css: 48, cap: 192 };
  return { key: "grid", css: el.clientWidth || 180, cap: 640 };
}
const thumbCacheKey = (f, bucketKey) => f.id + "@" + bucketKey;

/* ---------------- HEIC/HEIF 解碼 ---------------- */
// 已解碼 JPEG 快取（檔案 id -> {blob,url}），預覽與縮圖共用，上限 12 張。
const heicDecodedCache = new Map();
function cacheHeicDecoded(f, blob) {
  const old = heicDecodedCache.get(f.id);
  if (old) URL.revokeObjectURL(old.url);
  const entry = { blob, url: URL.createObjectURL(blob) };
  heicDecodedCache.delete(f.id);
  heicDecodedCache.set(f.id, entry);
  while (heicDecodedCache.size > 12) {
    const k = heicDecodedCache.keys().next().value;
    URL.revokeObjectURL(heicDecodedCache.get(k).url);
    heicDecodedCache.delete(k);
  }
  return entry;
}
// 瀏覽器原生解碼探測（Safari 在支援裝置上可直接顯示 HEIC）。
let heicNativeSupport = null;
function probeNativeHeic(blob) {
  if (heicNativeSupport != null) return Promise.resolve(heicNativeSupport);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    let done = false;
    const finish = (ok) => {
      if (done) return; done = true;
      heicNativeSupport = ok;
      URL.revokeObjectURL(url);
      resolve(ok);
    };
    img.onload = () => finish(img.naturalWidth > 0);
    img.onerror = () => finish(false);
    setTimeout(() => finish(false), 4000);
    img.src = url;
  });
}
// 解碼器獨立檔案，首次需要時才下載（約 800 KB 壓縮後），之後由瀏覽器／PWA 快取。
let heicConverterPromise = null;
function loadHeicConverter() {
  if (window.HeicTo) return Promise.resolve(window.HeicTo);
  if (!heicConverterPromise) {
    heicConverterPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "heic-to.js?v=" + VERSION;
      script.onload = () => window.HeicTo ? resolve(window.HeicTo) : reject(new Error("HEIC 解碼器載入失敗。"));
      script.onerror = () => { heicConverterPromise = null; reject(new Error("HEIC 解碼器下載失敗，請檢查網絡後再試。")); };
      document.head.appendChild(script);
    });
  }
  return heicConverterPromise;
}
async function decodeHeicForFile(f, blob) {
  const cached = heicDecodedCache.get(f.id);
  if (cached) return cached;
  const { blob: out } = await decodeHeicBlob(blob, {
    nativeProbe: probeNativeHeic,
    loadConverter: loadHeicConverter,
  });
  return cacheHeicDecoded(f, out);
}
function observeThumbs(root) {
  if (!thumbObserver) {
    thumbObserver = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) {
        thumbObserver.unobserve(en.target);
        queueThumb(en.target);
      }
    }, { rootMargin: "200px" });
  }
  root.querySelectorAll("[data-thumb]").forEach((el) => {
    const f = state.files.get(el.dataset.thumb);
    if (!f) return;
    const decoded = heicDecodedCache.get(f.id);
    if (decoded) { setThumb(el, decoded.url); return; }
    if (!f.hasThumb && !shouldUseOriginalAsThumb(f.kind, f.size, f.hasThumb) &&
        !(isHeicFile(f.name, f.mime) && shouldDecodeHeicThumb({ bucket: thumbBucket(el).key, size: f.size, hasThumb: f.hasThumb }))) return;
    const key = thumbCacheKey(f, thumbBucket(el).key);
    if (state.thumbCache.has(key)) { setThumb(el, state.thumbCache.get(key)); return; }
    // 已有較大桶快取可直接用，唔使再下載
    for (const bigger of ["detail", "grid", "list"]) {
      const bk = thumbCacheKey(f, bigger);
      if (state.thumbCache.has(bk)) { setThumb(el, state.thumbCache.get(bk)); return; }
    }
    thumbObserver.observe(el);
  });
}
function setThumb(el, url) {
  if (url) el.innerHTML = '<img src="' + url + '" alt="">';
}
function queueThumb(el) {
  state.thumbQueue.push(el);
  pumpThumbs();
}
async function pumpThumbs() {
  if (state.thumbActive >= 3 || !state.thumbQueue.length) return;
  const el = state.thumbQueue.shift();
  const f = state.files.get(el.dataset.thumb);
  if (!f) return pumpThumbs();
  const bucket = thumbBucket(el);
  const key = thumbCacheKey(f, bucket.key);
  if (state.thumbCache.has(key)) { setThumb(el, state.thumbCache.get(key)); return pumpThumbs(); }
  state.thumbActive++;
  try {
    const msg = await fetchMessage(f);
    if (msg) {
      const media = msg.media || {};
      const sizes = (media.document && media.document.thumbs) ||
        (media.photo && [...(media.photo.sizes || []), ...(media.photo.videoSizes || [])]) || [];
      const target = thumbTargetPx(bucket.css, window.devicePixelRatio, bucket.cap);
      const picked = pickThumbSize(sizes, target);
      let buf = null, mime = "image/jpeg";
      if (picked) {
        buf = await state.client.downloadMedia(msg, { thumb: picked });
      } else if (shouldUseOriginalAsThumb(f.kind, f.size, f.hasThumb) ||
          (isHeicFile(f.name, f.mime) && shouldDecodeHeicThumb({ bucket: bucket.key, size: f.size, hasThumb: f.hasThumb }))) {
        // 無縮圖的小型圖像檔案：下載原圖作縮圖（網格已限 2 MB 內；
        // HEIC 詳情頁上限 20 MB，先解碼為 JPEG 才顯示）
        const blob = await downloadBlob(f);
        if (isHeicFile(f.name, f.mime)) {
          const entry = await decodeHeicForFile(f, blob);
          state.thumbCache.set(key, entry.url);
          document.querySelectorAll('[data-thumb="' + CSS.escape(f.id) + '"]').forEach((e2) => setThumb(e2, entry.url));
          buf = null;
        } else {
          buf = new Uint8Array(await blob.arrayBuffer());
          mime = f.mime || "image/jpeg";
        }
      }
      if (buf && buf.length) {
        const url = URL.createObjectURL(new Blob([new Uint8Array(buf)], { type: mime }));
        state.thumbCache.set(key, url);
        document.querySelectorAll('[data-thumb="' + CSS.escape(f.id) + '"]').forEach((e2) => {
          if (thumbBucket(e2).key === bucket.key || bucket.key === "detail") setThumb(e2, url);
        });
      }
    }
  } catch (e) { /* 縮圖失敗保留圖示 */ }
  state.thumbActive--;
  pumpThumbs();
}
async function fetchMessage(f) {
  const entity = state.entities.get(f.sourceId);
  if (!entity) throw new Error("無法找到來源「" + f.sourceTitle + "」，請重新整理索引。");
  const msgs = await state.client.getMessages(entity, { ids: [f.msgId] });
  const msg = msgs && msgs[0];
  if (!msg || !msg.media) throw new Error("檔案訊息不存在，可能已被刪除。");
  return msg;
}

/* ---------------- 下載 / 預覽 ---------------- */
async function downloadBlob(f, onProgress, cancelRef, knownMsg) {
  const msg = knownMsg || await fetchMessage(f);
  const parts = [];
  let received = 0;
  for await (const chunk of state.client.iterDownload(msg, { requestSize: 512 * 1024 })) {
    if (cancelRef && cancelRef.cancelled) throw new Error("已取消");
    const bytes = new Uint8Array(chunk);
    parts.push(bytes);
    received += bytes.length;
    if (onProgress) onProgress(received, f.size || received);
  }
  return new Blob(parts, { type: f.mime || "application/octet-stream" });
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function progressModal(title, name) {
  const m = openModal("<h3>" + esc(title) + '</h3><p class="muted" id="pmName" style="word-break:break-all">' + esc(name) + "</p>" +
    '<div class="progressWrap"><div class="progressBar" id="pmBar"></div></div>' +
    '<p class="muted" id="pmText">準備中…</p>' +
    '<div class="actions"><button id="pmCancel">取消</button></div>');
  const cancelRef = { cancelled: false };
  m.querySelector("#pmCancel").onclick = () => { cancelRef.cancelled = true; };
  return {
    cancelRef,
    setLabel(t) { const el = $("pmName"); if (el) el.textContent = t; },
    update(received, total) {
      const pct = total ? Math.min(100, Math.round(received / total * 100)) : 0;
      const bar = $("pmBar"), txt = $("pmText");
      if (bar) bar.style.width = pct + "%";
      if (txt) txt.textContent = fmtSize(received) + " / " + fmtSize(total) + "（" + pct + "%）";
    },
    close: closeModal,
  };
}
async function downloadFile(f) {
  if (f.size > 500 * 1024 * 1024) {
    const ok = await confirmDialog("檔案較大", "此檔案為 " + fmtSize(f.size) + "，下載時須佔用相若的瀏覽器記憶體，在手機上可能失敗。是否繼續下載？", "繼續下載");
    if (!ok) return;
  }
  const pm = progressModal("下載中", displayName(f));
  state.downloading++;
  try {
    const blob = await downloadBlob(f, pm.update, pm.cancelRef);
    pm.close();
    saveBlob(blob, f.name);
    notifyTaskResult("下載", displayName(f), "已完成。");
    toast("下載完成。");
  } catch (e) {
    pm.close();
    if (!pm.cancelRef.cancelled) { notifyFailure("下載", displayName(f), e && e.message || e); toast("下載失敗。"); }
    else notifyTaskResult("下載", displayName(f), "已取消。");
  } finally { state.downloading--; refreshLockTaskStatus(); }
}
async function downloadZip(files) { return downloadMany(files, "zip"); }
async function downloadMany(files, forceMode) {
  if (files.length === 1) return downloadFile(files[0]);
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  let mode = forceMode;
  if (!mode) {
    mode = await selectDialog("批次下載 " + files.length + " 個檔案（共 " + fmtSize(total) + "）",
      zipMemoryWarning(total) ? "總大小較大，壓縮為 ZIP 須佔用大量記憶體，建議分批或逐個下載。" : "下載方式",
      [{ value: "zip", label: "壓縮為 ZIP 下載" }, { value: "each", label: "逐個下載" }], zipMemoryWarning(total) ? "each" : "zip");
    if (!mode) return;
  } else if (mode === "zip" && zipMemoryWarning(total)) {
    const partsPreview = planZipParts(files);
    const zipCount = partsPreview.filter((x) => x.kind === "zip").length;
    const singleCount = partsPreview.length - zipCount;
    const ok = await confirmDialog("檔案總量較大",
      "已選檔案共 " + fmtSize(total) + "，將自動分拆為 " + zipCount + " 個 ZIP" +
      (singleCount ? "，另有 " + singleCount + " 個較大檔案直接逐個下載" : "") +
      "，逐個生成及下載。壓縮須佔用大量瀏覽器記憶體，在手機上可能失敗。是否繼續？", "繼續下載");
    if (!ok) return;
  }
  const pm = progressModal("批次下載中", files.length + " 個檔案");
  state.downloading++;
  try {
    if (mode === "each") {
      let done = 0;
      for (let idx = 0; idx < files.length; idx++) {
        const f = files[idx];
        if (pm.cancelRef.cancelled) break;
        pm.setLabel("第 " + (idx + 1) + " / " + files.length + " 個：" + displayName(f));
        const blob = await downloadBlob(f, (r, t) => pm.update(done + r, total), pm.cancelRef);
        saveBlob(blob, f.name);
        done += f.size || blob.size;
        await new Promise((r) => setTimeout(r, 400));
      }
    } else {
      // 按已知大小預先分組：每個 ZIP 約 1.5 GB 以下，逐個生成、逐個下載、
      // 釋放記憶體才處理下一批；超大單檔直接逐檔下載，不令成批失敗。
      const parts = planZipParts(files);
      const zipTotal = parts.filter((x) => x.kind === "zip").length;
      const baseName = "PaperHarbour-" + fmtDate(Date.now()) + ".zip";
      const failures = [];
      let done = 0, zipIndex = 0, fileIndex = 0;
      for (let pi = 0; pi < parts.length; pi++) {
        if (pm.cancelRef.cancelled) break;
        const part = parts[pi];
        const partLabel = part.kind === "zip"
          ? "第 " + (zipIndex + 1) + " / " + zipTotal + " 個 ZIP"
          : "直接下載較大檔案";
        try {
          if (part.kind === "single") {
            const f = part.files[0];
            fileIndex++;
            pm.setLabel(partLabel + " · 第 " + fileIndex + " / " + files.length + " 個：" + displayName(f));
            const blob = await downloadBlob(f, (r) => pm.update(done + r, total), pm.cancelRef);
            saveBlob(blob, f.name);
            done += f.size || blob.size;
          } else {
            let entries = {};
            const names = dedupeNames(part.files.map((f) => f.name));
            for (let idx = 0; idx < part.files.length; idx++) {
              const f = part.files[idx];
              if (pm.cancelRef.cancelled) break;
              fileIndex++;
              pm.setLabel(partLabel + " · 第 " + fileIndex + " / " + files.length + " 個：" + displayName(f));
              const blob = await downloadBlob(f, (r) => pm.update(done + r, total), pm.cancelRef);
              entries[names[idx]] = new Uint8Array(await blob.arrayBuffer());
              done += f.size || blob.size;
            }
            if (!pm.cancelRef.cancelled) {
              pm.setLabel(partLabel + "：壓縮中…");
              let zipped = await new Promise((res, rej) =>
                zip(entries, { level: 0 }, (err, data) => err ? rej(err) : res(data)));
              entries = null;
              saveBlob(new Blob([zipped], { type: "application/zip" }),
                zipPartName(baseName, zipIndex, zipTotal));
              zipped = null;
            }
            zipIndex++;
          }
        } catch (e) {
          if (pm.cancelRef.cancelled) break;
          const label = part.kind === "zip"
            ? zipPartName(baseName, zipIndex, zipTotal)
            : displayName(part.files[0]);
          failures.push(label);
          notifyFailure("批次下載", label, friendlyBulkError(e));
          if (part.kind === "zip") zipIndex++;
          // 此批失敗不影響其餘批次，繼續處理下一批。
        }
        if (pi < parts.length - 1 && !pm.cancelRef.cancelled) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      if (failures.length && !pm.cancelRef.cancelled) {
        pm.close();
        toast("有 " + failures.length + " 批下載失敗，其餘已完成。詳情見通知。");
        return;
      }
    }
    pm.close();
    if (!pm.cancelRef.cancelled) { notifyTaskResult("批次下載", files.length + " 個檔案", "已完成。"); toast("批次下載完成。"); }
    else notifyTaskResult("批次下載", files.length + " 個檔案", "已取消。");
  } catch (e) {
    pm.close();
    if (!pm.cancelRef.cancelled) { notifyFailure("批次下載", files.length + " 個檔案", friendlyBulkError(e)); toast("下載失敗。"); }
  } finally { state.downloading--; refreshLockTaskStatus(); }
}

/* ---------------- 壓縮並上載 ---------------- */
function packUploadDialog(files, total) {
  const limit = telegramUploadLimit(!!(state.me && state.me.premium));
  return new Promise((resolve) => {
    const m = openModal("<h3>壓縮並上載</h3>" +
      '<p class="muted">' + files.length + " 個檔案 · 共 " + fmtSize(total) + "</p>" +
      (zipMemoryWarning(total) ? '<p class="muted">總量較大，壓縮須佔用大量瀏覽器記憶體，在手機上可能失敗，建議分批。</p>' : "") +
      (total >= limit ? '<p class="err">檔案總量超過 Telegram 單檔上限（' + fmtSize(limit) + "），無法壓縮上載，請分批。</p>"
        : total > ZIP_PART_MAX_BYTES ? '<p class="err">檔案總量過大，超出瀏覽器可壓縮的上限，無法壓縮上載，請分批。</p>' : "") +
      '<label>ZIP 名稱</label><input id="pkName" value="' + esc(defaultZipName(fmtDate(Date.now()))) + '" autocomplete="off">' +
      '<label>上載位置</label><div id="pkLocation"></div>' +
      '<div class="locChosen"><span>已選</span><b id="pkChosen">尚未選擇</b></div>' +
      '<p class="muted">上載成功後，原檔案移至回收站，30 日後永久刪除。</p>' +
      '<p class="err" id="pkErr"></p>' +
      '<div class="actions"><button id="pkCancel">取消</button><button class="primary" id="pkOk">壓縮上載</button></div>');
    const picker = mountLocationPicker(m.querySelector("#pkLocation"), {
      onChange: (loc) => { m.querySelector("#pkChosen").textContent = locationLabel(loc); },
    });
    const done = (v) => { closeModal(); resolve(v); };
    m.querySelector("#pkCancel").onclick = () => done(null);
    m.querySelector("#pkOk").onclick = () => {
      const zipName = normalizeZipName(m.querySelector("#pkName").value);
      const target = picker.current
        ? { sourceId: picker.current.sourceId, topicId: picker.current.topicId } : null;
      const v = validatePack({ count: files.length, totalSize: total, zipName, target, limit, maxZipBytes: ZIP_PART_MAX_BYTES });
      if (!v.ok) { m.querySelector("#pkErr").textContent = v.errors[0]; return; }
      done({ zipName, target });
    };
    const nameInput = m.querySelector("#pkName");
    nameInput.focus(); nameInput.select();
  });
}
function showPackPanel(zipName) {
  hidePackPanel();
  const el = document.createElement("div");
  el.id = "packPanel";
  el.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:84px;z-index:80;width:min(440px,92vw);background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);border-radius:14px;padding:14px 16px";
  el.innerHTML = "<b>" + esc(zipName) + '</b><p class="muted" id="pkText" style="margin:6px 0">準備中…</p>' +
    '<div class="progressWrap"><div class="progressBar" id="pkBar"></div></div>' +
    '<div style="text-align:right;margin-top:10px"><button id="pkCancelBtn">取消</button></div>';
  document.body.appendChild(el);
  return el;
}
function updatePackPanel(text, pct) {
  const t = $("pkText"), b = $("pkBar");
  if (t) t.textContent = text;
  if (b && pct != null) b.style.width = Math.min(100, Math.max(0, Math.round(pct))) + "%";
}
function hidePackPanel() { const el = $("packPanel"); if (el) el.remove(); }

async function packAndUpload(files) {
  if (state.packing) { toast("壓縮進行中。"); return; }
  if (state.uploading || state.indexing || state.moving) { toast("請稍候，目前有工作進行中。"); return; }
  const alive = files.filter((f) => !f.trashed && !f.missing);
  if (!alive.length || alive.length !== files.length) { toast("只能壓縮未刪除的檔案。"); return; }
  const total = alive.reduce((sum, f) => sum + (f.size || 0), 0);
  const choice = await packUploadDialog(alive, total);
  if (!choice) return;
  const { zipName, target } = choice;
  if (target.sourceId !== "me" && !state.entities.has(target.sourceId)) {
    toast("分類載入中，請稍候再試。原檔案並未移動。"); return null;
  }
  rememberLocation({ kind: "category", sourceId: target.sourceId, topicId: target.topicId });
  const limit = telegramUploadLimit(!!(state.me && state.me.premium));
  const job = createPackJob(zipName, alive.map((f) => f.id));
  const packId = uid();
  const cancelRef = { cancelled: false };
  // 包裝分類只存在於記憶體：失敗/取消即消失，原檔案保持不變、不留半成品
  state.packing = { id: packId, zipName, fileIds: new Set(job.fileIds), phase: "packing" };
  const panel = showPackPanel(zipName);
  panel.querySelector("#pkCancelBtn").onclick = () => {
    cancelRef.cancelled = true;
    if (state.packing && state.packing.onProgress) state.packing.onProgress.isCanceled = true;
  };
  renderAll();
  try {
    transitionPack(job, "packing");
    const entries = {};
    const names = dedupeNames(alive.map((f) => f.name));
    let doneBytes = 0;
    for (let idx = 0; idx < alive.length; idx++) {
      const f = alive[idx];
      if (cancelRef.cancelled) throw new Error("已取消");
      updatePackPanel("壓縮中：第 " + (idx + 1) + " / " + alive.length + " 個：" + displayName(f),
        total ? doneBytes / total * 70 : 0);
      const blob = await downloadBlob(f, (r) => {
        if (total) updatePackPanel("壓縮中：第 " + (idx + 1) + " / " + alive.length + " 個：" + displayName(f),
          (doneBytes + r) / total * 70);
      }, cancelRef);
      entries[names[idx]] = new Uint8Array(await blob.arrayBuffer());
      doneBytes += f.size || blob.size;
    }
    if (cancelRef.cancelled) throw new Error("已取消");
    updatePackPanel("壓縮中…", 72);
    const zipped = await new Promise((res, rej) =>
      zip(entries, { level: 0 }, (err, data) => err ? rej(err) : res(data)));
    if (zipExceedsLimit(zipped.length, limit)) {
      throw new Error("ZIP 大小（" + fmtSize(zipped.length) + "）超過 Telegram 單檔上限（" + fmtSize(limit) + "），已停止，請分批。");
    }
    if (cancelRef.cancelled) throw new Error("已取消");
    transitionPack(job, "uploading");
    state.packing.phase = "uploading";
    updatePackPanel("上載中…", 75);
    renderSidebar();
    const entity = state.entities.get(target.sourceId) || "me";
    const onProgress = (p) => updatePackPanel("上載中：" + Math.round(p * 100) + "%", 75 + p * 25);
    state.packing.onProgress = onProgress;
    if (cancelRef.cancelled) onProgress.isCanceled = true;
    const sendOpts = {
      file: new File([zipped], zipName, { type: "application/zip" }),
      forceDocument: true, progressCallback: onProgress,
    };
    if (target.topicId && Number(target.topicId) > 1) sendOpts.topMsgId = Number(target.topicId);
    const msg = await state.client.sendFile(entity, sendOpts);
    if (cancelRef.cancelled) {
      // ZIP 已上載但使用者已取消：原檔案不移動，避免誤刪
      transitionPack(job, "cancelled");
      notifyFailure("壓縮並上載", zipName, "已取消。ZIP 已上載，原檔案並未移動。");
      toast("已取消。ZIP 已上載，原檔案並未移動。");
      return;
    }
    const source = state.sources.find((src) => src.id === target.sourceId) || { id: "me", title: "已儲存訊息" };
    const rec = msg ? extractFile(source, msg) : null;
    if (!rec) throw new Error("未能確認 ZIP 已上載，原檔案並未移動。");
    if (target.topicId != null) {
      rec.topicId = Number(target.topicId);
      rec.topicTitle = topicTitleOf(state.topics[source.id], rec.topicId);
    }
    refreshSearchText(rec);
    state.files.set(rec.id, rec);
    await idb.put("files", rec);
    if (msg.id > (state.lastSync[source.id] || 0)) {
      state.lastSync[source.id] = msg.id;
      await idb.setMeta("lastSync", state.lastSync);
    }
    // 確認 Telegram 收到 ZIP 後，先將原檔案以 ZIP 名包裝移入回收站（30 日倒數）
    transitionPack(job, "done");
    if (shouldTrashOriginals(job)) {
      const now = Date.now();
      for (const f of alive) Object.assign(f, packTrashFields(packId, zipName, rec.id, now));
      await idb.putMany("files", alive);
    }
    state.selected.clear();
    state.multiSelect = false;
    notifyTaskResult("壓縮並上載", zipName, "已完成，原檔案已移至回收站（30 日後永久刪除）。");
    toast("壓縮上載完成，原檔案已移至回收站（30 日後永久刪除）。");
    state.packing = null;
    hidePackPanel();
    setView("trash");
  } catch (e) {
    transitionPack(job, cancelRef.cancelled ? "cancelled" : "failed");
    if (!cancelRef.cancelled) { notifyFailure("壓縮並上載", zipName, friendlyBulkError(e) + "原檔案並未移動。"); toast("壓縮上載失敗，原檔案並未移動。"); }
    else { notifyTaskResult("壓縮並上載", zipName, "已取消，原檔案並未移動。"); toast("已取消，原檔案並未移動。"); }
  } finally {
    state.packing = null;
    hidePackPanel();
    if (state.view === "pack") state.view = "all";
    renderAll();
    refreshLockTaskStatus();
  }
}

/* ---------------- 真實移動 ---------------- */
// 逐個下載 → 以清單上的檔名逐個上載目標分類（備註連 entities 一併一併保留）
// → 確認 Telegram 收到 → 永久刪除原訊息（不移入回收站）。
// 任何一步失敗，該檔案原檔案保持不變；上載成功但刪原檔失敗會明確標示。
function realMoveDialog(files, total) {
  const limit = telegramUploadLimit(!!(state.me && state.me.premium));
  const big = files.some((f) => zipMemoryWarning(f.size || 0));
  return new Promise((resolve) => {
    const rows = files.map((f, i) =>
      '<div style="margin:10px 0"><input data-move-name="' + i + '" value="' + esc(f.name) + '" autocomplete="off">' +
      '<p class="muted" style="margin:3px 0 0">' + esc(categoryPath(f.sourceTitle, f.topicTitle)) +
      " · " + fmtSize(f.size) + "</p></div>").join("");
    const m = openModal("<h3>真實移動</h3>" +
      '<p class="muted">' + files.length + " 個檔案 · 共 " + fmtSize(total) +
      "。可逐個修改真實檔名，副檔名須保持不變。</p>" +
      (big ? '<p class="muted">有檔案較大，移動時須佔用相若的瀏覽器記憶體，在手機上可能失敗，建議分批。</p>' : "") +
      '<label>移動位置</label><div id="mvLocation"></div>' +
      '<div class="locChosen"><span>已選</span><b id="mvChosen">尚未選擇</b></div>' +
      '<label>檔案（可改名）</label><div style="max-height:42dvh;overflow-y:auto;padding-right:4px">' + rows + "</div>" +
      '<p class="muted">逐個上載，確認 Telegram 收到後即永久刪除原檔案，不移入回收站。失敗的檔案原檔案保持不變。</p>' +
      '<p class="err" id="mvErr"></p>' +
      '<div class="actions"><button id="mvCancel">取消</button><button class="primary" id="mvOk">移動</button></div>', true);
    const picker = mountLocationPicker(m.querySelector("#mvLocation"), {
      onChange: (loc) => { m.querySelector("#mvChosen").textContent = locationLabel(loc); },
    });
    const done = (v) => { closeModal(); resolve(v); };
    m.querySelector("#mvCancel").onclick = () => done(null);
    m.querySelector("#mvOk").onclick = () => {
      const target = picker.current
        ? { sourceId: picker.current.sourceId, topicId: picker.current.topicId } : null;
      const items = files.map((f, i) => ({
        id: f.id, file: f, name: f.name,
        newName: m.querySelector('[data-move-name="' + i + '"]').value,
        sourceId: f.sourceId, topicId: f.topicId, size: f.size || 0,
      }));
      const plan = planMove(items, target, limit);
      if (!plan.ok) { m.querySelector("#mvErr").textContent = plan.errors[0]; return; }
      done({ items: plan.items, target });
    };
  });
}
function showMovePanel(title) {
  hidePackPanel();
  const el = document.createElement("div");
  el.id = "packPanel";
  el.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:84px;z-index:80;width:min(440px,92vw);background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);border-radius:14px;padding:14px 16px";
  el.innerHTML = "<b>" + esc(title || "真實移動") + "</b><p class=\"muted\" id=\"pkText\" style=\"margin:6px 0\">準備中…</p>" +
    '<div class="progressWrap"><div class="progressBar" id="pkBar"></div></div>' +
    '<p class="muted" style="margin:6px 0 0">取消只會停止未處理的檔案，已完成的檔案不會還原。</p>' +
    '<div style="text-align:right;margin-top:10px"><button id="pkCancelBtn">取消</button></div>';
  document.body.appendChild(el);
  return el;
}
async function realMove(files, presetTarget) {
  if (state.moving) { toast("移動進行中。"); return; }
  if (state.packing || state.uploading || state.indexing) { toast("請稍候，目前有工作進行中。"); return; }
  const alive = files.filter((f) => !f.trashed && !f.missing);
  if (!alive.length || alive.length !== files.length) { toast("只能移動未刪除的檔案。"); return; }
  const total = alive.reduce((sum, f) => sum + (f.size || 0), 0);
  let choice;
  if (presetTarget) {
    const items0 = alive.map((f) => ({ id: f.id, file: f, name: f.name, newName: f.name,
      sourceId: f.sourceId, topicId: f.topicId, size: f.size || 0 }));
    const plan = planMove(items0, presetTarget, telegramUploadLimit(!!(state.me && state.me.premium)));
    if (!plan.ok) {
      notifyFailure("真實移動", "", plan.errors[0]);
      toast(plan.errors[0]);
      return null;
    }
    choice = { items: plan.items, target: presetTarget };
  } else {
    choice = await realMoveDialog(alive, total);
    if (!choice) return null;
  }
  const { items, target } = choice;
  if (target.sourceId !== "me" && !state.entities.has(target.sourceId)) {
    toast("分類載入中，請稍候再試。原檔案並未移動。"); return null;
  }
  rememberLocation({ kind: "category", sourceId: target.sourceId, topicId: target.topicId });
  const source = state.sources.find((src) => src.id === target.sourceId) || { id: "me", title: "已儲存訊息" };
  const entity = state.entities.get(target.sourceId) || "me";
  const cancelRef = { cancelled: false };
  let uploadProgress = null;
  state.moving = true;
  const panel = showMovePanel();
  panel.querySelector("#pkCancelBtn").onclick = () => {
    cancelRef.cancelled = true;
    if (uploadProgress) uploadProgress.isCanceled = true;
  };
  const label = (idx, text) => "第 " + (idx + 1) + " / " + items.length + " 個：" + text;
  let summary = null;
  try {
    const results = await runMoveQueue(items, {
      isCancelled: () => cancelRef.cancelled,
      onItem: (item, status) => {
        const idx = items.indexOf(item);
        const words = { downloading: "下載中", uploading: "上載中", deleting: "刪除原檔中",
          done: "完成", failed: "失敗，原檔案保持不變", deleteFailed: "已上載但原檔案未刪除", cancelled: "已取消" };
        updatePackPanel(label(idx, item.newName) + "（" + (words[status] || status) + "）",
          items.length ? idx / items.length * 100 : 100);
        renderAll();
      },
      download: async (item) => {
        const idx = items.indexOf(item);
        // 先讀原訊息，備註同 entities 以 Telegram 最新版本為準一併一併保留
        const msg = await fetchMessage(item.file);
        item.caption = msg.message || "";
        item.captionEntities = normalizeCaptionEntities(msg.entities, item.caption);
        return downloadBlob(item.file, (r, t) => {
          updatePackPanel(label(idx, item.newName) + "（下載中 " +
            (t ? Math.round(r / t * 100) : 0) + "%）",
            items.length ? (idx + (t ? r / t : 0)) / items.length * 100 : 100);
        }, cancelRef, msg);
      },
      upload: async (item, blob) => {
        const idx = items.indexOf(item);
        uploadProgress = (p) => updatePackPanel(
          label(idx, item.newName) + "（上載中 " + Math.round(p * 100) + "%）",
          items.length ? (idx + p) / items.length * 100 : 100);
        if (cancelRef.cancelled) uploadProgress.isCanceled = true;
        const sendOpts = {
          file: new File([blob], item.newName, { type: item.file.mime || "application/octet-stream" }),
          forceDocument: true, progressCallback: uploadProgress,
        };
        if (item.caption) {
          sendOpts.caption = item.caption;
          sendOpts.formattingEntities = toTelegramEntities(item.captionEntities);
        }
        if (target.topicId && Number(target.topicId) > 1) sendOpts.topMsgId = Number(target.topicId);
        const msg = await state.client.sendFile(entity, sendOpts);
        const rec = msg ? extractFile(source, msg) : null;
        if (!rec) throw new Error("未能確認 Telegram 已收到新檔案。");
        if (target.topicId != null) {
          rec.topicId = Number(target.topicId);
          rec.topicTitle = topicTitleOf(state.topics[source.id], rec.topicId);
        }
        transferLocalFields(rec, item.file, item.newName);
        refreshSearchText(rec);
        state.files.set(rec.id, rec);
        await idb.put("files", rec);
        if (msg.id > (state.lastSync[source.id] || 0)) {
          state.lastSync[source.id] = msg.id;
          await idb.setMeta("lastSync", state.lastSync);
        }
        return rec;
      },
      deleteOriginal: async (item, newRec) => {
        const fromEntity = state.entities.get(item.file.sourceId);
        if (!fromEntity) throw new Error("無法找到原分類。");
        await state.client.deleteMessages(fromEntity, [item.file.msgId], { revoke: true });
        // 原紀錄保留於回收站，標示「移動後刪除」，與手動刪除區分
        markDeletedRecord(item.file, "move");
        state.selected.delete(item.file.id);
        await idb.put("files", item.file);
        if (state.detailId === item.file.id) state.detailId = newRec.id;
      },
    });
    const s = summarizeMove(results);
    summary = s;
    for (const r of results) {
      if (r.status === "deleteFailed") notifyFailure("真實移動", r.item.newName,
        "已上載但原檔案未刪除，請手動刪除原檔案" + (r.error && r.error.message ? "（" + r.error.message + "）" : "") + "。");
      else if (r.status === "failed") notifyFailure("真實移動", r.item.newName,
        "失敗，原檔案保持不變" + (r.error && r.error.message ? "（" + r.error.message + "）" : "") + "。");
    }
    if (s.done === items.length) {
      state.selected.clear();
      state.multiSelect = false;
      notifyTaskResult("真實移動", "", "已完成 " + s.done + " 個檔案。");
      toast("移動完成 " + s.done + " 個檔案。");
    } else {
      const lines = results.filter((r) => r.status !== "done").map((r) => {
        const what = r.status === "deleteFailed" ? "已上載但原檔案未刪除，請手動刪除原檔案" +
            (r.error && r.error.message ? "（" + r.error.message + "）" : "")
          : r.status === "cancelled" ? "已取消，原檔案保持不變"
          : "失敗，原檔案保持不變" + (r.error && r.error.message ? "（" + r.error.message + "）" : "");
        return esc(r.item.newName) + "：" + esc(what);
      });
      const m = openModal("<h3>移動結果</h3>" +
        '<p class="muted">完成 ' + s.done + " 個" +
        (s.deleteFailed ? "，已上載但原檔案未刪除 " + s.deleteFailed + " 個" : "") +
        (s.failed ? "，失敗 " + s.failed + " 個" : "") +
        (s.cancelled ? "，取消 " + s.cancelled + " 個" : "") + "。</p>" +
        (lines.length ? '<p class="muted" style="word-break:break-all">' + lines.join("<br>") + "</p>" : "") +
        '<div class="actions"><button class="primary" id="mvDone">確定</button></div>');
      m.querySelector("#mvDone").onclick = closeModal;
      notifyTaskResult("真實移動", "", "完成 " + s.done + " 個" +
        (s.deleteFailed ? "，已上載但原檔案未刪除 " + s.deleteFailed + " 個" : "") +
        (s.failed ? "，失敗 " + s.failed + " 個" : "") +
        (s.cancelled ? "，取消 " + s.cancelled + " 個" : "") + "。");
      // 已完成的唔再選取；失敗的保留選取方便重試
      for (const r of results) if (r.status === "done") state.selected.delete(r.item.id);
    }
  } catch (e) {
    notifyFailure("真實移動", "", e && e.message || e);
    toast("移動失敗。");
  } finally {
    state.moving = false;
    hidePackPanel();
    renderAll();
    refreshLockTaskStatus();
    const f = state.detailId ? state.files.get(state.detailId) : null;
    if (f) refreshDetailModal(f);
  }
  return summary;
}

async function previewFile(f) {
  if (!f) return;
  const previewable = ["image", "video", "audio", "pdf", "text"].includes(f.kind);
  if (!previewable) { openDetail(f.id); toast("此類型不支援預覽，可下載後開啟。"); return; }
  const heic = f.kind === "image" && isHeicFile(f.name, f.mime);
  // 已解碼 HEIC 直接顯示，不再下載原檔；下載按鈕仍下載原檔。
  const cached = heic ? heicDecodedCache.get(f.id) : null;
  if (cached && !state.locked) {
    const m = openModal("<h3 style='word-break:break-all'>" + esc(displayName(f)) + '</h3><div class="previewBody"><img src="' + cached.url + '" alt=""></div>' +
      '<div class="actions"><button id="pvDownload">下載原檔</button><button class="primary" id="pvClose">關閉</button></div>', true);
    m.querySelector("#pvClose").onclick = closeModal;
    m.querySelector("#pvDownload").onclick = () => downloadFile(f);
    return;
  }
  if (f.size > 200 * 1024 * 1024) {
    const ok = await confirmDialog("檔案較大", "預覽須先將整個檔案（" + fmtSize(f.size) + "）下載至瀏覽器記憶體。是否繼續預覽？", "繼續預覽");
    if (!ok) return;
  }
  const pm = progressModal("載入預覽中", displayName(f));
  state.downloading++;
  try {
    const blob = await downloadBlob(f, pm.update, pm.cancelRef);
    let url = null, revokeOnClose = true;
    if (heic) {
      // HEIC：先試原生顯示，不支援才懶載入解碼器轉 JPEG。
      pm.setLabel("解碼 HEIC 相片中…");
      try {
        const entry = await decodeHeicForFile(f, blob);
        url = entry.url; revokeOnClose = false; // 快取 URL 保留重用
      } catch (e) {
        pm.close();
        if (state.locked) {
          notifyFailure("預覽", displayName(f), "HEIC 解碼失敗，可下載原檔。");
          return;
        }
        notifyFailure("預覽", displayName(f), "HEIC 解碼失敗，可下載原檔。");
        const m = openModal("<h3 style='word-break:break-all'>" + esc(displayName(f)) + "</h3>" +
          '<p class="muted">此 HEIC 相片未能在此瀏覽器解碼，可下載原檔後開啟。</p>' +
          '<div class="actions"><button id="pvDownload">下載原檔</button><button class="primary" id="pvClose">關閉</button></div>', true);
        m.querySelector("#pvClose").onclick = closeModal;
        m.querySelector("#pvDownload").onclick = () => saveBlob(blob, f.name);
        return;
      }
    }
    pm.close();
    if (state.locked) {
      notifyTaskResult("預覽", displayName(f), "已載入，請解鎖後重新開啟。");
      return;
    }
    if (!url) url = URL.createObjectURL(blob);
    let body = "";
    if (f.kind === "image") body = '<img src="' + url + '" alt="">';
    else if (f.kind === "video") body = '<video src="' + url + '" controls autoplay playsinline></video>';
    else if (f.kind === "audio") body = '<audio src="' + url + '" controls autoplay style="width:100%"></audio>';
    else if (f.kind === "pdf") body = '<iframe src="' + url + '" title="PDF 預覽"></iframe>';
    else if (f.kind === "text") {
      const text = await blob.slice(0, 512 * 1024).text();
      body = "<pre>" + esc(text) + (blob.size > 512 * 1024 ? "\n…（只顯示首 512 KB）" : "") + "</pre>";
      URL.revokeObjectURL(url); revokeOnClose = false;
    }
    const m = openModal("<h3 style='word-break:break-all'>" + esc(displayName(f)) + '</h3><div class="previewBody">' + body + "</div>" +
      '<div class="actions"><button id="pvDownload">' + (heic ? "下載原檔" : "下載") + '</button><button class="primary" id="pvClose">關閉</button></div>', true);
    m.querySelector("#pvClose").onclick = () => { closeModal(); if (revokeOnClose) URL.revokeObjectURL(url); };
    m.querySelector("#pvDownload").onclick = () => saveBlob(blob, f.name);
  } catch (e) {
    pm.close();
    if (!pm.cancelRef.cancelled) { notifyFailure("預覽", displayName(f), e && e.message || e); toast("預覽失敗。"); }
    else notifyTaskResult("預覽", displayName(f), "已取消。");
  } finally { state.downloading--; refreshLockTaskStatus(); }
}

/* ---------------- 上載 ---------------- */
function uploadCaptionDialog(files) {
  return new Promise((resolve) => {
    const m = openModal("<h3>上載 " + files.length + " 個檔案</h3>" +
      '<p class="muted">' + files.slice(0, 5).map((f) => esc(f.name)).join("<br>") +
      (files.length > 5 ? "<br>…及其他 " + (files.length - 5) + " 個" : "") + "</p>" +
      '<label>備註（可留空；會作為 Telegram 訊息說明一併發送' + (files.length > 1 ? "，每個檔案相同" : "") + '）</label>' +
      '<textarea id="upCaption" rows="3" placeholder="例如：家人的裝置可以安裝"></textarea>' +
      '<div class="actions"><button id="upCancel">取消</button><button class="primary" id="upOk">上載</button></div>');
    const done = (v) => { closeModal(); resolve(v); };
    m.querySelector("#upOk").onclick = () => done(m.querySelector("#upCaption").value.trim());
    m.querySelector("#upCancel").onclick = () => done(null);
  });
}
async function queueUploads(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const caption = await uploadCaptionDialog(files);
  if (caption == null) return;
  const targetFolder = state.view.startsWith("folder:") ? state.view.slice(7) : null;
  const cat = parseCatView(state.view);
  const target = cat && sourceEnabled(cat.sourceId)
    ? { sourceId: cat.sourceId, topicId: cat.topicId }
    : parseUploadTarget(state.uploadTarget);
  rememberLocation({ kind: "category", sourceId: target.sourceId, topicId: target.topicId });
  for (const file of files) {
    state.uploadQueue.push({ file, caption, folderId: targetFolder, sourceId: target.sourceId, topicId: target.topicId, progress: 0, status: "等待中", cancel: null });
  }
  renderQueue();
  pumpUploads();
}
async function pumpUploads() {
  if (state.uploading) return;
  const item = state.uploadQueue.find((q) => q.status === "等待中");
  if (!item) return;
  state.uploading = true;
  item.status = "上載中";
  renderQueue();
  try {
    const entity = state.entities.get(item.sourceId) || "me";
    const onProgress = (p) => { item.progress = p; renderQueue(); };
    item.cancel = onProgress;
    const sendOpts = { file: item.file, forceDocument: true, progressCallback: onProgress };
    if (item.caption) { sendOpts.caption = item.caption; sendOpts.formattingEntities = []; }
    if (item.topicId && Number(item.topicId) > 1) sendOpts.topMsgId = Number(item.topicId);
    const msg = await state.client.sendFile(entity, sendOpts);
    const source = state.sources.find((s) => s.id === item.sourceId) || { id: "me", title: "已儲存訊息" };
    const rec = extractFile(source, msg);
    if (rec) {
      if (item.topicId != null) {
        rec.topicId = Number(item.topicId);
        rec.topicTitle = topicTitleOf(state.topics[source.id], rec.topicId);
      }
      rec.folderId = item.folderId;
      refreshSearchText(rec);
      state.files.set(rec.id, rec);
      await idb.put("files", rec);
      if (msg.id > (state.lastSync[source.id] || 0)) {
        state.lastSync[source.id] = msg.id;
        await idb.setMeta("lastSync", state.lastSync);
      }
    }
    item.status = "完成"; item.progress = 1;
    if (item.stagingId) {
      // 上載成功即移除暫存檔案；刪除失敗只提示，不影響已上載檔案。
      try { await stagingDeleteMany([item.stagingId]); await loadStaging(); }
      catch (e) { notifyFailure("移除暫存檔案", item.file.name, e && e.message || e); }
    }
    notifyTaskResult("上載", item.file.name, "已完成。");
    renderAll();
  } catch (e) {
    item.status = item.cancelled ? "已取消" : "失敗：" + (e && e.message || e);
    if (!item.cancelled) notifyFailure("上載", item.file.name, e && e.message || e);
    else notifyTaskResult("上載", item.file.name, "已取消。");
  }
  state.uploading = false;
  renderQueue();
  refreshLockTaskStatus();
  setTimeout(() => {
    state.uploadQueue = state.uploadQueue.filter((q) => q.status === "等待中" || q.status === "上載中");
    renderQueue();
  }, 5000);
  pumpUploads();
}
function renderQueue() {
  const panel = $("queuePanel");
  if (!state.uploadQueue.length) { panel.classList.add("hidden"); panel.innerHTML = ""; return; }
  panel.classList.remove("hidden");
  panel.innerHTML = "<h4>上載佇列</h4>" + state.uploadQueue.map((q, i) =>
    '<div class="qItem"><div class="qName"><span>' + esc(q.file.name) + "</span><span>" +
    (q.status === "上載中" ? Math.round(q.progress * 100) + "%" : esc(q.status)) + "</span></div>" +
    '<div class="progressWrap"><div class="progressBar" style="width:' + Math.round(q.progress * 100) + '%"></div></div>' +
    (q.status === "上載中" || q.status === "等待中"
      ? '<button data-qcancel="' + i + '" style="font-size:12px;padding:2px 10px;margin-top:4px">取消</button>' : "") +
    "</div>").join("");
  panel.querySelectorAll("[data-qcancel]").forEach((b) => b.onclick = () => {
    const q = state.uploadQueue[Number(b.dataset.qcancel)];
    if (!q) return;
    q.cancelled = true;
    if (q.cancel) q.cancel.isCanceled = true;
    if (q.status === "等待中") { q.status = "已取消"; renderQueue(); }
  });
}

/* ---------------- 鍵盤快捷鍵 ---------------- */
let shortcutsMap = loadShortcuts(localStorage);
let recordingShortcut = null;
const isMacPlatform = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");
const isCutFile = (f) => !!(state.clipboard && state.clipboard.mode === "cut" &&
  state.clipboard.accountId === state.accountId && state.clipboard.ids.includes(f.id));

async function renameFile(f) {
  const v = await promptDialog("改名", "新名稱（只變更本網站顯示名稱，Telegram 原檔名不變；如需真實改名，可使用「移動」）", displayName(f));
  if (v != null && v) { f.displayName = v === f.name ? "" : v; await saveFile(f); renderAll(); refreshDetailModal(f); }
}

function selectedOrDetailFiles() {
  const sel = [...state.selected].map((id) => state.files.get(id)).filter(Boolean);
  if (sel.length) return sel;
  const f = state.detailId ? state.files.get(state.detailId) : null;
  return f ? [f] : [];
}

// 真實複製：逐個下載再上載目標分類，保留原檔；失敗會記入通知欄，不假成功。
async function realCopy(files, target) {
  if (state.moving) { toast("工作進行中。"); return null; }
  if (state.packing || state.uploading || state.indexing) { toast("請稍候，目前有工作進行中。"); return null; }
  const limit = telegramUploadLimit(!!(state.me && state.me.premium));
  const alive = [];
  for (const f of files) {
    if (f.trashed || f.missing) notifyFailure("複製檔案", displayName(f), "檔案已刪除，無法複製。");
    else if ((f.size || 0) > limit) notifyFailure("複製檔案", displayName(f), "超過 Telegram 單檔上限，無法複製。");
    else alive.push(f);
  }
  if (!alive.length) { toast("沒有可複製的檔案。"); return null; }
  if (target.sourceId !== "me" && !state.entities.has(target.sourceId)) {
    notifyFailure("複製檔案", "", "分類載入中，請稍候再試。");
    toast("分類載入中，請稍候再試。");
    return null;
  }
  rememberLocation({ kind: "category", sourceId: target.sourceId, topicId: target.topicId });
  const source = state.sources.find((src) => src.id === target.sourceId) || { id: "me", title: "已儲存訊息" };
  const entity = state.entities.get(target.sourceId) || "me";
  const items = alive.map((f) => ({ id: f.id, file: f, name: f.name, newName: f.name,
    sourceId: f.sourceId, topicId: f.topicId, size: f.size || 0 }));
  const cancelRef = { cancelled: false };
  let uploadProgress = null;
  state.moving = true;
  const panel = showMovePanel("複製檔案");
  panel.querySelector("#pkCancelBtn").onclick = () => {
    cancelRef.cancelled = true;
    if (uploadProgress) uploadProgress.isCanceled = true;
  };
  const label = (idx, text) => "第 " + (idx + 1) + " / " + items.length + " 個：" + text;
  let summary = null;
  try {
    const results = await runMoveQueue(items, {
      isCancelled: () => cancelRef.cancelled,
      onItem: (item, status) => {
        const idx = items.indexOf(item);
        const words = { downloading: "下載中", uploading: "上載中", deleting: "確認中",
          done: "完成", failed: "失敗", deleteFailed: "完成", cancelled: "已取消" };
        updatePackPanel(label(idx, item.newName) + "（" + (words[status] || status) + "）",
          items.length ? idx / items.length * 100 : 100);
      },
      download: async (item) => {
        const idx = items.indexOf(item);
        const msg = await fetchMessage(item.file);
        item.caption = msg.message || "";
        item.captionEntities = normalizeCaptionEntities(msg.entities, item.caption);
        return downloadBlob(item.file, (r, t) => {
          updatePackPanel(label(idx, item.newName) + "（下載中 " +
            (t ? Math.round(r / t * 100) : 0) + "%）",
            items.length ? (idx + (t ? r / t : 0)) / items.length * 100 : 100);
        }, cancelRef, msg);
      },
      upload: async (item, blob) => {
        const idx = items.indexOf(item);
        uploadProgress = (p) => updatePackPanel(
          label(idx, item.newName) + "（上載中 " + Math.round(p * 100) + "%）",
          items.length ? (idx + p) / items.length * 100 : 100);
        if (cancelRef.cancelled) uploadProgress.isCanceled = true;
        const sendOpts = {
          file: new File([blob], item.newName, { type: item.file.mime || "application/octet-stream" }),
          forceDocument: true, progressCallback: uploadProgress,
        };
        if (item.caption) {
          sendOpts.caption = item.caption;
          sendOpts.formattingEntities = toTelegramEntities(item.captionEntities);
        }
        if (target.topicId && Number(target.topicId) > 1) sendOpts.topMsgId = Number(target.topicId);
        const msg = await state.client.sendFile(entity, sendOpts);
        const rec = msg ? extractFile(source, msg) : null;
        if (!rec) throw new Error("未能確認 Telegram 已收到新檔案。");
        if (target.topicId != null) {
          rec.topicId = Number(target.topicId);
          rec.topicTitle = topicTitleOf(state.topics[source.id], rec.topicId);
        }
        transferLocalFields(rec, item.file, item.newName);
        refreshSearchText(rec);
        state.files.set(rec.id, rec);
        await idb.put("files", rec);
        if (msg.id > (state.lastSync[source.id] || 0)) {
          state.lastSync[source.id] = msg.id;
          await idb.setMeta("lastSync", state.lastSync);
        }
        return rec;
      },
      deleteOriginal: async () => {}, // 複製保留原檔
    });
    // deleteFailed 在複製流程代表已上載後取消，副本已存在，計作完成。
    summary = { done: 0, failed: 0, cancelled: 0 };
    for (const r of results) {
      if (r.status === "done" || r.status === "deleteFailed") summary.done++;
      else if (r.status === "cancelled") summary.cancelled++;
      else {
        summary.failed++;
        notifyFailure("複製檔案", r.item.newName,
          "失敗，原檔案保持不變" + (r.error && r.error.message ? "（" + r.error.message + "）" : "") + "。");
      }
    }
    notifyTaskResult("複製檔案", "", "完成 " + summary.done + " 個" +
      (summary.failed ? "，失敗 " + summary.failed + " 個" : "") +
      (summary.cancelled ? "，取消 " + summary.cancelled + " 個" : "") + "。");
    toast("複製完成 " + summary.done + " 個檔案" +
      (summary.failed ? "，" + summary.failed + " 個失敗，詳見通知。" : "。"));
  } catch (e) {
    notifyFailure("複製檔案", "", e && e.message || e);
    toast("複製失敗。");
  } finally {
    state.moving = false;
    hidePackPanel();
    renderAll();
    refreshLockTaskStatus();
  }
  return summary;
}

function copyOrCutFiles(mode) {
  const files = selectedOrDetailFiles().filter((f) => !f.trashed && !f.missing);
  if (!files.length) return false;
  state.clipboard = { mode, ids: files.map((f) => f.id), accountId: state.accountId };
  toast((mode === "copy" ? "已複製 " : "已剪下 ") + files.length +
    " 個檔案，請前往目標分類或資料夾並按貼上（" + formatCombo(shortcutsMap.paste, isMacPlatform()) + "）。");
  renderFiles();
  return true;
}

async function pasteClipboard() {
  const clip = state.clipboard;
  if (!clip || clip.accountId !== state.accountId) return false;
  const files = clip.ids.map((id) => state.files.get(id)).filter((f) => f && !f.trashed && !f.missing);
  if (!files.length) {
    notifyFailure("貼上", "", "剪貼簿內的檔案已不存在或已刪除。");
    toast("剪貼簿內的檔案已不存在。");
    state.clipboard = null;
    return true;
  }
  // 資料夾／智能收件箱：改資料夾歸屬
  if (state.view.startsWith("folder:") || state.view === "inbox") {
    const folderId = state.view.startsWith("folder:") ? state.view.slice(7) : null;
    files.forEach((f) => { f.folderId = folderId; });
    await idb.putMany("files", files);
    rememberLocation({ kind: "folder", folderId });
    if (clip.mode === "cut") { state.clipboard = null; state.selected.clear(); }
    renderAll();
    toast("已將 " + files.length + " 個檔案貼上至" +
      (folderId ? "資料夾「" + folderPath(folderId) + "」" : "智能收件箱") + "。");
    return true;
  }
  // 分類：剪下＝真實移動，複製＝真實複製
  const cat = parseCatView(state.view);
  if (cat && !state.search) {
    if (!sourceEnabled(cat.sourceId)) {
      notifyFailure("貼上", "", "此分類尚未啟用，請先啟用再貼上。");
      toast("此分類尚未啟用。");
      return true;
    }
    const target = { sourceId: cat.sourceId, topicId: cat.topicId };
    if (clip.mode === "copy") {
      await realCopy(files, target);
      return true;
    }
    const movable = files.filter((f) => !isSameLocation(f, target));
    const sameCount = files.length - movable.length;
    if (!movable.length) { toast("檔案已在此分類，無需移動。"); return true; }
    const summary = await realMove(movable, target);
    if (summary && summary.done === movable.length) {
      state.clipboard = null;
      state.selected.clear();
      renderAll();
      if (sameCount) toast("已移動 " + summary.done + " 個；" + sameCount + " 個原本已在此分類。");
    }
    return true;
  }
  notifyFailure("貼上", "", "請先進入目標分類或資料夾再貼上。");
  toast("請先進入目標分類或資料夾再貼上。");
  return true;
}

function saveCurrentEdit() {
  const f = state.detailId ? state.files.get(state.detailId) : null;
  const root = $("modalRoot").querySelector(".detail") || $("detailPanel");
  if (root && f && root.querySelector('[data-act="saveDetail"]')) {
    saveDetailEdits(f, { manual: true });
    return;
  }
  if ($("modalRoot").querySelector("#setTheme")) { toast("設定已儲存。"); return; }
  toast("沒有需要儲存的修改。");
}

async function trashSelectedFiles() {
  const files = selectedOrDetailFiles();
  if (!files.length) return false;
  if (state.view === "trash") { purgeFiles(files); return true; }
  const alive = files.filter((f) => !f.trashed);
  if (!alive.length) return false;
  alive.forEach((f) => markManualTrash(f));
  await idb.putMany("files", alive);
  state.selected.clear();
  if (state.detailId && alive.some((f) => f.id === state.detailId)) state.detailId = null;
  renderAll();
  toast("已移至回收站 " + alive.length + " 個檔案。");
  return true;
}

function shortcutRowsHtml() {
  const mac = isMacPlatform();
  return SHORTCUT_ACTIONS.map((a) =>
    '<div class="shortcutRow"><span class="slabel">' + esc(a.label) + "</span>" +
    "<kbd>" + esc(formatCombo(shortcutsMap[a.id], mac)) + "</kbd>" +
    '<button data-shortcut-change="' + a.id + '">' +
    (recordingShortcut === a.id ? "按新按鍵…" : "更改") + "</button></div>").join("");
}

function bindShortcutSettings(m) {
  const list = m.querySelector("#shortcutList");
  if (!list) return;
  list.innerHTML = shortcutRowsHtml();
  list.querySelectorAll("[data-shortcut-change]").forEach((b) => b.onclick = () => {
    recordingShortcut = b.dataset.shortcutChange;
    const err = m.querySelector("#shortcutErr");
    if (err) err.textContent = "請按新按鍵組合（Esc 取消）。";
    bindShortcutSettings(m);
  });
}

function handleShortcutRecording(e) {
  if (e.key === "Escape" && recordingShortcut !== "cancel") {
    e.preventDefault(); e.stopPropagation();
    recordingShortcut = null;
    const m = $("modalRoot").querySelector(".modal");
    if (m) { bindShortcutSettings(m); const err = m.querySelector("#shortcutErr"); if (err) err.textContent = ""; }
    return;
  }
  const combo = comboFromEvent(e);
  if (!combo) return; // 只按修飾鍵，等完整組合
  e.preventDefault(); e.stopPropagation();
  const result = assignShortcut(shortcutsMap, recordingShortcut, combo);
  const m = $("modalRoot").querySelector(".modal");
  if (!result.ok) {
    if (m) { const err = m.querySelector("#shortcutErr"); if (err) err.textContent = result.error; }
    return; // 保持錄入狀態，可再按其他組合
  }
  shortcutsMap = shouldPersist(state.tempMode) ? saveShortcuts(localStorage, result.shortcuts) : result.shortcuts;
  recordingShortcut = null;
  if (m) {
    bindShortcutSettings(m);
    const err = m.querySelector("#shortcutErr");
    if (err) err.textContent = "";
  }
  toast("快捷鍵已更新。");
}

function setupShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (recordingShortcut) { handleShortcutRecording(e); return; }
    const combo = comboFromEvent(e);
    const action = actionForCombo(shortcutsMap, combo);
    if (!action) return;
    const sel = window.getSelection && window.getSelection();
    const ctx = {
      locked: state.locked,
      authVisible: !$("authScreen").classList.contains("hidden"),
      editable: isEditableTarget(e.target),
      hasTextSelection: !!(sel && String(sel).length),
      modalOpen: $("modalRoot").children.length > 0,
    };
    if (!shouldHandleShortcut(action, ctx)) return;
    // 無目標時不攔截，保留瀏覽器原生行為
    if ((action === "copy" || action === "cut") &&
        !selectedOrDetailFiles().some((f) => !f.trashed && !f.missing)) return;
    if (action === "paste" && !state.clipboard) return;
    if ((action === "rename" || action === "trash") && !selectedOrDetailFiles().length) return;
    e.preventDefault();
    e.stopPropagation();
    if (action === "copy") copyOrCutFiles("copy");
    else if (action === "cut") copyOrCutFiles("cut");
    else if (action === "paste") pasteClipboard();
    else if (action === "save") saveCurrentEdit();
    else if (action === "rename") {
      const files = selectedOrDetailFiles();
      if (files.length !== 1) toast("請只選擇一個檔案改名。");
      else renameFile(files[0]);
    }
    else if (action === "lock") lockApp();
    else if (action === "selectAll") {
      state.multiSelect = true;
      visibleFiles().forEach((f) => state.selected.add(f.id));
      renderToolbar(); renderFiles();
    }
    else if (action === "trash") trashSelectedFiles();
    else if (action === "search") { const input = $("searchInput"); input.focus(); input.select(); }
    else if (action === "cancel") {
      if ($("menuPop")) closeMenu();
      else if (ctx.modalOpen) closeModal();
      else if (state.selected.size) { state.selected.clear(); renderFiles(); }
      else if (state.detailId) { state.detailId = null; renderAll(); }
      else if (state.search) {
        state.search = ""; $("searchInput").value = "";
        renderToolbar(); renderFiles();
      }
    }
    else if (action === "upload") $("filePicker").click();
    else if (action === "refreshIndex") runIndex(true, null, { manual: true });
  }, true);
}

/* ---------------- 設定 / 鎖定 / 登出 ---------------- */
function openSettings() {
  const m = openModal("<h3>設定</h3>" +
    '<label>外觀</label><select id="setTheme">' +
    [["auto", "跟隨系統"], ["light", "淺色"], ["dark", "深色"]].map(([v, l]) =>
      '<option value="' + v + '"' + (state.settings.theme === v ? " selected" : "") + ">" + l + "</option>").join("") + "</select>" +
    '<label>閒置自動鎖定</label><select id="setIdle">' +
    [[5, "5 分鐘"], [15, "15 分鐘"], [30, "30 分鐘"], [60, "60 分鐘"], [0, "永不"]].map(([v, l]) =>
      '<option value="' + v + '"' + (state.settings.idleMinutes === v ? " selected" : "") + ">" + l + "</option>").join("") + "</select>" +
    '<label>自動增量更新</label><select id="setAutoSync">' +
    [[0, "關閉"], [5, "每 5 分鐘"], [15, "每 15 分鐘"], [30, "每 30 分鐘"], [60, "每 60 分鐘"]].map(([v, l]) =>
      '<option value="' + v + '"' + (normalizeAutoSyncMinutes(state.settings.autoSyncMinutes) === v ? " selected" : "") + ">" + l + "</option>").join("") + "</select>" +
    '<p class="muted">頁面開啟期間並已解鎖時，會按間隔自動增量更新所有已啟用分類；亦可隨時按工具列「更新」。本網站沒有伺服器，頁面完全關閉時無法定時更新；重新開啟並解鎖後會立即補行增量更新，不會遺漏檔案。任務進行中不會閒置自動鎖定，會待任務完成後才鎖定；手動鎖定只遮蔽介面，不會中斷進行中的上載、壓縮、移動、下載或索引更新，亦不會斷開 Telegram，下載通知可能於解鎖後顯示。鎖定期間不會開始新的自動更新，解鎖後恢復。</p>' +
    '<p class="muted">' + esc(syncStatusText(state.lastAutoSyncAt, state.lastAutoSyncNew, state.indexing)) + "</p>" +
    '<p class="muted">回收站內以 ZIP 名稱分組的原檔案，滿 30 日後會永久刪除；只會在開啟／解鎖／更新時檢查，頁面關閉期間不會刪除。</p>' +
    '<label>索引</label><div style="display:flex;gap:8px;flex-wrap:wrap"><button id="setResync" title="更新索引">更新</button><button id="setFullSync" title="全量掃描">全量</button></div>' +
    '<label>跨裝置搬遷（資料夾／標籤／星標／別名；備註即 Telegram 說明，本身已同步）</label><div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button id="setExport" title="匯出索引 JSON">匯出</button><button id="setImport" title="匯入索引 JSON">匯入</button></div>' +
    '<input type="file" id="importPicker" accept=".json,application/json" class="hidden">' +
    '<label>快捷鍵</label><p class="muted">按「更改」後按新按鍵組合即錄入；按鍵衝突會提示並阻止。' +
    (isMacPlatform() ? "Mac 以 ⌘ 為主修飾鍵。" : "Windows 以 Ctrl 為主修飾鍵。") +
    '在輸入框輸入文字時，單鍵快捷鍵不會觸發，複製／貼上保留文字操作。</p>' +
    '<div id="shortcutList"></div><p class="err" id="shortcutErr"></p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap"><button id="shortcutReset">還原預設</button></div>' +
    (state.tempMode ? "" :
    '<label>暫存區</label><p class="muted" id="setStorageStatus">' +
    esc(storageStatusText(state.storageInfo, fmtSize)) + '</p>' +
    '<p class="muted">暫存區目前有 ' + state.staging.length + " 個檔案 · " +
    fmtSize(stagingSummary(state.staging).totalSize) +
    '。暫存檔案只儲存於此裝置，不自動刪除；清除暫存不影響 Telegram 檔案與索引。</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap"><button id="setStaging">暫存區</button>' +
    '<button id="setClearStaging" style="color:var(--danger)">清除</button></div>' +
    '<label>安裝</label><div id="setInstall">' + installHintHtml() + '</div>') +
    '<label>帳戶</label><p class="muted">已登入：' + esc(accountDisplayName(state.me)) +
    (state.tempMode ? '（臨時模式，登入資料與索引只留記憶體）' : "") +
    '</p><div style="display:flex;gap:8px;flex-wrap:wrap"><button id="setAccounts" title="帳戶管理">帳戶</button>' +
    (state.tempMode
      ? '<button id="setTempEnd" style="color:var(--danger)">結束臨時登入</button>'
      : '<button id="setTransfer" title="產生登入轉移碼">登入轉移</button>') + '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap"><button id="setLock">鎖定</button>' +
    '<button id="setLogout" style="color:var(--danger)">登出</button></div>' +
    '<p class="muted" style="margin-top:16px">PaperHarbour v' + VERSION + " · 純瀏覽器運作，沒有伺服器。</p>" +
    '<div class="actions"><button class="primary" id="setClose">關閉</button></div>');
  const saveSettings = async () => {
    state.settings.theme = m.querySelector("#setTheme").value;
    state.settings.idleMinutes = Number(m.querySelector("#setIdle").value);
    state.settings.autoSyncMinutes = normalizeAutoSyncMinutes(m.querySelector("#setAutoSync").value);
    await idb.setMeta("settings", state.settings);
    applyTheme(); resetIdleTimer(); scheduleAutoSync(); renderSidebar();
  };
  m.querySelector("#setTheme").onchange = saveSettings;
  m.querySelector("#setIdle").onchange = saveSettings;
  m.querySelector("#setAutoSync").onchange = saveSettings;
  m.querySelector("#setClose").onclick = closeModal;
  m.querySelector("#setResync").onclick = () => { closeModal(); runIndex(true, null, { manual: true }); };
  m.querySelector("#setFullSync").onclick = () => { closeModal(); runIndex(false); };
  m.querySelector("#setLock").onclick = () => { closeModal(); lockApp(); };
  m.querySelector("#setAccounts").onclick = () => { closeModal(); openAccounts(); };
  if (m.querySelector("#setTransfer")) m.querySelector("#setTransfer").onclick = () => { closeModal(); openTransferDialog(); };
  if (m.querySelector("#setTempEnd")) m.querySelector("#setTempEnd").onclick = () => { closeModal(); endTempLogin(); };
  m.querySelector("#setLogout").onclick = () => { closeModal(); if (state.tempMode) endTempLogin(); else logoutFlow(); };
  bindShortcutSettings(m);
  m.querySelector("#shortcutReset").onclick = () => {
    recordingShortcut = null;
    shortcutsMap = shouldPersist(state.tempMode) ? saveShortcuts(localStorage, defaultShortcuts()) : defaultShortcuts();
    bindShortcutSettings(m);
    const err = m.querySelector("#shortcutErr");
    if (err) err.textContent = "";
    toast("快捷鍵已還原預設。");
  };
  bindInstallButtons(m);
  refreshStorageInfo();
  if (m.querySelector("#setStaging")) m.querySelector("#setStaging").onclick = () => { closeModal(); setView("staging"); };
  if (m.querySelector("#setClearStaging")) m.querySelector("#setClearStaging").onclick = () => { closeModal(); clearStagingAll(); };
  m.querySelector("#setExport").onclick = exportIndex;
  const picker = m.querySelector("#importPicker");
  m.querySelector("#setImport").onclick = () => picker.click();
  picker.onchange = () => { if (picker.files[0]) importIndex(picker.files[0]); };
}
function exportIndex() {
  const data = {
    app: "PaperHarbour", version: VERSION, exportedAt: new Date().toISOString(),
    account: { id: state.accountId, name: accountDisplayName(state.me) },
    folders: [...state.folders.values()],
    files: [...state.files.values()].map((f) => ({
      id: f.id, folderId: f.folderId, tags: f.tags, star: f.star,
      sourceId: f.sourceId, topicId: f.topicId, topicTitle: f.topicTitle,
      alias: f.alias, displayName: f.displayName, trashed: f.trashed, missing: !!f.missing,
      deleteReason: f.deleteReason || null,
      packId: f.packId || null, packZipName: f.packZipName || "", packZipFileId: f.packZipFileId || null,
      packTrashedAt: f.packTrashedAt || null, packExpiresAt: f.packExpiresAt || null,
      packPurgeFailed: !!f.packPurgeFailed,
    })),
    sources: state.sources,
  };
  saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    "paperharbour-index-" + fmtDate(Date.now()) + ".json");
  toast("索引已匯出。");
}
async function importIndex(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== "PaperHarbour") throw new Error("不是 PaperHarbour 索引檔。");
    const ok = await confirmDialog("匯入索引？",
      "將以匯入檔的資料夾、標籤、星標、別名覆蓋目前設定（匯出於 " + esc(data.exportedAt || "未知時間") + "）。", "匯入");
    if (!ok) return;
    for (const folder of data.folders || []) {
      folder.accountId = state.accountId;
      state.folders.set(folder.id, folder);
      await idb.put("folders", folder);
    }
    const changed = [];
    for (const rec of data.files || []) {
      const f = state.files.get(rec.id);
      if (!f) continue;
      f.folderId = rec.folderId; f.tags = rec.tags || []; f.star = !!rec.star;
      f.alias = rec.alias || ""; f.displayName = rec.displayName || ""; f.trashed = !!rec.trashed; f.missing = !!rec.missing;
      f.deleteReason = normalizeDeleteReason(rec.deleteReason);
      f.packId = rec.packId || null; f.packZipName = rec.packZipName || "";
      f.packZipFileId = rec.packZipFileId || null;
      f.packTrashedAt = rec.packTrashedAt || null; f.packExpiresAt = rec.packExpiresAt || null;
      f.packPurgeFailed = !!rec.packPurgeFailed;
      refreshSearchText(f);
      changed.push(f);
    }
    await idb.putMany("files", changed);
    closeModal(); renderAll();
    toast("匯入完成，更新了 " + changed.length + " 個檔案的整理資料。");
  } catch (e) { notifyFailure("匯入索引", file.name, e && e.message || e); toast("匯入失敗。"); }
}
let idleTimer = null;
let lastActivityAt = Date.now();
let idleLockPending = false;
let idleLockGraceTimer = null;
function resetIdleTimer() {
  clearTimeout(idleTimer);
  clearTimeout(idleLockGraceTimer); idleLockGraceTimer = null;
  lastActivityAt = Date.now();
  idleLockPending = false;
  const mins = state.settings.idleMinutes;
  if (!mins || $("appScreen").classList.contains("hidden")) return;
  idleTimer = setTimeout(checkIdleLock, mins * 60 * 1000);
}
function checkIdleLock() {
  if (state.locked || $("appScreen").classList.contains("hidden")) return;
  const decision = idleLockDecision({
    idleMinutes: state.settings.idleMinutes,
    lastActivityAt, now: Date.now(), activeTasks: hasActiveTasks(state),
  });
  if (decision === "defer-task") {
    // 任務進行中不自動鎖定，待任務完成（refreshLockTaskStatus）後補鎖；
    // 定期覆核作後備，避免完成通知遺漏時無限不鎖。
    idleLockPending = true;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(checkIdleLock, 5000);
  } else if (decision === "lock") {
    idleLockPending = false;
    lockApp();
  }
}
function maybeLockAfterTasks() {
  if (!idleLockPending || state.locked || hasActiveTasks(state)) return;
  if (idleLockGraceTimer) return;
  // 短暫寬限，讓最後一個下載觸發先交予瀏覽器，再補行鎖定。
  idleLockGraceTimer = setTimeout(() => {
    idleLockGraceTimer = null;
    checkIdleLock();
  }, 1500);
}
let lockStatusTimer = null;
function refreshLockTaskStatus() {
  const el = $("lockTaskStatus");
  if (!el) { maybeLockAfterTasks(); return; }
  const text = state.locked ? lockTaskStatusText(state) : "";
  el.textContent = text;
  el.classList.toggle("hidden", !text);
  maybeLockAfterTasks();
}
function stopLockStatusTimer() {
  if (lockStatusTimer) { clearInterval(lockStatusTimer); lockStatusTimer = null; }
  refreshLockTaskStatus();
}
function lockApp() {
  if (state.locked) return;
  if (!state.tempMode && !hasVault()) { toast("尚未儲存登入資料，無法鎖定；可於設定登出。"); return; }
  clearTimeout(idleTimer);
  stopAutoSync(); // 只停止排程新的自動更新；已開始的任務照常完成
  state.locked = true;
  state.lockedAt = Date.now();
  document.body.classList.add("locked");
  $("appScreen").classList.add("hidden");
  $("authScreen").classList.remove("hidden");
  // 清除解鎖密碼與已解密 vault；保留 client、帳戶與任務狀態，
  // 令上載／壓縮／移動／下載／索引在鎖定畫面後繼續，不斷連接。
  state.vaultPassword = null; state.vault = null; state.creds = null;
  renderAuth();
  renderInstallHint();
  authMsg((state.tempMode ? "已鎖定，請輸入轉移密碼解鎖。" : "已鎖定，請輸入密碼解鎖。") + manualLockHint(state));
  refreshLockTaskStatus();
  stopLockStatusTimer();
  lockStatusTimer = setInterval(refreshLockTaskStatus, 1000);
}
function finishUnlock() {
  state.locked = false;
  state.lockedAt = 0;
  document.body.classList.remove("locked");
  stopLockStatusTimer();
  $("authScreen").classList.add("hidden");
  $("appScreen").classList.remove("hidden");
  authMsg("");
  renderAccountBtn();
  renderNoticeBar();
  if (!state.tempMode) loadStaging().then(() => renderAll());
  renderAll();
  renderQueue();
  resetIdleTimer();
  scheduleAutoSync();
  checkPackExpiry();
  maybeAutoSync();
}
async function logoutFlow() {
  if (state.tempMode) { endTempLogin(); return; }
  const m = openModal("<h3>登出目前帳戶</h3><p class='muted'>將清除此帳戶在此裝置的登入資料與索引。Telegram 上的檔案不受影響。</p>" +
    '<div class="checkRow"><input type="checkbox" id="revokeSession"><span>同時撤銷此 Telegram session</span></div>' +
    '<div class="actions"><button id="loCancel">取消</button><button class="danger" id="loOk">登出</button></div>');
  m.querySelector("#loCancel").onclick = closeModal;
  m.querySelector("#loOk").onclick = async () => {
    const revoke = m.querySelector("#revokeSession").checked;
    closeModal();
    const id = state.accountId;
    stopAutoSync(); state.indexCancel = true;
    try { if (revoke && state.client) await state.client.logOut(); } catch (e) {}
    try { if (state.client) await state.client.disconnect(); } catch (e) {}
    state.client = null;
    await deleteAccountData(id);
    if (state.vault) state.vault = removeAccount(state.vault, id);
    const remaining = state.vault ? state.vault.accounts : [];
    if (remaining.length && state.vaultPassword) {
      await vaultSave(state.vaultPassword, state.vault);
      const next = activeAccount(state.vault);
      resetAccountState();
      await connect(next.creds, false);
    } else {
      localStorage.removeItem("ph_vault");
      await new Promise((res) => { const r = indexedDB.deleteDatabase("paperharbour"); r.onsuccess = r.onerror = r.onblocked = () => res(); });
    await new Promise((res) => { const r = indexedDB.deleteDatabase(STAGING_DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => res(); });
      location.reload();
    }
  };
}


/* ---------------- PWA 安裝 / 更新 ---------------- */
let deferredInstallPrompt = null;
function isStandaloneApp() {
  return isStandaloneDisplay({
    displayModeStandalone: !!(window.matchMedia && matchMedia("(display-mode: standalone)").matches),
    navigatorStandalone: !!navigator.standalone,
  });
}
function installHintHtml() {
  if (isStandaloneApp()) return "";
  if (deferredInstallPrompt) return '<button data-install-app="1">安裝 PaperHarbour</button>';
  if (isIosDevice({ userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints })) {
    return '<p class="muted">安裝：分享 → 加入主畫面</p>';
  }
  return '<p class="muted">可由瀏覽器選單安裝。</p>';
}
function bindInstallButtons(root) {
  (root || document).querySelectorAll("[data-install-app]").forEach((btn) => {
    btn.onclick = async () => {
      if (!deferredInstallPrompt) return;
      const promptEvent = deferredInstallPrompt;
      deferredInstallPrompt = null;
      renderInstallHint();
      try {
        await promptEvent.prompt();
        await promptEvent.userChoice;
      } catch (e) {}
      renderInstallHint();
    };
  });
}
function renderInstallHint() {
  const el = $("installHint");
  if (!el) return;
  const html = isStandaloneApp() ? "" :
    (deferredInstallPrompt || isIosDevice({ userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints })
      ? installHintHtml() : "");
  el.innerHTML = html;
  el.classList.toggle("hidden", !html);
  bindInstallButtons(el);
}
function showUpdateBanner() {
  const el = $("updateBanner");
  if (el) el.classList.remove("hidden");
}
function setupPwa() {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    renderInstallHint();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    renderInstallHint();
  });
  const reloadBtn = $("updateReloadBtn");
  if (reloadBtn) reloadBtn.onclick = () => location.reload();
  renderInstallHint();
  if (!("serviceWorker" in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register("sw.js", { scope: "./" }).then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner();
    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) showUpdateBanner();
      });
    });
  }).catch(() => {});
}

/* ---------------- 初始化 ---------------- */
async function init() {
  // Android 系統分享跳轉：?view=staging&shared=1，登入／解鎖後進入暫存區。
  try {
    const params = new URLSearchParams(location.search);
    if (params.get("view") === "staging") {
      state.pendingStagingView = true;
      state.sharedResult = params.get("shared") || "";
      history.replaceState(null, "", location.pathname);
    }
  } catch (e) {}
  setupLayoutResizers();
  setupFileSelection();
  setupShortcuts();
  setupPwa();
  applyTheme();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  // 本機索引儲存延至正常登入才開啟；臨時登入全程不開啟、不寫入。
  renderAuth();
  renderInstallHint();
  $("themeBtn").onclick = async () => {
    state.settings.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    await idb.setMeta("settings", state.settings);
    applyTheme();
  };
  $("lockBtn").innerHTML = icon("lock");
  $("settingsBtn").innerHTML = icon("gear");
  $("lockBtn").onclick = lockApp;
  if ($("tempEndBtn")) $("tempEndBtn").onclick = endTempLogin;
  $("accountBtn").onclick = openAccounts;
  $("noticeBtn").onclick = () => { state.noticeCollapsed = !state.noticeCollapsed; renderNoticeBar(); };
  renderNoticeBar();
  $("settingsBtn").onclick = openSettings;
  let searchTimer = null;
  $("searchInput").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value.trim();
      state.selected.clear();
      renderToolbar(); renderFiles();
    }, 180);
  });
  $("filePicker").addEventListener("change", (e) => {
    if (state.view === "staging") addFilesToStaging(e.target.files);
    else queueUploads(e.target.files);
    e.target.value = "";
  });
  $("stagingPicker").addEventListener("change", (e) => {
    addFilesToStaging(e.target.files);
    e.target.value = "";
  });
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if ($("appScreen").classList.contains("hidden")) return;
    e.preventDefault(); dragDepth++;
    $("dropOverlay").textContent = state.view === "staging" ? "放開以加入暫存區" : "放開以上載檔案";
    $("dropOverlay").classList.remove("hidden");
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $("dropOverlay").classList.add("hidden");
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault(); dragDepth = 0;
    $("dropOverlay").classList.add("hidden");
    if ($("appScreen").classList.contains("hidden")) return;
    if (e.dataTransfer && e.dataTransfer.files.length) {
      if (state.view === "staging") addFilesToStaging(e.dataTransfer.files);
      else queueUploads(e.dataTransfer.files);
    }
  });
  ["pointerdown", "keydown"].forEach((ev) =>
    window.addEventListener(ev, () => resetIdleTimer(), { passive: true }));
  // 回到前景時如已超過自動更新間隔，立即補行增量更新一次（背景分頁計時器會被瀏覽器延遲）
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !state.locked) { checkPackExpiry(); maybeAutoSync(); } });
  window.addEventListener("focus", () => { if (!state.locked) { checkPackExpiry(); maybeAutoSync(); } });
  window.addEventListener("resize", () => { applyLayoutWidths(); renderDetail(); });
}
init().catch((e) => { authMsg("初始化失敗：" + (e && e.message || e), true); });
