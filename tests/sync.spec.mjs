#!/usr/bin/env node
// 名簿の同期テスト（Playwright）。実行: node tests/sync.spec.mjs
// アプリの通信先を、本物の gas_script.js を動かす仮のスプレッドシート（fake-gas.mjs）に
// 差し替えて確かめる。外部への通信はすべて遮断し、本番の名簿には触らない。

import { chromium } from "playwright";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeGas, HEADERS } from "./fake-gas.mjs";

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const GAS_DELAY_MS = 1500; // 送信中に操作する場面を作るための応答待ち

let failures = 0;
function same(actual, expected, message) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) failures++;
    console.log(`  ${ok ? "OK" : "NG"}: ${message}${ok ? "" : `\n      実際: ${JSON.stringify(actual)}\n      期待: ${JSON.stringify(expected)}`}`);
}

const server = http.createServer((req, res) => {
    const file = path.join(ROOT_DIR, decodeURIComponent(new URL(req.url, "http://localhost").pathname));
    const target = file.endsWith(path.sep) ? path.join(file, "index.html") : file;
    if (!target.startsWith(ROOT_DIR) || !fs.existsSync(target)) return res.writeHead(404).end();
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css" };
    res.writeHead(200, { "content-type": types[path.extname(target)] || "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
});
await new Promise((resolve) => server.listen(0, resolve));
const APP_URL = `http://localhost:${server.address().port}/`;

const launchOptions = {};
if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
} else if (process.platform !== "win32" && fs.existsSync("/opt/pw-browsers/chromium")) {
    launchOptions.executablePath = "/opt/pw-browsers/chromium";
}
const browser = await chromium.launch(launchOptions);

const sheetWithoutIds = () => [
    [...HEADERS],
    ["2026/7/24 19:37", "試験一郎", "¥5,000", "", "", "", "", "住所1"],
    ["2026/7/24 19:41", "試験二郎", "¥10,000", "", "", "", "", "住所2"],
    ["", "試験三郎", "¥3,000", "", "", "", "", ""], // 日時が空の行
];

async function openApp(gasRef, { viewport = { width: 1366, height: 900 } } = {}) {
    const context = await browser.newContext({ viewport, serviceWorkers: "block", timezoneId: "Asia/Tokyo", locale: "ja-JP" });
    const page = await context.newPage();
    page.gasDelay = 0;
    page.on("pageerror", (e) => { failures++; console.log(`  NG: 画面でエラー ${e.message}`); });
    page.on("dialog", (d) => d.accept());
    await context.route((url) => url.hostname !== "localhost", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.hostname !== "script.google.com") return route.abort();
        const isPost = request.method() === "POST";
        const body = isPost ? gasRef.gas.post(request.postData()) : gasRef.gas.get(Object.fromEntries(url.searchParams));
        if (isPost && page.gasDelay) await new Promise((r) => setTimeout(r, page.gasDelay));
        await route.fulfill({ headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body }).catch(() => {});
    });
    await page.addInitScript(() => { window.open = () => ({ print() {} }); });
    await page.goto(APP_URL);
    await ready(page);
    return page;
}
const ready = (page) => page.waitForFunction(() => typeof isAppReady !== "undefined" && isAppReady, null, { timeout: 60000 });
const idle = async (page) => {
    await page.waitForTimeout(300);
    await page.waitForFunction(() => !isPushingPendings && !isPullingFromGAS, null, { timeout: 20000 });
    await page.waitForTimeout(100);
};
const pull = async (page) => { await page.evaluate(() => pullNewRecordsFromGAS(true)); await idle(page); };
const stored = (page) => page.evaluate(async () => (await idbGetAllRecords()).map((r) => `${r.name}:${r.sync}`).sort());
const shown = (page) => page.evaluate(() => dbRecords.map((r) => r.name).sort());
const sheetNames = (gas) => gas.people.map((r) => r[1]);
const idOf = (page, name) => page.evaluate((n) => dbRecords.find((r) => r.name === n).id, name);
const removeByName = async (page, name) => {
    const id = await idOf(page, name);
    await page.evaluate((x) => { deleteRecord(x); }, id);
    await page.evaluate(() => confirmDeleteRecord(true));
    await idle(page);
};

