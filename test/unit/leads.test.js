import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { processLead } from "../../src/logic/pipeline.js";

// Every sample lead through the rules path, with ARES answered from the recorded fixtures (no network, no AI).
const root = new URL("../", import.meta.url);
const leads = JSON.parse(readFileSync(new URL("leads.json", root), "utf8"));
const fixDir = new URL("fixtures/ares/", root);
const fixtures = existsSync(fixDir)
  ? Object.fromEntries(readdirSync(fixDir).filter((f) => f.endsWith(".json")).map((f) => [f.replace(".json", ""), JSON.parse(readFileSync(new URL(f, fixDir), "utf8"))]))
  : {};
const closedIco = Object.values(fixtures).find((f) => f?.datumZaniku || f?.seznamRegistraci?.stavZdrojeVr === "ZANIKLY")?.ico;
const notFoundIco = "99999994"; // valid checksum, answered 404 NENALEZENO by ARES on 2 Nov 2026
const resolveIco = (ico) => (ico === "__CLOSED__" ? closedIco : ico === "__NOTFOUND__" ? notFoundIco : ico);
const lookupAres = async (ico) => {
  if (fixtures[ico]) return { statusCode: 200, body: fixtures[ico] };
  return { statusCode: 404, body: fixtures.notfound?.body ?? { kod: "NENALEZENO" } };
};

for (const c of leads) {
  test(`lead ${c.id}`, async (t) => {
    const raw = { ...c.input, ico: resolveIco(c.input.ico) };
    if (raw.ico === undefined) return t.skip("no ARES fixture for this case yet");
    const r = await processLead(raw, { receivedAt: "2026-11-02T08:00:00.000Z", lookupAres });
    const e = c.expect;
    assert.deepEqual(r.errors, e.errors);
    if (e.rejected) return assert.equal(r.rejected, true);
    for (const f of e.flags || []) assert.ok(r.flags.includes(f), `flag ${f} in ${r.flags}`);
    if (e.ares) assert.equal(r.ares.status, e.ares);
    if (e.category) assert.equal(r.triage.category, e.category);
    if (e.priority) assert.equal(r.triage.priority, e.priority);
    if (e.language) assert.equal(r.triage.language, e.language);
    if ("customerEmail" in e) assert.equal(!!r.customer, e.customerEmail);
    for (const bad of e.replyMustNotContain || []) assert.ok(!r.triage.reply_draft.includes(bad));
    for (const want of e.teamMustContain || []) assert.ok(r.team.text.includes(want), `team e-mail has "${want}"`);
    assert.equal(r.source, "rules");
    assert.equal(r.row.stav, r.triage.category === "spam" ? "spam" : "nová");
    assert.equal(r.sheetRow["Stav"], r.row.stav);
    // Spam: nothing sent. Otherwise the team always, the customer only with a valid address.
    assert.equal(r.outbox.length, r.triage.category === "spam" ? 0 : r.customer ? 2 : 1);
  });
}
