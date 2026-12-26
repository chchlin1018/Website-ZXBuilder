// live-links.cjs 之單測:純函式 selectLinks 逐判定正負控;設 FIRESTORE_EMULATOR_HOST 時另跑一輪模擬器端到端(寫種子 → 執行腳本 → 讀 TSV 與 stdout)。
// 跑法:node --test .github/scripts/live-links.test.cjs(模擬器輪:firebase emulators:exec --only firestore "node --test …")
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { selectLinks } = require("./live-links.cjs");

const NOW = 1_800_000_000;
const hex32 = () => crypto.randomBytes(16).toString("hex");
const SHA = "a".repeat(64);
const file = (o = {}) => ({ active: true, releaseTag: "r8-test", sha256: SHA, ...o });
const grant = (o = {}) => {
  const p = o.path || hex32();
  return { id: o.id || "G1", data: { status: "active", startAt: NOW - 60, endAt: NOW + 600, fileIds: ["F1"], dlLinks: [{ fileId: "F1", path: p, asset: "ZXBuilder2027_Normal_v5.8.1.1-r8_Setup_Pre-Beta.msi" }], ...o.data } };
};
const files = (m = { F1: file() }) => new Map(Object.entries(m));

test("正控:開放中之紀錄 ⇒ 列出 path · 標籤 · 檔名 · sha256", () => {
  const g = grant();
  const r = selectLinks([g], files(), NOW);
  assert.deepEqual(r.links, [{ path: g.data.dlLinks[0].path, tag: "r8-test", asset: g.data.dlLinks[0].asset, sha256: SHA }]);
  assert.equal(r.recent, 0);
  assert.equal(r.skipped.length, 0);
});

test("窗:未到起時 · 等於迄時 · 已過迄時 ⇒ 不列;過迄時未滿 24 小時計 recent,滿 24 小時不計", () => {
  assert.equal(selectLinks([grant({ data: { startAt: NOW + 1 } })], files(), NOW).links.length, 0);
  const atEnd = selectLinks([grant({ data: { endAt: NOW } })], files(), NOW);
  assert.equal(atEnd.links.length, 0);
  assert.equal(atEnd.recent, 1);
  assert.equal(selectLinks([grant({ data: { endAt: NOW - 3600 } })], files(), NOW).recent, 1);
  assert.equal(selectLinks([grant({ data: { endAt: NOW - 24 * 3600 } })], files(), NOW).recent, 0);
  assert.equal(selectLinks([grant({ data: { endAt: NOW - 24 * 3600 + 1 } })], files(), NOW).recent, 1);
});

test("狀態:closed / revoked / 缺起迄 ⇒ 不列、不計 recent", () => {
  for (const data of [{ status: "closed" }, { status: "revoked" }, { startAt: undefined }, { endAt: "x" }]) {
    const r = selectLinks([grant({ data })], files(), NOW);
    assert.equal(r.links.length + r.recent, 0, JSON.stringify(data));
  }
});

test("逐欄負控:檔不在紀錄 · path 不合式 · 檔名不合式 · 檔下架 / 不存在 · 標籤 / sha256 不合式 ⇒ 略過並具名", () => {
  const cases = [
    [grant({ data: { fileIds: ["F2"] } }), files(), "file-not-in-grant"],
    [grant({ path: "ABCDEF0123456789abcdef0123456789" }), files(), "bad-path"],
    [grant({ path: hex32().slice(0, 31) }), files(), "bad-path"],
    [grant({ data: { dlLinks: [{ fileId: "F1", path: hex32(), asset: "../x.msi" }] } }), files(), "bad-asset"],
    [grant({ data: { dlLinks: [{ fileId: "F1", path: hex32(), asset: "a b.msi" }] } }), files(), "bad-asset"],
    [grant({ data: { dlLinks: [{ fileId: "F1", path: hex32(), asset: "*.msi" }] } }), files(), "bad-asset"],
    [grant({ data: { dlLinks: [{ fileId: "F1", path: hex32(), asset: "a/b.msi" }] } }), files(), "bad-asset"],
    [grant(), files({ F1: file({ active: false }) }), "file-inactive"],
    [grant(), files({}), "file-inactive"],
    [grant(), files({ F1: file({ releaseTag: "a b" }) }), "bad-tag"],
    [grant(), files({ F1: file({ sha256: "A".repeat(64) }) }), "bad-sha256"],
  ];
  for (const [g, f, why] of cases) {
    const r = selectLinks([g], f, NOW);
    assert.equal(r.links.length, 0, why);
    assert.deepEqual(r.skipped.map((s) => s.why), [why]);
  }
});

