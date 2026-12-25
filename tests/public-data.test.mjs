import test from "node:test";
import assert from "node:assert/strict";
import { publicDataTools, parseArxivAtom } from "../functions/_tools/public-data.js";
import { toolRegistry, executeTool } from "../functions/_tools/index.js";
import { selectToolDeclarations } from "../functions/_agent/tool-selection.js";

const jsonFetch = (map) => async (url) => {
  for (const [frag, body] of Object.entries(map)) {
    if (String(url).includes(frag)) {
      return new Response(typeof body === "string" ? body : JSON.stringify(body),
        { status: 200, headers: { "content-type": "application/json" } });
    }
  }
  return new Response("not found", { status: 404 });
};

test("public data tools registered, read-only, no approval", () => {
  for (const name of ["get_weather", "convert_currency", "lookup_reference"]) {
    const t = toolRegistry.get(name);
    assert.ok(t, name);
    assert.equal(t.permission.requiresApproval, false);
    assert.equal(t.isConfigured({}), true);
  }
  assert.equal(publicDataTools.length, 3);
});

test("get_weather geocodes then forecasts (Open-Meteo)", async () => {
  const fetchImpl = jsonFetch({
    "geocoding-api": { results: [{ name: "الرياض", country: "السعودية", admin1: "الرياض", latitude: 24.71, longitude: 46.68, timezone: "Asia/Riyadh" }] },
    "api.open-meteo.com": { timezone: "Asia/Riyadh",
      current: { temperature_2m: 21.5, weather_code: 0 },
      daily: { time: ["2026-12-26"], weather_code: [0], temperature_2m_max: [26], temperature_2m_min: [12], precipitation_probability_max: [0] } },
  });
  const out = await executeTool(toolRegistry, { name: "get_weather", args: { location: "الرياض" }, env: {}, fetchImpl });
  assert.equal(out.found, true);
  assert.equal(out.current.temperature_2m, 21.5);
  assert.equal(out.daily[0].maxC, 26);
  assert.match(out.attribution, /Open-Meteo/);
});

test("get_weather unknown place is honest not-found", async () => {
  const out = await executeTool(toolRegistry, { name: "get_weather", args: { location: "nowhere-xyz" }, env: {},
    fetchImpl: jsonFetch({ "geocoding-api": { results: [] } }) });
  assert.equal(out.found, false);
});

test("convert_currency uses ECB rate and validates codes", async () => {
  const out = await executeTool(toolRegistry, { name: "convert_currency",
    args: { amount: 100, from: "usd", to: "sar" }, env: {},
    fetchImpl: jsonFetch({ frankfurter: [{ date: "2026-12-24", base: "USD", quote: "SAR", rate: 3.75 }] }) });
  assert.equal(out.converted, 375);
  assert.equal(out.date, "2026-12-24");
  await assert.rejects(executeTool(toolRegistry, { name: "convert_currency",
    args: { amount: 1, from: "US", to: "SAR" }, env: {}, fetchImpl: jsonFetch({}) }));
});

test("lookup_reference academic/book/tech + arxiv parser", async () => {
  const acad = await executeTool(toolRegistry, { name: "lookup_reference",
    args: { kind: "academic", query: "transformers" }, env: {},
    fetchImpl: jsonFetch({ crossref: { message: { items: [{ title: ["Attention"], DOI: "10.1/x", URL: "https://doi.org/10.1/x",
      author: [{ given: "A", family: "B" }], published: { "date-parts": [[2017]] }, "container-title": ["NeurIPS"] }] } } }) });
  assert.equal(acad.results[0].doi, "10.1/x");
  const book = await executeTool(toolRegistry, { name: "lookup_reference",
    args: { kind: "book", query: "dune" }, env: {},
    fetchImpl: jsonFetch({ openlibrary: { docs: [{ title: "Dune", author_name: ["Frank Herbert"], first_publish_year: 1965, key: "/works/OL1W" }] } }) });
  assert.equal(book.results[0].year, 1965);
  const parsed = parseArxivAtom("<feed><entry><id>http://arxiv.org/abs/1706.03762v5</id><title>Attention Is All You Need</title><summary>We propose.</summary><published>2017-06-12T00:00:00Z</published></entry></feed>");
  assert.equal(parsed[0].title, "Attention Is All You Need");
});

test("tool selection gates public-data tools by intent (ar/en)", () => {
  const decls = ["web_search", "fetch_page", "create_file", "present_decision",
    "get_weather", "convert_currency", "lookup_reference", "browser_open"]
    .map((name) => ({ name }));
  const weather = selectToolDeclarations(decls, { text: "كيف الطقس في جدة بكرة؟" });
  assert.ok(weather.selectedNames.includes("get_weather"));
  assert.ok(!weather.selectedNames.includes("convert_currency"));
  const plain = selectToolDeclarations(decls, { text: "اكتب لي قصيدة" });
  assert.ok(!plain.selectedNames.includes("get_weather"));
});
