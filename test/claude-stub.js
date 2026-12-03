// A fake Anthropic Messages endpoint for the free end-to-end runs with the personal-data filter (DESIGN-SHIELD.md
// 4.10). It listens on 127.0.0.1 only and answers POST /v1/messages the way the real API answers the triage request
// that src/logic/claude.js builds (claudeRequest(): structured outputs, one text block holding the triage JSON), so
// parseClaudeResponse() and checkTriage() accept it. Nothing is billed and no key is needed: a build made with
// --claude-stub <port> posts here without the n8n credential.
//
//   node test/claude-stub.js [port]     runs it alone (default port 8091), for the local public try (test/public-form.js)
//   import { start } from "./claude-stub.js"; const stub = await start({ port, log });   test/e2e.js --shield
//
// What it answers:
// - The very first triage request (POST /v1/messages with an <inquiry>) after start gets 429 with retry-after: 1, so
//   every run exercises the retry ("Vyhodnoť AI" must send the same request again). Any other path gets 404 and a
//   body that is not a triage request 400.
// - The first triage request after that 429 that carries the server-side fallback (the `fallbacks` field) gets 400
//   with an invalid_request_error naming the anthropic-beta header, the answer parseClaudeResponse() reads as
//   betaRefused, so the run steps down ("Vyhodnoť AI" sends the first request again without `fallbacks` and without
//   the beta header). Once per start; a build without the fallback (the public one, --haiku) never meets it.
// - Every other triage request gets 200 with a triage:
// - category and priority from a few keyword rules on the <inquiry> text, the language from detectLanguage();
// - the summary (one Czech sentence) repeats the first stand-in such as [jméno A] found in the <inquiry>, if any;
// - the reply draft holds that stand-in too and a made-up e-mail address (STUB_EMAIL), which checkTriage() must strip;
// - when the inquiry holds the trigger word LEFTOVER_TRIGGER ("stub-leftover"), the summary also carries the invented
//   stand-in [jméno Z], which no hide ever held, so the restore must leave it and flag filter_leftover.
// Every request body is recorded, parsed, in test/out/claude-stub/requests.jsonl (emptied at start), with the
// SHA-256 of its exact bytes so a retry can be compared byte for byte. Of the headers only one fact is kept: whether
// an anthropic-beta header came (true or false, never a value). No other header is read, kept or printed, so a key
// could never land in a file or a log. The console gets one line per request: a counter, the status and the triage
// labels, never the body.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectLanguage } from "../src/logic/triage-rules.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const STUB_HOST = "127.0.0.1";
export const STUB_PORT = 8091;
export const STUB_FILE = join(ROOT, "test", "out", "claude-stub", "requests.jsonl");
// Made up: the draft carries it so the e2e can prove checkTriage() strips an address from Claude's draft.
export const STUB_EMAIL = "navrh.stub@example.com";
// The fixed word that makes the stub invent a stand-in (the leftover case of test/e2e.js --shield).
export const LEFTOVER_TRIGGER = "stub-leftover";
export const INVENTED_STANDIN = "[jméno Z]";
const MAX_BODY = 1_000_000;
// A stand-in as the filter writes it: "[label X]", the label 1 to 40 signs, the letters one capital 1 to 3 times.
const STANDIN = /\[([^\[\]\x00-\x1f\x7f]{1,40}) ([A-Z])\2{0,2}\]/u;
const MODEL = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** The text between <inquiry> and </inquiry> in the last user turn of a Messages body, or null. */
export function inquiryText(body) {
  const turns = Array.isArray(body?.messages) ? body.messages : [];
  const last = turns.filter((m) => m && m.role === "user").pop();
  const content = typeof last?.content === "string"
    ? last.content
    : Array.isArray(last?.content) ? last.content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : null;
  if (typeof content !== "string") return null;
  const m = /<inquiry>\n?([\s\S]*?)\n?<\/inquiry>/.exec(content);
  return m ? m[1] : null;
}

const folded = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The triage the stub answers for one inquiry (see the header); valid for checkTriage(). */
export function stubTriage(inquiry) {
  const text = String(inquiry ?? "");
  const f = folded(text);
  const category = /\b(seo|backlink|casino|crypto|bitcoin)\b/.test(f) ? "spam"
    : /reklam|rozbit|broken|damaged|refund|vratte|vraceni/.test(f) ? "reklamace"
      : /poptav|nabid|\bcen[auy]?\b|objedn|quote|price|order/.test(f) ? "poptavka"
        : "dotaz";
  const priority = { reklamace: "vysoka", poptavka: "stredni", dotaz: "nizka", spam: "nizka" }[category];
  const language = detectLanguage(text);
  const standIn = STANDIN.exec(text)?.[0] ?? "";
  const trigger = f.includes(LEFTOVER_TRIGGER);
  const what = {
    poptavka: "Odesílatel žádá o cenovou nabídku",
    reklamace: "Odesílatel reklamuje dodané zboží",
    dotaz: "Odesílatel má dotaz",
    spam: "Nevyžádaná nabídka služeb",
  }[category];
  const summary = `${what}${standIn ? `, uvádí ${standIn}` : ""}${trigger ? `, kontakt ${INVENTED_STANDIN}` : ""}.`;
  const reply_draft = category === "spam" ? ""
    : language === "en"
      ? `Hello, thank you for your message${standIn ? ` about ${standIn}` : ""}. We will write to you from ${STUB_EMAIL}.`
      : `Dobrý den, děkujeme za Vaši zprávu${standIn ? ` a údaj ${standIn}` : ""}. Odpověď Vám zašleme z adresy ${STUB_EMAIL}.`;
  return { category, priority, summary, language, reply_draft };
}

