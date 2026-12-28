import assert from "node:assert";
import { readFileSync } from "node:fs";
import { menuPosition, categoryMenuItems, topicMenuItems, fileMenuItems, resolveFileMenuSelection } from "./contextmenu.js";
import { bindCategoryTree } from "./categories.js";
import { JSDOM } from "jsdom";
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
const ids = (items) => items.map((i) => i.id).join(",");

// 定位：正常貼游標、右下邊界翻向、永遠喺畫面內
let p = menuPosition(100, 100, 200, 180, 1280, 800);
ok(p.left === 100 && p.top === 100, "正常位置");
p = menuPosition(1200, 700, 200, 180, 1280, 800);
ok(p.left === 1000 && p.top === 520, "右下翻向");
p = menuPosition(1279, 799, 200, 180, 1280, 800);
ok(p.left + 200 <= 1280 - 8 && p.top + 180 <= 800 - 8, "唔超出畫面");
p = menuPosition(0, 0, 200, 180, 1280, 800);
ok(p.left >= 8 && p.top >= 8, "左上留邊距");

// 分類選單項目：有權限 group 直接開 sub group、啟用停用、清除
ok(ids(categoryMenuItems({ isMe: false, enabled: true, cleared: false, canCreate: true }))
  === "createTopic,disable,update,reindex,clear", "有權限已啟用 group");
ok(ids(categoryMenuItems({ isMe: false, enabled: false, cleared: false, canCreate: false }))
  === "enable,clear", "未啟用無權限");
ok(ids(categoryMenuItems({ isMe: false, enabled: false, cleared: true, canCreate: true }))
  === "createTopic,enable,reindex,clear", "已清除可重新索引");
ok(ids(categoryMenuItems({ isMe: true, enabled: true, cleared: false, canCreate: false }))
  === "update,reindex,clear", "已儲存訊息無停用");
ok(categoryMenuItems({ isMe: false, enabled: true, cleared: false, canCreate: false })
  .find((i) => i.id === "clear").danger === true, "清除索引危險色");
ok(ids(topicMenuItems({ cleared: false, canCreate: true })) === "open,createTopic,update,clear", "話題選單");
ok(ids(topicMenuItems({ cleared: true, canCreate: false })) === "open,reindex,clear", "已清除話題選單");


// 檔案選單：單檔短標籤＋圖示、多選入口；批次只列可批次動作
const single = fileMenuItems({ count: 1, canShare: true, multiSelect: false });
ok(ids(single) === "preview,download,share,rename,alias,move,realMove,tag,star,multi,trash", "單檔選單項目");
ok(single.every((i) => i.icon && i.label.length <= 5), "單檔短標籤加圖示");
ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(single.map((i) => i.label).join("")), "標籤無 emoji");
const batch = fileMenuItems({ count: 3, canShare: true, multiSelect: true });
ok(ids(batch) === "download,zip,share,move,realMove,tag,star,trash", "批次選單項目");
ok(ids(fileMenuItems({ count: 2, trashed: true, multiSelect: true })) === "restore,purge", "回收站批次選單");
ok(ids(fileMenuItems({ count: 1, missing: true })) === "purgeRecord", "已刪除單檔選單");
ok(ids(fileMenuItems({ count: 1, canShare: false, multiSelect: true })).includes("multi") === false, "多選模式無重複多選項");

// 右擊目標：已選多個撳中其一，套用到全部；撳中未選，先改選該檔
let r = resolveFileMenuSelection(new Set(["a", "b", "c"]), "b", false);
ok(r.ids.join(",") === "a,b,c" && r.changed === false, "右擊已選批次套用");
r = resolveFileMenuSelection(new Set(["a", "b"]), "z", false);
ok(r.ids.join(",") === "z" && r.changed === true, "右擊未選改選該檔");
r = resolveFileMenuSelection(new Set(["a", "b"]), "a", true);
ok(r.ids.join(",") === "a" && r.changed === true, "詳情更多只套用單檔");
r = resolveFileMenuSelection(new Set(["a"]), "a", false);
ok(r.ids.join(",") === "a" && r.changed === false, "單選不變");

// 右擊分類行開子選單並阻止瀏覽器選單；••• 貼行開；右擊話題行
const dom = new JSDOM(`<div id="root">
  <div class="catRow"><button data-cat="-1001">群組</button>
  <button data-cat-menu="-1001">•••</button></div>
  <button data-cat-topic="-1001:42" data-topic-enabled="1">話題<span data-topic-menu="-1001:42">•••</span></button>
</div>`);
const root = dom.window.document.getElementById("root");
const calls = [];
bindCategoryTree(root, {
  onCategory: (id) => calls.push(["cat", id]),
  onTopic: () => calls.push(["topic"]),
  onEnableCategory: () => {}, onToggleExpand: () => {}, onToggleSource: () => {},
  onToggleDisabled: () => {}, onCreateTopic: () => {},
  onCategoryMenu: (id, x, y) => calls.push(["catMenu", id, x, y]),
  onTopicMenu: (id, t, x, y) => calls.push(["topicMenu", id, t, x, y]),
});
const ev = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 200 });
root.querySelector("[data-cat]").dispatchEvent(ev);
ok(ev.defaultPrevented, "右擊阻止瀏覽器選單");
ok(JSON.stringify(calls.pop()) === JSON.stringify(["catMenu", "-1001", 300, 200]), "右擊分類行開選單");
const ev2 = new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 60 });
root.querySelector("[data-cat-topic]").dispatchEvent(ev2);
ok(ev2.defaultPrevented && JSON.stringify(calls.pop()) === JSON.stringify(["topicMenu", "-1001", 42, 50, 60]), "右擊話題行開選單");
root.querySelector("[data-cat-menu]").click();
ok(calls.pop()[0] === "catMenu", "••• 開子選單");

// 接線核對：主程式用子選單、唔再全畫面分類彈窗、Esc/點外/捲動關閉
const main = readFileSync(new URL("./main.js", import.meta.url), "utf8");
ok(main.includes("showContextMenu(items, x, y"), "分類用子選單");
ok(!main.includes('id="cmClear"') && !main.includes('id="tmClear"'), "無全畫面分類彈窗");
ok(main.includes('e.key === "Escape"') && main.includes('"scroll", onScroll'), "Esc/捲動關閉");
ok(main.includes("fileMenu(e, f)"), "檔案卡右擊選單");
ok(main.includes("resolveFileMenuSelection(state.selected, f.id"), "右擊批次目標接線");
ok(main.includes("downloadMany(files") && main.includes("shareTelegramFiles(files)") && main.includes("moveFiles(files)") && main.includes("realMove(files)"), "批次動作套用到全部已選");
ok(main.includes("longPressAction({ multiSelect: state.multiSelect })") && !main.includes("長按檔案開啟動作選單"), "手機長按入多選、不開動作選單");
ok(main.includes('act === "multi"') && main.includes("enterMultiSelect()"), "選單多選入口");
ok(main.includes("dist > 10") && main.includes("移動即捲動，取消長按"), "移動取消長按");
ok(main.includes("icon(it.icon, 18)"), "選單 SVG 圖示加文字");
ok(!main.includes("虛擬改名") && !main.includes("移動到資料夾") && !main.includes("移至回收站</button>"), "主要掣短表述");
const tpl = readFileSync(new URL("./index_template.html", import.meta.url), "utf8");
ok(tpl.includes("app.js?v=1.26.4"), "版本標記");
ok(tpl.includes(".menuPop.sheet") && tpl.includes(".menuTitle"), "底部選單樣式");

console.log(`contextmenu tests: ${n} pass`);
