/**
 * business_search `records`: SEC filings returned beside the cards and the
 * ranked results. The API returns them by default, so before this the tool
 * dropped them on every call — including their billed `full_content`.
 *
 * Fixture: test/fixtures/business/records.json (two production records,
 * captured 2026-12-04, unmodified). Run with `npm test`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { businessSearchTool, handleBusinessSearch } = await import("../dist/businessSearch.js");
const { _setFetchForTests } = await import("../dist/http.js");

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/business/records.json", import.meta.url), "utf8"));

function captureFetch(responseData = { code: 0, data: { results: [] } }) {
  const captured = {};
  _setFetchForTests(async (url, init) => {
    captured.url = String(url);
    captured.body = JSON.parse(init.body);
    return { status: 200, json: async () => responseData };
  });
  return captured;
}

async function render(data) {
  captureFetch({ code: 0, data });
  return (await handleBusinessSearch({ query: "Apple filings" })).content[0].text;
}

// ---- schema and request -----------------------------------------------------

test("business_search: schema declares `records` with the documented options", () => {
  const r = businessSearchTool.inputSchema.properties.records;
  assert.ok(r, "records missing from business_search inputSchema");
  assert.equal(r.type, "object");
  assert.equal(r.properties.enable.type, "boolean");
  assert.equal(r.properties.enable.default, true);
  assert.equal(r.properties.count.default, 5);
  assert.equal(r.properties.sources.type, "array");
  assert.deepEqual(r.properties.sources.items.enum, ["edgar"]);
  // The filters that do not reach records must be named, or a model narrowing
  // by domain will think the filings were narrowed too.
  assert.match(r.description, /filing date/);
  assert.match(r.description, /domain/);
  assert.match(r.description, /language/);
  assert.match(r.description, /full_content/, "the billing interaction must be stated");
});

test("business_search: the description no longer promises a plain list from entities.enable alone", () => {
  // Records are on by default, so turning off the cards no longer leaves a
  // plain ranked list.
  assert.ok(!/plain ranked list instead/.test(businessSearchTool.description));
  assert.match(businessSearchTool.description, /records\.enable/);
  assert.match(businessSearchTool.description, /SEC/);
});

test("business_search: `records` is passed through as given and not injected when absent", async () => {
  let captured = captureFetch();
  await handleBusinessSearch({ query: "Apple Form 4", records: { count: 10, sources: ["edgar"] } });
  assert.deepEqual(captured.body.records, { count: 10, sources: ["edgar"] });

  captured = captureFetch();
  await handleBusinessSearch({ query: "Apple Form 4", records: { enable: false } });
  assert.deepEqual(captured.body.records, { enable: false });

  captured = captureFetch();
  await handleBusinessSearch({ query: "Apple" });
  assert.equal("records" in captured.body, false, "server default must apply");
});

// ---- rendering --------------------------------------------------------------

test("business_search: a Form 4 record keeps its parties, every transaction and its highlight", async () => {
  const text = await render({ records: [FIXTURE.form4], results: [] });

  assert.match(text, /^## Filing 1\/1: Apple Inc\. Form 4, 2026-10-05, Timothy D Cook$/m);
  assert.ok(text.includes(FIXTURE.form4.url));
  assert.match(text, /\*\*Filed:\*\* 2026-10-05T22:42:45Z/);
  assert.match(text, /\*\*Source:\*\* edgar/);
  assert.match(text,
    /\*\*Parties:\*\* Apple Inc\. \(company, issuer; sec_cik=0000320193, stock_ticker=NASDAQ:AAPL\); Timothy D Cook \(person, filer\)/);
  assert.match(text, /\*\*Facts:\*\* form=4, /, "form leads the facts line");
  assert.match(text, /rule_10b5_1_plan=true/);
  assert.match(text, /^transactions \(8\):$/m);
  // All eight fit under the cap; the sales are what an insider question turns on.
  for (const price of ["330.32", "331.44", "332.16", "333.26", "333.94"]) {
    assert.ok(text.includes(`price=${price}`), `transaction at ${price} missing`);
  }
  assert.ok(!/more\)/.test(text), "nothing was cut, so nothing says it was");
  assert.match(text, /### Highlight\nCommon Stock 10\/01\/2026 M 374,541/);
});

test("business_search: a 10-Q table reads as rows and the xbrl array is capped", async () => {
  const text = await render({ records: [FIXTURE.tenq], results: [] });

  assert.match(text, /\*\*Facts:\*\* form=10-Q, accession=0000320193-26-000020, period=2026Q3, period_end=2026-06-27/);
  assert.match(text,
    /^table: CONDENSED CONSOLIDATED STATEMENTS OF OPERATIONS \(Unaudited\) \(\(In millions, except number of shares, which are reflected in thousands, and per-share amounts\); piece 1 of 2; currency=USD; scale=millions\)$/m);
  assert.match(text,
    /^ {2}columns: Three Months Ended June 27, 2026 \| Three Months Ended June 28, 2025 \| Nine Months Ended June 27, 2026 \| Nine Months Ended June 28, 2025$/m);
  assert.match(text, /^ {2}Total net sales \| 109,417 \| 94,036 \| 364,357 \| 313,695$/m);
  assert.match(text, /^ {2}Net income \| \$29,789 \| \$23,434 \| \$101,464 \| \$84,544$/m);
  assert.match(text, /^ {2}Net sales:$/m, "trailing empty cells are dropped");
  assert.match(text, /^xbrl \(60\):$/m);
  assert.match(text, /^ {2}\(\+50 more\)$/m);
  assert.equal((text.match(/concept=us-gaap:/g) ?? []).length, 10);

  // The raw facts are 14 KB, 12.5 KB of it xbrl. The whole record — highlight
  // included — must stay a fraction of that.
  const factsBytes = JSON.stringify(FIXTURE.tenq.facts).length;
  assert.ok(factsBytes > 13000, `fixture changed: ${factsBytes}`);
  assert.ok(text.length < 6000, `rendered ${text.length} characters`);
});

test("business_search: records alone are a result, and sit between the cards and the ranked results", async () => {
  const alone = await render({ records: [FIXTURE.form4], entities: [], results: [] });
  assert.ok(!alone.startsWith("No business results"), "records alone used to read as no results");

  const all = await render({
    entities: [{ type: "company", name: "Apple Inc." }],
    records: [FIXTURE.form4, FIXTURE.tenq],
    results: [{ title: "Apple newsroom", url: "https://www.apple.com/newsroom/" }],
  });
  const card = all.indexOf("## Company 1/1");
  const f1 = all.indexOf("## Filing 1/2");
  const f2 = all.indexOf("## Filing 2/2");
  const result = all.indexOf("## Result 1/1");
  assert.ok(card >= 0 && card < f1 && f1 < f2 && f2 < result, `order: ${[card, f1, f2, result]}`);

  assert.match(await render({ records: [], entities: [], results: [] }), /^No business results/);
});

test("business_search: a record's full_content is kept, since the caller is billed for it", async () => {
  const text = await render({ records: [{ ...FIXTURE.form4, full_content: "FORM 4 full text body" }] });
  assert.match(text, /### Content\nFORM 4 full text body/);
});

// ---- facts whose shape is not the two above ---------------------------------

test("business_search: facts of any shape render without throwing and stay bounded", async () => {
  const long = "x".repeat(10000);
  const text = await render({
    records: [
      { title: "no facts", facts: null },
      { title: "string facts", facts: "8-K Item 5.02" },
      {
        title: "odd facts",
        facts: {
          items: ["2.02", "9.01"],
          exhibit: { number: "99.1", description: "Press release" },
          note: long,
          many: Array.from({ length: 25 }, (_, i) => `v${i}`),
          empty: [],
        },
      },
      { facts: { form: "8-K" }, entities: "Apple Inc." },
    ],
  });

  assert.match(text, /## Filing 1\/4: no facts/);
  assert.match(text, /\*\*Facts:\*\* 8-K Item 5\.02/);
  assert.match(text, /^items: 2\.02; 9\.01$/m);
  assert.match(text, /^exhibit: number=99\.1, description=Press release$/m);
  assert.match(text, /note=x{299}…/, "a long string is clipped");
  assert.ok(!text.includes("x".repeat(400)));
  assert.match(text, /^many: v0; v1; v2; v3; v4; v5; v6; v7; v8; v9 \(\+15 more\)$/m);
  assert.ok(!/^empty/m.test(text), "an empty value is not printed");
  assert.match(text, /## Filing 4\/4: \(untitled\)/);
  assert.match(text, /\*\*Parties:\*\* Apple Inc\./);
});

test("business_search: one record's facts are cut at a fixed budget, with a note", async () => {
  // Fifty keys of 290 characters: every value survives the per-value clip, so
  // only the per-record budget can keep this in check.
  const facts = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, { text: "y".repeat(290) }]));
  const text = await render({ records: [{ title: "huge", facts }] });
  assert.match(text, /\(facts truncated at 4000 characters; the full filing is at the URL above\)/);
  assert.ok(text.length < 5000, `rendered ${text.length} characters`);
});

test("business_search: a non-array `records` does not throw", async () => {
  const text = await render({ records: { unexpected: true }, results: [{ title: "r", url: "https://e.com" }] });
  assert.match(text, /## Result 1\/1/);
  assert.ok(!text.includes("## Filing"));
});

// ---- review findings on b71f15e ---------------------------------------------

test("business_search: the entities option no longer promises a plain list on its own either", () => {
  const d = businessSearchTool.inputSchema.properties.entities.description;
  assert.ok(!/disable for a plain ranked list/.test(d), d);
  assert.match(d, /records/);
});

test("business_search: a long caption or wide header keeps every unit and column label", async () => {
  const header = ["", ...Array.from({ length: 8 }, (_, i) => `Three Months Ended Period Number ${i + 1}, 2026`)];
  const text = await render({
    records: [{
      title: "wide",
      facts: { table: { caption: "C".repeat(400), units: "(dollars in millions)", currency: "USD", scale: "millions", header, rows: [["Revenue", ...header.slice(1).map((_, i) => `${i}00`)]] } },
    }],
  });
  assert.match(text, /^table: C+… \(\(dollars in millions\); currency=USD; scale=millions\)$/m, "units survive a long caption");
  assert.match(text, /Period Number 8, 2026$/m, "the last column label survives a wide header");
  assert.match(text, /^ {2}Revenue \| 000 \| 100 \| 200 \| 300 \| 400 \| 500 \| 600 \| 700$/m);
});

test("business_search: pipes and line breaks inside a cell do not read as structure", async () => {
  const text = await render({
    records: [{ title: "cells", facts: { table: { header: ["", "A|B"], rows: [["Net\nsales", "1|2"]] } } }],
  });
  assert.match(text, /^ {2}columns: A\\\|B$/m);
  assert.match(text, /^ {2}Net sales \| 1\\\|2$/m);
});

test("business_search: nested arrays inside facts are capped with a count too", async () => {
  const text = await render({
    records: [{ title: "nested", facts: { transactions: [{ footnotes: Array.from({ length: 15 }, (_, i) => `F${i}`) }] } }],
  });
  assert.match(text, /footnotes=F0; F1; F2; F3; F4; F5; F6; F7; F8; F9; \(\+5 more\)/);
  assert.ok(!text.includes("F10"));
});

// ---- re-review findings on 0619180 ------------------------------------------

test("business_search: a very wide table keeps its first columns in both header and rows", async () => {
  const header = ["", ...Array.from({ length: 60 }, (_, i) => `${"Label ".repeat(12)}${i + 1}`)];
  const row = ["Revenue", ...header.slice(1).map((_, i) => String(i + 1))];
  const text = await render({ records: [{ title: "wide", facts: { table: { caption: "T", header, rows: [row] } } }] });
  assert.ok(!text.includes("facts truncated"), "the table fits the budget once columns are capped");
  assert.match(text, /^ {2}columns: .*Label 12 \(\+48 more columns\)$/m);
  assert.match(text, /^ {2}Revenue \| 1 \| 2 \| 3 \| 4 \| 5 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11 \| 12 \(\+48 more columns\)$/m);
});

test("business_search: a backslash before a pipe in a cell stays escaped", async () => {
  const text = await render({ records: [{ title: "bs", facts: { table: { rows: [["a\\|b"]] } } }] });
  assert.match(text, /^ {2}a\\\\\\\|b$/m);
});

test("business_search: the entities option does not say time filters skip records", () => {
  const d = businessSearchTool.inputSchema.properties.entities.description;
  assert.ok(!/ranked results only/.test(d), d);
  assert.match(d, /never apply to the cards/);
});

// ---- re-review findings on 6c6acb2 ------------------------------------------

test("business_search: truncating facts never leaves a partial number", async () => {
  // Sweep the filler so the amount straddles the 4,000-character cut somewhere.
  for (let pad = 90; pad <= 150; pad++) {
    const facts = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, "z".repeat(290)]));
    facts.f = "z".repeat(pad);
    facts.net_income = 987654321987;
    const text = await render({ records: [{ title: "cut", facts }] });
    const m = text.match(/net_income=(\d+)/);
    assert.ok(!m || m[1] === "987654321987", `pad ${pad}: net_income=${m?.[1]}`);
  }
});

test("business_search: a long text field does not hide the short fields after it", async () => {
  const text = await render({
    records: [{ title: "tx", facts: { transactions: [{ security: "S".repeat(400), shares: 374541, shares_owned_after: 3654959 }] } }],
  });
  assert.match(text, /shares=374541/);
  assert.match(text, /shares_owned_after=3654959/);
});

// ---- re-review findings on 13d6fe0 ------------------------------------------

test("business_search: a long note inside an array does not hide the trade figures after it", async () => {
  const text = await render({
    records: [{
      title: "fn",
      facts: { transactions: [
        { footnotes: ["N".repeat(500)], shares: 374541, price: 330.32 },
        { footnotes: Array.from({ length: 5 }, (_, i) => `${i}${"n".repeat(99)}`), shares: 199038, price: 331.44 },
      ] },
    }],
  });
  for (const v of ["shares=374541", "price=330.32", "shares=199038", "price=331.44"]) assert.ok(text.includes(v), v);
});

// ---- re-review findings on 771b5bc: numbers are never clipped ---------------

test("business_search: a long description in a nested object does not hide the amounts after it", async () => {
  const text = await render({
    records: [{ title: "nested", facts: { transactions: [{ details: { security: "S".repeat(400), shares: 374541, price: 330.32 } }] } }],
  });
  assert.match(text, /details=security=S{119}…, shares=374541, price=330\.32/);
});

test("business_search: a long nested array keeps its omission count", async () => {
  const text = await render({
    records: [{ title: "ids", facts: { transactions: [{ footnotes: Array.from({ length: 15 }, (_, i) => `FOOTNOTE-ID-${String(i).padStart(3, "0")}`), shares: 1 }] } }],
  });
  assert.match(text, /FOOTNOTE-ID-009; \(\+5 more\), shares=1/);
});

test("business_search: array-shaped facts and composite cells never cut a number", async () => {
  const text = await render({
    records: [
      { title: "arr", facts: ["S".repeat(290), 987654321987] },
      { title: "cell", facts: { table: { rows: [["Revenue", ["L".repeat(74), 123456789012]]] } } },
    ],
  });
  assert.ok(text.includes("987654321987"), "array facts");
  assert.ok(text.includes("123456789012"), "composite cell");
});

test("business_search: array-shaped facts go through the same 4,000-character budget", async () => {
  const item = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}`, "t".repeat(100)]));
  const text = await render({ records: [{ title: "arr", facts: Array.from({ length: 10 }, () => item) }] });
  assert.match(text, /\(facts truncated at 4000 characters; the full filing is at the URL above\)/);
  assert.ok(text.length < 4300, `rendered ${text.length} characters`);
});

test("business_search: shortened column headers keep the dates that tell them apart", async () => {
  const long = (y) => `Three Months Ended ${"(As Adjusted, Unaudited, Excluding Discontinued Operations) ".repeat(2)}June 27, ${y}`;
  const text = await render({ records: [{ title: "h", facts: { table: { header: ["", long(2026), long(2025)], rows: [["Net sales", "1", "2"]] } } }] });
  const line = text.split("\n").find((l) => l.startsWith("  columns: "));
  assert.match(line, /June 27, 2026 \| .*June 27, 2025$/);
  assert.match(line, /^ {2}columns: Three Months Ended/);
});

test("business_search: one oversized fact line does not take the lines after it", async () => {
  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}`, "q".repeat(110)]));
  const text = await render({
    records: [{ title: "skip", facts: { form: "4", transactions: [{ ...big }, { shares: 199038, price: 331.44 }] } }],
  });
  assert.match(text, /shares=199038, price=331\.44/);
  assert.match(text, /\(facts truncated at 4000 characters; the full filing is at the URL above\)/);
});

// ---- pre-PR follow-ups -------------------------------------------------------

test("business_search: a skipped fact line leaves a marker where it was", async () => {
  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}`, "q".repeat(110)]));
  const text = await render({
    records: [{ title: "skip", facts: { transactions: [{ ...big }, { shares: 199038 }] } }],
  });
  assert.match(text, /^transactions \(2\):\n {2}- \(omitted: too long for the facts budget\)\n {2}- shares=199038$/m);
});

test("business_search: a filing's parties are capped with a count", async () => {
  const entities = Array.from({ length: 15 }, (_, i) => ({ type: "person", role: "filer", name: `Person ${i}` }));
  const text = await render({ records: [{ title: "many", entities, facts: { form: "4" } }] });
  assert.match(text, /\*\*Parties:\*\* Person 0 \(person, filer\);.*Person 9 \(person, filer\); \(\+5 more\)$/m);
  assert.ok(!text.includes("Person 10"));
});

test("business_search: a table row never appears without its caption and columns", async () => {
  // Sweep the space left so the cut lands before, inside and after the table's head.
  let shown = 0, skipped = 0;
  for (let pad = 2000; pad <= 3900; pad += 3) {
    const facts = { form: "10-Q" };
    for (let i = 0, left = pad; left > 0; i++, left -= 290) facts[`k${i}`] = "z".repeat(Math.min(left, 290));
    facts.table = {
      caption: "C".repeat(190), units: "(dollars in millions)",
      header: ["", "Three Months Ended June 27, 2026", "Three Months Ended June 28, 2025"],
      rows: [["Total net sales", "109,417", "94,036"], ["Net income", "29,789", "23,434"]],
    };
    const text = await render({ records: [{ title: "t", facts }] });
    if (/Total net sales \|/.test(text)) {
      assert.match(text, /^table: C+.*\n {2}columns: Three Months Ended June 27, 2026 \| Three Months Ended June 28, 2025\n {2}Total net sales/m, `pad=${pad}`);
      shown++;
    } else skipped++;
  }
  assert.ok(shown > 0 && skipped > 0, `the sweep must cover both outcomes: shown=${shown} skipped=${skipped}`);
});

// ---- budget follow-ups on 7b5841c: groups stay with their headings ---------

/** Scalar facts totalling about `pad` characters, split under the 300-character text clip. */
function filler(pad) {
  const f = { form: "4" };
  for (let i = 0, left = pad; left > 0; i++, left -= 290) f[`k${i}`] = "z".repeat(Math.min(left, 290));
  return f;
}