const scenarios = {
    async "送信中に「取り消す」を押すと、端末にもシートにも残らない"() {
        const ref = { gas: createFakeGas([[...HEADERS]]) };
        const page = await openApp(ref);
        page.gasDelay = GAS_DELAY_MS;
        await page.fill("#nameInput", "取消太郎");
        await page.fill("#addressInput", "住所9");
        await page.click("#btnPrint");
        await page.click("text=取り消す");
        await page.waitForTimeout(100);
        same(await page.inputValue("#nameInput"), "取消太郎", "打ち直せるよう入力が戻る");
        await idle(page);
        same([await stored(page), sheetNames(ref.gas)], [[], []], "端末とシートの両方から消える");
    },

    async "送信中に直した内容が、端末にもシートにも残る"() {
        const ref = { gas: createFakeGas([[...HEADERS]]) };
        const page = await openApp(ref);
        page.gasDelay = GAS_DELAY_MS;
        await page.fill("#nameInput", "修正前");
        await page.evaluate(() => saveRecord());
        await page.waitForTimeout(300);
        await page.evaluate(() => loadRecordToForm(dbRecords[0].id));
        await page.fill("#nameInput", "修正後");
        await page.evaluate(() => saveRecord());
        await idle(page);
        same([await stored(page), sheetNames(ref.gas)], [["修正後:synced"], ["修正後"]], "直した内容で1件だけ残る");
    },

    async "ID列が空の行を再印刷・削除しても、二重化も復活もしない"() {
        const ref = { gas: createFakeGas(sheetWithoutIds()) };
        const page = await openApp(ref);
        await pull(page);
        await page.evaluate((id) => reprintRecord(id), await idOf(page, "試験一郎"));
        await idle(page);
        same(sheetNames(ref.gas), ["試験一郎", "試験二郎", "試験三郎"], "再印刷で行が増えない");
        await removeByName(page, "試験二郎");
        await pull(page);
        same([sheetNames(ref.gas), await shown(page)], [["試験一郎", "試験三郎"], ["試験一郎", "試験三郎"].sort()], "削除がシートに届き、受信しても戻らない");
    },

    async "旧GAS（IDを振らない版）では送信を保留し、GAS更新後に正しい行へ届く"() {
        const rows = sheetWithoutIds();
        const current = createFakeGas(rows);
        const old = createFakeGas(rows);
        old.context.backfillIds = () => {};
        const ref = { gas: old };
        const page = await openApp(ref);
        await pull(page);
        rows.splice(1, 1); // シート側で先頭の人を削除（行がずれる）
        await pull(page);
        same(await shown(page), ["試験一郎", "試験二郎", "試験三郎"].sort(), "行がずれても重複して取り込まない");

        await page.evaluate((id) => loadRecordToForm(id), await idOf(page, "試験二郎"));
        await page.fill("#nameInput", "試験二郎改");
        await page.evaluate(() => saveRecord());
        await idle(page);
        await removeByName(page, "試験三郎");
        same(sheetNames(old), ["試験二郎", "試験三郎"], "保留中はシートに行を足さない");

        ref.gas = current;
        await pull(page);
        await idle(page);
        same([sheetNames(current), await shown(page)], [["試験二郎改"], ["試験一郎", "試験二郎改"].sort()], "更新後、保留分が正しい行に届く");
    },

    async "v88までに重複して取り込まれた記録が、受信で片付く"() {
        const ref = { gas: createFakeGas(sheetWithoutIds()) };
        const page = await openApp(ref);
        await page.evaluate(async () => {
            const base = { template: "free", name: "試験二郎", amount: "¥10,000", bagNo: "", address: "住所2", kana: "", printed: true, sync: "synced" };
            for (const id of ["rec_res_old1", "rec_res_old2"]) {
                await idbPutRecord({ ...base, id, date: new Date("2026-07-24T19:41:00+09:00").toISOString() });
            }
            // 去年の名簿（今のシートには無い）は消してはいけない
            await idbPutRecord({ ...base, id: "rec_res_last", date: new Date("2025-07-26T19:41:00+09:00").toISOString() });
        });
        await page.reload();
        await ready(page);
        await pull(page);
        same(await shown(page), ["試験一郎", "試験二郎", "試験二郎", "試験三郎"].sort(), "今年の重複だけ消え、去年の記録は残る");
    },

    async "受信しても、端末で入力した読み仮名が消えない"() {
        const ref = { gas: createFakeGas([[...HEADERS]]) };
        const page = await openApp(ref);
        await page.fill("#nameInput", "読仮名子");
        await page.fill("#kanaInput", "ヨミカナコ");
        await page.evaluate(() => saveRecord());
        await idle(page);
        await pull(page);
        same(await page.evaluate(() => dbRecords.map((r) => r.kana)), ["ヨミカナコ"], "読み仮名が残る");
    },

    async "印刷・登録のあと、次の方の欄に前の方の情報が残らない"() {
        const ref = { gas: createFakeGas([[...HEADERS]]) };
        const page = await openApp(ref);
        const form = () => page.evaluate(() => ["nameInput", "addressInput", "kanaInput"].map((id) => document.getElementById(id).value));
        await page.fill("#nameInput", "先の人");
        await page.fill("#addressInput", "住所A");
        await page.fill("#kanaInput", "サキ");
        await page.click("#btnPrint");
        await page.waitForSelector("text=名簿に保存しました");
        same(await form(), ["", "", ""], "印刷後に空になる");
        await page.fill("#nameInput", "次の人");
        await page.fill("#addressInput", "住所B");
        await page.evaluate(() => saveRecord());
        same(await form(), ["", "", ""], "名簿のみ登録の後も空になる");
        await idle(page);
        same(ref.gas.people.map((r) => [r[1], r[6].slice(-3)]), [["先の人", "001"], ["次の人", "002"]], "袋番号は続き番号になる");

        // 直して印刷したときは、元の記録ごと消える「取り消す」を出さない
        await page.evaluate(() => loadRecordToForm(dbRecords[0].id));
        await page.evaluate(() => document.getElementById("customToast")?.remove()); // 前のお知らせと区別する
        await page.click("#btnPrint");
        await page.waitForSelector("text=名簿に保存しました");
        same(await page.locator("#customToast >> text=取り消す").count(), 0, "編集からの印刷では「取り消す」を出さない");
    },

    async "スマホ幅で横にはみ出さない"() {
        const page = await openApp({ gas: createFakeGas(sheetWithoutIds()) }, { viewport: { width: 390, height: 844 } });
        await pull(page);
        same(await page.evaluate(() => document.getElementById("section-db").getBoundingClientRect().right <= innerWidth), true, "名簿欄が画面内に収まる");
    },
};

const only = process.argv[2];
try {
    for (const [title, run] of Object.entries(scenarios)) {
        if (only && !title.includes(only)) continue;
        console.log(`\n[${title}]`);
        try { await run(); } catch (e) { failures++; console.log(`  NG: ${e.message.split("\n")[0]}`); }
    }
} finally {
    await browser.close();
    server.close();
}
console.log(`\n=== ${failures === 0 ? "すべて OK" : `${failures}件 NG`} ===`);
process.exit(failures === 0 ? 0 : 1);
