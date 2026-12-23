import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answerQuestion } from "../app-core/answers.mjs";

test("shopper answers never forward arbitrary model output", async () => {
  const original = global.fetch;
  let fetchCount = 0;
  global.fetch = async () => { fetchCount++; return new Response(JSON.stringify({output:[{content:[{type:"output_text",text:"unverified claim"}]}]})); };
  try {
    const result = await answerQuestion("Confirm an appointment", { OPENAI_API_KEY: "test-only" }, [], { hours: "9-5", currency: "CAD" });
    assert.equal(fetchCount, 0);
    assert.equal(result.mode, "guided_fallback");
    assert.match(result.reply, /only booked once our staff confirms/);
  } finally { global.fetch = original; }
});

test("legacy dashboard removed from static routes", () => {
  const source = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  assert.ok(!source.includes("app.use('/dashboard-assets', express.static"));
  assert.ok(!source.includes("'public', 'dashboard.html'"));
  assert.ok(source.includes("res.redirect(302, '/ops-dashboard')"));
});