test("business_search: a list item never appears without its heading", async () => {
  let shown = 0, skipped = 0;
  for (let pad = 3700; pad <= 4000; pad++) {
    const text = await render({ records: [{ title: "l", facts: { ...filler(pad), transactions: [{ shares: 1 }] } }] });
    if (/^ {2}- shares=1$/m.test(text)) {
      assert.match(text, /^transactions \(1\):\n {2}- shares=1$/m, `pad=${pad}`);
      shown++;
    } else skipped++;
  }
  assert.ok(shown > 0 && skipped > 0, `shown=${shown} skipped=${skipped}`);
});

test("business_search: table rows are never shown out of order or under the wrong section", async () => {
  // Rows depend on the section labels above them (10-Q: "Products" under both Net sales and
  // Cost of sales), so a table stops at the first row that does not fit instead of skipping it.
  const rows = [["Net sales:"], ["Products", "78,678"], ["L".repeat(60), ...Array.from({ length: 12 }, () => "9".repeat(70))], ["Cost of sales:"], ["Products", "47,153"]];
  let stopped = 0;
  for (let pad = 2000; pad <= 3900; pad += 2) {
    const text = await render({ records: [{ title: "t", facts: { ...filler(pad), table: { caption: "T", rows } } }] });
    const body = text.split("\n").filter((l) => /^ {2}(Net sales:|Products|L+ \||Cost of sales:)/.test(l)).map((l) => l.trim().split(" |")[0]);
    const want = rows.map((r) => r[0]).slice(0, body.length);
    assert.deepEqual(body, want, `pad=${pad}: rows must be a prefix`);
    if (body.length > 0 && body.length < rows.length) {
      stopped++;
      assert.match(text, /^ {2}\(\+\d+ more rows\)$/m, `pad=${pad}: a stopped table says so`);
    }
  }
  assert.ok(stopped > 0, "the sweep must reach a stopped table");
});