test("發行標籤:有欄照用 · 缺欄由 version + lane 推出 · 缺欄推不出略過(no-tag)· 負控 lane 值域外必略過", () => {
  const g = grant();
  // 有欄:照用 releaseTag,即使 version / lane 可推出別的值
  assert.equal(selectLinks([g], files({ F1: file({ version: "6.0.0.0", lane: "Normal" }) }), NOW).links[0].tag, "r8-test");
  // 缺欄推得
  assert.equal(selectLinks([g], files({ F1: file({ releaseTag: undefined, version: "6.0.0.0", lane: "Normal" }) }), NOW).links[0].tag, "v6.0.0.0-normal");
  assert.equal(selectLinks([g], files({ F1: file({ releaseTag: "", version: "6.0.0.0-r2", lane: "AirGap" }) }), NOW).links[0].tag, "v6.0.0.0-r2-airgap");
  // 缺欄推不出:version 缺 · version 非四段 · lane 缺
  for (const o of [{ lane: "Normal" }, { version: "6.0", lane: "Normal" }, { version: "6.0.0.0" }]) {
    const r = selectLinks([g], files({ F1: file({ releaseTag: undefined, ...o }) }), NOW);
    assert.equal(r.links.length, 0, JSON.stringify(o));
    assert.deepEqual(r.skipped.map((s) => s.why), ["no-tag"], JSON.stringify(o));
  }
  // 負控:lane 值域外(大小寫不同亦算)必略過
  for (const lane of ["Beta", "normal", "Debug"]) {
    const r = selectLinks([g], files({ F1: file({ releaseTag: undefined, version: "6.0.0.0", lane }) }), NOW);
    assert.deepEqual(r.skipped.map((s) => s.why), ["no-tag"], lane);
  }
});

test("同一 path 出現於兩筆紀錄 ⇒ 只列一次;兩檔兩 path ⇒ 兩列", () => {
  const p = hex32();
  assert.equal(selectLinks([grant({ id: "G1", path: p }), grant({ id: "G2", path: p })], files(), NOW).links.length, 1);
  const g = grant({ data: { fileIds: ["F1", "F2"], dlLinks: [{ fileId: "F1", path: hex32(), asset: "a.msi" }, { fileId: "F2", path: hex32(), asset: "b.msi" }] } });
  assert.equal(selectLinks([g], files({ F1: file(), F2: file() }), NOW).links.length, 2);
});

test("模擬器端到端:寫種子 → 執行腳本 ⇒ TSV 只含開放中之列;stdout 之 path 只出現在遮蔽行", { skip: !process.env.FIRESTORE_EMULATOR_HOST && "未設 FIRESTORE_EMULATOR_HOST" }, async () => {
  const projectId = "demo-zx-live-links";
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  const db = getFirestore(initializeApp({ projectId }, "seed"));
  const now = Math.floor(Date.now() / 1000);
  const pOpen = hex32(), pEnded = hex32(), pFuture = hex32();
  const asset = "ZXBuilder2027_Normal_v5.8.1.1-r8_Setup_Pre-Beta.msi";
  await db.collection("dl_files").doc("F-E2E").set(file({ releaseTag: "r8-e2e" }));
  await db.collection("dl_grants").doc("G-open").set({ status: "active", startAt: now - 60, endAt: now + 600, fileIds: ["F-E2E"], dlLinks: [{ fileId: "F-E2E", path: pOpen, asset }] });
  await db.collection("dl_grants").doc("G-ended").set({ status: "active", startAt: now - 7200, endAt: now - 600, fileIds: ["F-E2E"], dlLinks: [{ fileId: "F-E2E", path: pEnded, asset }] });
  await db.collection("dl_grants").doc("G-future").set({ status: "active", startAt: now + 600, endAt: now + 1200, fileIds: ["F-E2E"], dlLinks: [{ fileId: "F-E2E", path: pFuture, asset }] });
  await db.collection("dl_grants").doc("G-revoked").set({ status: "revoked", startAt: now - 60, endAt: now + 600, fileIds: ["F-E2E"], dlLinks: [{ fileId: "F-E2E", path: hex32(), asset }] });
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "live-links-")), "links.tsv");
  const stdout = execFileSync(process.execPath, [path.join(__dirname, "live-links.cjs"), out, "--project", projectId], { encoding: "utf8", env: process.env });
  assert.equal(fs.readFileSync(out, "utf8"), `${pOpen}\tr8-e2e\t${asset}\t${SHA}\n`);
  const lines = stdout.trim().split(/\r?\n/);
  assert.equal(lines[lines.length - 1], "live=1 recent=1 skipped=0");
  assert.deepEqual(lines.filter((l) => l.includes(pOpen)), [`::add-mask::${pOpen}`]);
  assert.ok(!stdout.includes(pEnded) && !stdout.includes(pFuture));
});