/** The 200 answer for a Messages body: the real API's shape, with a plausible usage block. */
export function stubMessage(body, n) {
  const triage = stubTriage(inquiryText(body));
  const text = JSON.stringify(triage);
  const sent = JSON.stringify(body ?? {}).length;
  return {
    id: `msg_stub_${String(n).padStart(4, "0")}`,
    type: "message",
    role: "assistant",
    model: typeof body?.model === "string" && MODEL.test(body.model) ? body.model : "claude-stub",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(1, Math.round(sent / 4)),
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: Math.max(1, Math.round(text.length / 4)),
      service_tier: "standard",
    },
  };
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * Starts the stub: { port, url, file, requests, close() }. `requests` fills as requests arrive, one entry per HTTP
 * request: { n, method, path, status, sha256, bytes, beta, raw, body } (beta: whether an anthropic-beta header came;
 * raw is the exact text, kept in memory only; body is the parsed JSON or null). `port: 0` picks a free port. `log`
 * prints one line per request. `file` is the JSONL record (default test/out/claude-stub/requests.jsonl), emptied here.
 */
export function start({ port = STUB_PORT, log = false, file = STUB_FILE } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  const requests = [];
  let messages = 0;
  let betaRefused = false;
  const server = createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString("utf8");
      const path = String(req.url || "").split("?")[0];
      const beta = req.headers["anthropic-beta"] !== undefined;
      const entry = { n: requests.length + 1, method: req.method, path, status: 0, sha256: sha256(buf), bytes: size, beta, raw, body: null };
      requests.push(entry);
      let status;
      let answer;
      const headers = { "content-type": "application/json", "request-id": `req_stub_${String(entry.n).padStart(4, "0")}` };
      const error = (type, message) => ({ type: "error", error: { type, message }, request_id: headers["request-id"] });
      if (req.method !== "POST" || path !== "/v1/messages") {
        status = 404;
        answer = error("not_found_error", "The stub answers POST /v1/messages only.");
      } else if (size > MAX_BODY) {
        status = 413;
        answer = error("request_too_large", "Request body too large for the stub.");
      } else {
        try { entry.body = JSON.parse(raw); } catch { entry.body = null; }
        if (!entry.body || typeof entry.body !== "object" || inquiryText(entry.body) === null) {
          status = 400;
          answer = error("invalid_request_error", "The stub expects the triage request of src/logic/claude.js.");
        } else if ((messages += 1) === 1) {
          // The first request after start: a rate limit, so the run goes through the retry once.
          status = 429;
          headers["retry-after"] = "1";
          answer = error("rate_limit_error", "The stub rate-limits the first request after start (retry-after: 1).");
        } else if (!betaRefused && Object.hasOwn(entry.body, "fallbacks")) {
          // Once, the first request with the server-side fallback after the 429: the beta refused, so the run steps
          // down without it. The message names the header, which is what parseClaudeResponse() looks for.
          betaRefused = true;
          status = 400;
          answer = error("invalid_request_error", "The stub refuses the anthropic-beta header once (server-side fallback not available); send the request again without it.");
        } else {
          status = 200;
          answer = stubMessage(entry.body, entry.n);
        }
      }
      entry.status = status;
      appendFileSync(file, `${JSON.stringify({ n: entry.n, path, status, sha256: entry.sha256, bytes: size, beta, body: entry.body })}\n`);
      if (log) {
        const t = status === 200 ? JSON.parse(answer.content[0].text) : null;
        const note = status === 429 ? " (first request: retry-after 1)" : status === 400 && betaRefused && answer.error.message.includes("anthropic-beta") ? " (beta refused once)" : "";
        console.log(`#${entry.n} ${req.method} ${path} ${status}${t ? ` ${t.category}/${t.priority}/${t.language}` : note}`);
      }
      res.writeHead(status, headers);
      res.end(JSON.stringify(answer));
    });
  });
  return new Promise((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(port, STUB_HOST, () => {
      server.off("error", rejectStart);
      const actual = server.address().port;
      resolveStart({
        port: actual,
        url: `http://${STUB_HOST}:${actual}/v1/messages`,
        file,
        requests,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

// Run alone: node test/claude-stub.js [port]
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self.toLowerCase()) {
  const arg = process.argv[2];
  if (arg !== undefined && !/^[1-9]\d{0,4}$/.test(arg)) {
    console.error("usage: node test/claude-stub.js [port]   (default 8091)");
    process.exit(2);
  }
  const port = arg === undefined ? STUB_PORT : Number(arg);
  try {
    const stub = await start({ port, log: true });
    console.log(`Claude stub on ${stub.url}; recording to ${stub.file}. The first request gets 429, the next one with the server-side fallback a beta refusal. Ctrl+C stops it.`);
    const stop = () => stub.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch (err) {
    console.error(err.code === "EADDRINUSE" ? `port ${port} is in use: stop the other stub first` : `cannot start the stub: ${err.message}`);
    process.exit(1);
  }
}