test("business_search: a scalar too long for the budget does not drop the short ones after it", async () => {
  let hit = false;
  for (let pad = 3300; pad <= 3900 && !hit; pad++) {
    const facts = { ...filler(pad), desc: "d".repeat(290), shares: 374541 };
    const text = await render({ records: [{ title: "s", facts }] });
    hit = /shares=374541/.test(text) && !/desc=/.test(text);
  }
  assert.ok(hit, "some budget skips the description but keeps the number after it");
});

// ---- full-branch review on 8ca11be -------------------------------------------

test("business_search: an omission marker never crowds out an entry that fits", async () => {
  const long = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}`, "q".repeat(110)]));
  for (let pad = 3700; pad <= 4000; pad++) {
    const alone = await render({ records: [{ title: "m", facts: { ...filler(pad), transactions: [{ shares: 1 }] } }] });
    const after = await render({ records: [{ title: "m", facts: { ...filler(pad), transactions: [long, { shares: 1 }] } }] });
    // If the short entry fits on its own, a skipped long one before it must not push it out.
    if (/^ {2}- shares=1$/m.test(alone)) assert.match(after, /^ {2}- shares=1$/m, `pad=${pad}`);
  }
});

test("business_search: a table with no data rows is not shown", async () => {
  const text = await render({
    records: [{ title: "e", facts: { empty: { caption: "Empty", header: ["", "A"], rows: [] }, blank: { caption: "Blank", rows: [["", ""]] } } }],
  });
  assert.ok(!/^empty: /m.test(text), text);
  assert.ok(!/^blank: /m.test(text), text);
});

test("business_search: empty list items are not rendered, and an all-empty list is not shown", async () => {
  const text = await render({
    records: [{ title: "e", facts: { mixed: [{}, null, { shares: 1 }, { note: " " }], empty: [{}, { a: null }] } }],
  });
  assert.match(text, /^mixed \(4\):\n {2}- shares=1$/m);
  assert.ok(!/^ {2}- *$/m.test(text), "no empty bullet");
  assert.ok(!/note=/.test(text), "a whitespace-only value is empty");
  assert.ok(!/^empty/m.test(text), text);
});

// ---- full-branch review on e01dfc5 -------------------------------------------

test("business_search: a line break inside a fact value stays inside its list item", async () => {
  const text = await render({
    records: [{ title: "nl", facts: { form: "4\n", transactions: [{ footnote: "Sold under plan.\n\nSee note 2.", shares: 23143, price: 331.44 }] } }],
  });
  assert.match(text, /^ {2}- footnote=Sold under plan\. See note 2\., shares=23143, price=331\.44$/m);
  assert.match(text, /\*\*Facts:\*\* form=4$/m);
});

test("business_search: blank table rows cost nothing and are not shown", async () => {
  const text = await render({ records: [{ title: "b", facts: { table: { caption: "T", rows: [["", ""], ["A", "1"], [" ", ""]] } } }] });
  assert.match(text, /^table: T\n {2}A \| 1$/m);
  assert.ok(!/^ {2}$/m.test(text), "no blank row");
});

test("business_search: a scalar array with no visible values is not shown", async () => {
  const text = await render({ records: [{ title: "s", facts: { form: "4", items: [null, "", "   "], codes: ["M", " ", "S"] } }] });
  assert.ok(!/^items/m.test(text), text);
  assert.match(text, /^codes: M; S$/m);
});

test("business_search: a blank row wider than the column cap is still blank", async () => {
  const text = await render({ records: [{ title: "w", facts: { table: { caption: "W", rows: [Array(20).fill("")] } } }] });
  assert.ok(!/^table: W/m.test(text), text);
});

test("business_search: line breaks in a table caption or units stay on the heading line", async () => {
  const text = await render({ records: [{ title: "c", facts: { table: { caption: "STATEMENTS\n\nOF OPERATIONS", units: "(in\nmillions)", rows: [["A", "1"]] } } }] });
  assert.match(text, /^table: STATEMENTS OF OPERATIONS \(\(in millions\)\)$/m);
});

// ---- full-branch review on 217a79a -------------------------------------------

test("business_search: a table row whose label starts with (+ is data, not a marker", async () => {
  const text = await render({ records: [{ title: "p", facts: { table: { caption: "Cash", rows: [["(+/-) Change in cash", "1,234"]] } } }] });
  assert.match(text, /^table: Cash\n {2}\(\+\/-\) Change in cash \| 1,234$/m);
});

test("business_search: an array whose first ten entries are empty still says more remain", async () => {
  const text = await render({ records: [{ title: "n", facts: { form: "4", transactions: [...Array(10).fill(null), { shares: 1 }] } }] });
  assert.match(text, /^transactions: \(\+1 more\)$/m);
});

// ---- full-branch review on d47456d -------------------------------------------

test("business_search: a row whose only values sit past the column cap is not dropped silently", async () => {
  const row = ["", ...Array(12).fill(""), "42"];
  const text = await render({ records: [{ title: "w", facts: { table: { caption: "W", rows: [row] } } }] });
  assert.match(text, /^table: W\n {2}\(\+1 more columns\)$/m);
});

test("business_search: a cut table row starting with '- ' is counted, not marked as a list item", async () => {
  let hit = false;
  for (let pad = 3000; pad <= 3990 && !hit; pad += 2) {
    const rows = [["A", "1"], ["- Long", ...Array.from({ length: 12 }, () => "9".repeat(70))]];
    const text = await render({ records: [{ title: "t", facts: { ...filler(pad), table: { caption: "T", rows } } }] });
    if (/^ {2}A \| 1$/m.test(text) && /\(\+1 more rows\)/.test(text)) {
      hit = true;
      assert.ok(!/omitted: too long/.test(text), text.slice(-300));
    }
  }
  assert.ok(hit, "the sweep must reach a cut table");
});

// ---- targeted review on 0cd3eec ----------------------------------------------

test("business_search: long row labels that differ only at the end stay distinguishable", async () => {
  const stem = "Net income (loss) from continuing operations before income taxes and equity method investments attributable to";
  const rows = [[`${stem} Apple Inc. shareholders`, "1"], [`${stem} noncontrolling interests`, "2"]];
  const text = await render({ records: [{ title: "l", facts: { table: { caption: "L", rows } } }] });
  assert.match(text, /^ {2}Net income .*….*Apple Inc\. shareholders \| 1$/m);
  assert.match(text, /^ {2}Net income .*….*noncontrolling interests \| 2$/m);
});
