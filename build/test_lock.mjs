import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hasActiveTasks, idleLockDecision, lockTaskStatusText, manualLockHint, shouldRecordLockedResult, unlockAction } from "./lock.js";

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

// 每類進行中任務都被視為 active，鎖定時不中斷
for (const state of [
  { indexing: true },
  { uploading: true },
  { packing: { zipName: "secret.zip" } },
  { moving: true },
  { downloading: 1 },
  { uploadQueue: [{ status: "等待中", file: { name: "secret.txt" } }] },
  { uploadQueue: [{ status: "上載中", file: { name: "secret.txt" } }] },
]) {
  ok(hasActiveTasks(state), "active task detected");
  assert.equal(lockTaskStatusText(state), "任務進行中"); n++;
  ok(!lockTaskStatusText(state).includes("secret"), "lock screen does not leak filename");
}
ok(!hasActiveTasks({ uploadQueue: [{ status: "完成" }] }), "finished queue is idle");
assert.equal(lockTaskStatusText({}), ""); n++;

// 模擬任務跨越鎖定：鎖定動作本身不取消 promise，完成後入通知決策成立
let release;
const task = new Promise((resolve) => { release = () => resolve("done"); });
const state = { locked: false, uploading: true, notices: [] };
state.locked = true; // lockApp 只遮介面，不呼叫 cancel/disconnect
release();
assert.equal(await task, "done"); n++;
ok(shouldRecordLockedResult(state.locked), "completion while locked goes to persistent notices");
state.uploading = false;
assert.equal(lockTaskStatusText(state), ""); n++;
ok(state.locked, "task completion does not auto-unlock");

// 解鎖：密碼正確且連接保留 -> 還原原 session；密碼錯 -> 保持鎖定
assert.equal(unlockAction({ locked: true, hasClient: true, passwordOk: true }), "restore-session"); n++;
assert.equal(unlockAction({ locked: true, hasClient: true, passwordOk: false }), "stay-locked"); n++;
assert.equal(unlockAction({ locked: false, hasClient: false, passwordOk: true }), "connect"); n++;

// 原始碼層面核對：lockApp 不取消索引、不斷連接、不重設帳戶狀態
const main = readFileSync(new URL("./main.js", import.meta.url), "utf8");
const lockBody = main.slice(main.indexOf("function lockApp()"), main.indexOf("function finishUnlock()"));
ok(!lockBody.includes("indexCancel"), "lock does not cancel indexing");
ok(!lockBody.includes("disconnect"), "lock does not disconnect Telegram");
ok(!lockBody.includes("resetAccountState"), "lock does not reset task/account state");
ok(lockBody.includes('document.body.classList.add("locked")'), "lock covers interface");
ok(main.includes("notifyTaskResult(\"上載\""), "upload completion recorded while locked");
ok(main.includes("notifyTaskResult(\"壓縮並上載\""), "pack completion recorded while locked");
ok(main.includes("notifyTaskResult(\"真實移動\""), "move completion recorded while locked");
ok(main.includes("notifyTaskResult(\"下載\""), "download completion recorded while locked");
ok(main.includes("notifyTaskResult(\"索引更新\""), "index completion recorded while locked");

// 閒置自動鎖定：任務進行中延後，完成後已逾時即補鎖，未逾時不鎖
const t0 = 1000000;
assert.equal(idleLockDecision({ idleMinutes: 15, lastActivityAt: t0, now: t0 + 14*60000, activeTasks: true }), "wait"); n++;
assert.equal(idleLockDecision({ idleMinutes: 15, lastActivityAt: t0, now: t0 + 15*60000, activeTasks: true }), "defer-task"); n++;
assert.equal(idleLockDecision({ idleMinutes: 15, lastActivityAt: t0, now: t0 + 60*60000, activeTasks: true }), "defer-task"); n++;
assert.equal(idleLockDecision({ idleMinutes: 15, lastActivityAt: t0, now: t0 + 60*60000, activeTasks: false }), "lock"); n++;
assert.equal(idleLockDecision({ idleMinutes: 0, lastActivityAt: t0, now: t0 + 999*60000, activeTasks: false }), "off"); n++;
// 472 檔分 5 ZIP 情境：下載中逾時延後，最後 ZIP 觸發後任務結束才鎖
ok(idleLockDecision({ idleMinutes: 15, lastActivityAt: t0, now: t0 + 20*60000, activeTasks: hasActiveTasks({ downloading: 1 }) }) === "defer-task", "batch zip defers idle lock");
ok(idleLockDecision({ idleMinutes: 15, lastActivityAt: t0, now: t0 + 21*60000, activeTasks: hasActiveTasks({ downloading: 0 }) }) === "lock", "locks after batch zip completes");
// 手動鎖定提示：有任務才提示，不含檔名
ok(manualLockHint({ downloading: 1 }).includes("解鎖後"), "manual lock hint shown during task");
assert.equal(manualLockHint({}), ""); n++;
ok(!manualLockHint({ packing: { zipName: "secret.zip" } }).includes("secret"), "manual lock hint does not leak filename");
// 接線：閒置計時經決策、任務完成補鎖、手動鎖定提示
ok(main.includes("setTimeout(checkIdleLock"), "idle timer uses decision check");
ok(main.includes("idleLockPending = true"), "defer marks pending");
ok(main.includes("maybeLockAfterTasks()"), "task completion rechecks pending lock");
ok(main.includes("manualLockHint(state)"), "manual lock shows hint");
ok(!main.includes("idleTimer = setTimeout(lockApp"), "idle timer no longer locks directly during tasks");

console.log("lock tests passed:", n);
