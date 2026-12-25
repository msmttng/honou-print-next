// 本物の gas_script.js を、メモリ上の仮のスプレッドシートにつないで動かすテスト用の部品。
// 本番のスプレッドシートやGASには一切通信しない。
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GAS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "gas_script.js");

export const HEADERS = ["日時", "奉納者氏名", "金額/物品名", "金額［空］/物品", "ID", "Token", "奉納袋番号", "住所"];

const isFilled = (v) => v !== "" && v !== null && v !== undefined;

class FakeSheet {
    constructor(name, data) {
        this.name = name;
        this.data = data;
    }
    getName() { return this.name; }
    getLastRow() {
        for (let i = this.data.length; i > 0; i--) if (this.data[i - 1].some(isFilled)) return i;
        return 0;
    }
    getLastColumn() {
        return Math.max(0, ...this.data.map((row) => row.reduce((max, v, i) => (isFilled(v) ? i + 1 : max), 0)));
    }
    deleteRow(row) { this.data.splice(row - 1, 1); }
    clear() { this.data = []; }
    setColumnWidth() {}
    getRange(row, col, height = 1, width = 1) {
        if (typeof row === "string") {
            const m = row.match(/^([A-Z])(\d+)/);
            col = m[1].charCodeAt(0) - 64;
            row = Number(m[2]);
            height = width = 1;
        }
        const data = this.data;
        const write = (r, c, v) => {
            // スプレッドシートと同じく、日時らしい文字列は日付型に変わる
            if (typeof v === "string" && /^\d{4}\/\d+\/\d+ \d+:\d+(:\d+)?$/.test(v)) v = new Date(`${v} GMT+0900`);
            while (data.length < r) data.push([]);
            data[r - 1][c - 1] = v;
        };
        const range = {
            getValue: () => data[row - 1]?.[col - 1] ?? "",
            getValues: () => Array.from({ length: height }, (_, i) =>
                Array.from({ length: width }, (_, j) => data[row - 1 + i]?.[col - 1 + j] ?? "")),
            setValue: (v) => { write(row, col, v); return proxy; },
            setValues: (rows) => { rows.forEach((r, i) => r.forEach((v, j) => write(row + i, col + j, v))); return proxy; },
            clearContent: () => {
                for (let i = 0; i < height; i++) {
                    if (data[row - 1 + i]) for (let j = 0; j < width; j++) data[row - 1 + i][col - 1 + j] = "";
                }
                return proxy;
            },
        };
        // 書式の設定（色・罫線など）は結果に影響しないので何もしない
        const proxy = new Proxy(range, { get: (t, key) => t[key] ?? (() => proxy) });
        return proxy;
    }
}

export function createFakeGas(rows, { source = fs.readFileSync(GAS_PATH, "utf8") } = {}) {
    const sheets = [new FakeSheet("履歴", rows)];
    const ss = {
        getSheetByName: (name) => sheets.find((s) => s.name === name) || null,
        getSheets: () => sheets,
        insertSheet: (name) => { const s = new FakeSheet(name, []); sheets.push(s); return s; },
    };
    let uuid = 0;
    const context = vm.createContext({
        SpreadsheetApp: { getActiveSpreadsheet: () => ss, BorderStyle: {}, flush() {} },
        ContentService: { MimeType: {}, createTextOutput: (text) => ({ text, setMimeType() { return this; } }) },
        LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
        PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
        Utilities: {
            getUuid: () => `test-${++uuid}`,
            formatDate: (date, _tz, format) => {
                const jst = new Date(date.getTime() + 9 * 3600 * 1000);
                const [y, m, d] = [jst.getUTCFullYear(), jst.getUTCMonth() + 1, jst.getUTCDate()];
                return format === "yyyy/M/d" ? `${y}/${m}/${d}` : format === "yyyy/M" ? `${y}/${m}` : "";
            },
        },
    });
    vm.runInContext(source, context);
    return {
        context,
        get history() { return sheets[0].data; },
        get dashboard() { return ss.getSheetByName("集計")?.data; },
        /** 見出しと集計行を除いた名簿の行 */
        get people() {
            const rows = [];
            for (const row of sheets[0].data.slice(1)) {
                if (row[1] === "合計金額") break;
                if (isFilled(row[1])) rows.push(row);
            }
            return rows;
        },
        get: (query = {}) => context.doGet({ parameter: query }).text,
        post: (body) => context.doPost({ postData: { contents: body } }).text,
    };
}
