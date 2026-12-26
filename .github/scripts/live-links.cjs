#!/usr/bin/env node
// 官網部署工作之選列步:讀 Firestore 開放紀錄,列出此刻要放上站之限時下載檔。
// 唯一來源 = dl_grants(status=active 且 startAt ≤ 現在 < endAt)之 dlLinks[{fileId, path, asset}] + dl_files/<fileId>(releaseTag · sha256 · active)。
// 發行標籤:檔案紀錄有 releaseTag 照用;缺時由 version + lane 推出 v<version>-<lane 小寫>(如 v6.0.0.0-normal);推不出則略過(why=no-tag)。
// 輸出:<out> 檔 = 每列「path \t releaseTag \t asset \t sha256」(部署工作據此自私有庫取檔、驗 sha256、放到 _site/d/<path>/<asset>);
//       stdout = 每個 path 一行 ::add-mask::(GitHub 遮蔽,紀錄中不再出現)+ 一行彙總 `live=N recent=M skipped=K`。
// 紀錄只印 path 之 sha256 前 8 碼與檔名。recent = 已過迄時未滿 24 小時之紀錄數(排程據此決定要不要再部署一次以移除檔)。
// 用法:node live-links.cjs <out.tsv> [--project <id>](憑證 = 應用程式預設憑證;本機測試設 FIRESTORE_EMULATOR_HOST)
"use strict";
const crypto = require("crypto");
const fs = require("fs");

const PATH_RE = /^[0-9a-f]{32}$/;                 // 同函式端 core.js WWW_PATH_RE
const ASSET_RE = /^[A-Za-z0-9._+()-]{1,200}$/;    // 比函式端嚴:要交給 gh release download -p(樣式比對),⛔ 空白與萬用字元
const TAG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^\d+\.\d+\.\d+\.\d+(-r\d+)?$/;   // 四段版號,可帶 -r<n>
const LANES = { Normal: "normal", AirGap: "airgap" };   // 檔案紀錄 lane 之值域(授權後台只寫這兩值)
const RECENT_SEC = 24 * 3600;
const sha8 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 8);

/** 檔案紀錄之發行標籤:有 releaseTag(非空)照用;缺時由 version + lane 推出;推不出回 null(⛔ 猜)。 */
function tagOf(f) {
  if (f.releaseTag !== undefined && f.releaseTag !== null && f.releaseTag !== "") return f.releaseTag;
  if (typeof f.version !== "string" || !VERSION_RE.test(f.version) || !Object.hasOwn(LANES, f.lane)) return null;
  return `v${f.version}-${LANES[f.lane]}`;
}

/**
 * 純函式(單測用):grants = [{ id, data }],files = Map(fileId → data),now = unix 秒。
 * 回 { links: [{ path, tag, asset, sha256 }], recent, skipped: [{ grant, fileId, why }] }。
 */
function selectLinks(grants, files, now) {
  const links = [];
  const skipped = [];
  const seen = new Set();
  let recent = 0;
  for (const { id, data: g } of grants) {
    if (!g || g.status !== "active" || typeof g.startAt !== "number" || typeof g.endAt !== "number") continue;
    if (now >= g.endAt) {
      if (now - g.endAt < RECENT_SEC && Array.isArray(g.dlLinks) && g.dlLinks.length) recent++;
      continue;
    }
    if (g.startAt > now) continue;
    const fileIds = Array.isArray(g.fileIds) ? g.fileIds : [];
    for (const l of Array.isArray(g.dlLinks) ? g.dlLinks : []) {
      const fileId = l && l.fileId;
      const f = files.get(fileId);
      let tag = null;
      const why = !fileIds.includes(fileId) ? "file-not-in-grant"
        : !(l && PATH_RE.test(l.path)) ? "bad-path"
        : !ASSET_RE.test(l.asset) || l.asset.includes("..") ? "bad-asset"
        : !f || f.active !== true ? "file-inactive"
        : (tag = tagOf(f)) === null ? "no-tag"
        : !TAG_RE.test(String(tag)) ? "bad-tag"
        : !SHA_RE.test(f.sha256 || "") ? "bad-sha256"
        : null;
      if (why) { skipped.push({ grant: id, fileId, why }); continue; }
      if (seen.has(l.path)) continue;   // 同一 path 已列(同檔同連結出現於兩筆紀錄)
      seen.add(l.path);
      links.push({ path: l.path, tag, asset: l.asset, sha256: f.sha256 });
    }
  }
  return { links, recent, skipped };
}

async function main() {
  const out = process.argv[2];
  if (!out) { console.error("用法:node live-links.cjs <out.tsv> [--project <id>]"); process.exit(2); }
  const i = process.argv.indexOf("--project");
  const projectId = i > 0 ? process.argv[i + 1] : process.env.GCLOUD_PROJECT;
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  const db = getFirestore(initializeApp(projectId ? { projectId } : {}));
  const now = Math.floor(Date.now() / 1000);
  const snap = await db.collection("dl_grants").where("status", "==", "active").get();
  const grants = snap.docs.map((d) => ({ id: d.id, data: d.data() }));
  const ids = [...new Set(grants.flatMap((g) => (Array.isArray(g.data.dlLinks) ? g.data.dlLinks.map((l) => l && l.fileId) : [])).filter((x) => typeof x === "string" && x))];
  const files = new Map();
  for (const id of ids) { const d = await db.collection("dl_files").doc(id).get(); if (d.exists) files.set(id, d.data()); }
  const r = selectLinks(grants, files, now);
  for (const l of r.links) console.log(`::add-mask::${l.path}`);
  fs.writeFileSync(out, r.links.map((l) => [l.path, l.tag, l.asset, l.sha256].join("\t") + "\n").join(""));
  for (const l of r.links) console.log(`live path8=${sha8(l.path)} asset=${l.asset}`);
  for (const s of r.skipped) console.log(`::warning::skipped grant=${s.grant} file=${s.fileId} why=${s.why}`);
  console.log(`live=${r.links.length} recent=${r.recent} skipped=${r.skipped.length}`);
}

if (require.main === module) main().catch((e) => { console.error(`失敗:${e && e.message}`); process.exit(1); });
module.exports = { selectLinks, tagOf, PATH_RE, ASSET_RE };
