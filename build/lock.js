// 鎖定只遮蔽介面，不取消任務、不斷 Telegram 連接。
export function hasActiveTasks(state) {
  if (!state) return false;
  if (state.indexing || state.uploading || state.packing || state.moving) return true;
  if (Number(state.downloading || 0) > 0) return true;
  return (state.uploadQueue || []).some((q) => q && (q.status === "等待中" || q.status === "上載中"));
}

export function lockTaskStatusText(state) {
  // 鎖定畫面只顯示這一句，不顯示檔名、分類或進度細節。
  return hasActiveTasks(state) ? "任務進行中" : "";
}

// 閒置自動鎖定決策：任務進行中視為活動，延後至任務完成才鎖，
// 避免下載觸發（瀏覽器下載通知）在鎖定畫面下被延至解鎖。
export function idleLockDecision({ idleMinutes, lastActivityAt, now, activeTasks }) {
  const mins = Number(idleMinutes || 0);
  if (!mins) return "off";
  if (now - Number(lastActivityAt || 0) < mins * 60 * 1000) return "wait";
  return activeTasks ? "defer-task" : "lock";
}

export function manualLockHint(state) {
  return hasActiveTasks(state) ? "任務進行中，下載通知可能於解鎖後顯示。" : "";
}

export function shouldRecordLockedResult(locked) {
  return !!locked;
}

export function unlockAction({ locked, hasClient, passwordOk }) {
  if (!passwordOk) return "stay-locked";
  if (locked && hasClient) return "restore-session";
  return "connect";
}
