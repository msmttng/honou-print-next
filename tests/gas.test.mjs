// gas_script.js のテスト（仮のスプレッドシートで動かす）
import { describe, it, expect } from "vitest";
import { createFakeGas, HEADERS } from "./fake-gas.mjs";

const restore = (gas) => JSON.parse(gas.get({ mode: "restore" })).records;
const nowInTokyo = () => new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });

describe("amountToNumber", () => {
    const { amountToNumber } = createFakeGas([[...HEADERS]]).context;
    it.each([
        ["金壱萬圓也", 10000], ["金伍阡圓也", 5000], ["金壱拾萬圓也", 100000], ["¥5,000", 5000],
        ["5000 [空]", 5000], ["10000［空］", 10000], ["３万円", 30000], ["12万", 120000], ["金萬圓也", 10000],
        ["ビール券５枚 [空]", 0], ["御神酒三本", 0], ["ビール350ml1ケース", 0], ["接待一式", 0], ["", 0],
    ])("%s → %d", (input, expected) => expect(amountToNumber(input)).toBe(expected));
});

describe("ID列が空の行", () => {
    it("復元・受信のときにIDを振り、2回目以降は変えない。既存のIDや他の列は触らない", () => {
        const gas = createFakeGas([
            [...HEADERS],
            ["2026/7/24 19:37", "試験一郎", "¥5,000", "", "", "", "", "住所1"],
            ["2026/7/24 19:41", "試験二郎", "¥10,000", "", "rec_1", "t", "", "住所2"],
            ["", "", "", "", "", "", "", ""],
            ["", "合計金額", "¥15,000", "", "", "", "", ""],
        ]);
        const first = restore(gas).map((r) => r.id);
        expect(first[0]).toMatch(/^row_/);
        expect(first[1]).toBe("rec_1");
        expect(restore(gas).map((r) => r.id)).toEqual(first);
        expect(gas.history[1].filter((_, i) => i !== 4)).toEqual(["2026/7/24 19:37", "試験一郎", "¥5,000", "", "", "", "住所1"]);
        expect(gas.history[4][4]).toBe(""); // 合計行には振らない
    });
});

describe("合計行と集計シート", () => {
    it("萬圓・阡圓の札と空の袋を合計に入れ、物品と分ける", () => {
        const gas = createFakeGas([[...HEADERS], ["2026/7/24 19:37", "試験一郎", "¥5,000", "", "x", "", "", ""]]);
        const post = (id, amount) => gas.post(JSON.stringify({ id, name: id, amount, timestamp: nowInTokyo() }));
        post("a", "金壱萬圓也");
        post("b", "5000 [空]");
        post("c", "御神酒三本");

        const total = gas.history.find((r) => r[1] === "合計金額");
        expect(total[2]).toBe("¥20,000");
        expect(total[3]).toBe("（内 金額¥15,000 ／ 空 1件 ¥5,000）");
        const items = gas.history.find((r) => r[1] === "物品まとめ");
        expect(items[3]).toBe("物品まとめ (1件): 御神酒三本");

        // 7行目: 本日 / 今月 / 全累計（空の袋は含めない）
        expect(gas.dashboard[6][0]).toBe("¥10,000");
        expect(gas.dashboard[7][0]).toBe("奉納件数: 3件 (物品: 2件)");
        expect(gas.dashboard[6][2]).toBe("¥10,000");
        expect(gas.dashboard[6][4]).toBe("¥15,000");
    });

    it("1月の集計に10〜12月、1日の集計に10日台を混ぜない", () => {
        const { dayKey } = createFakeGas([[...HEADERS]]).context;
        expect(dayKey("2026/01/01 9:00")).toBe("2026/1/1");
        expect(dayKey("2026/1/10 9:00")).toBe("2026/1/10");
        expect(dayKey(new Date("2026-12-31T16:00:00Z"))).toBe("2027/1/1");
        expect(dayKey("")).toBe("");
    });
});
