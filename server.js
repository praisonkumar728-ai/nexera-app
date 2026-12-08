import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first"); // avoids IPv6 timeouts to Google on some Windows networks

const here = path.dirname(fileURLToPath(import.meta.url));
// Tiny .env loader (hosts that set real environment variables win).
try { for (const l of fs.readFileSync(path.join(here, ".env"), "utf8").split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && m[2] && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
} } catch {}

const E = process.env, PORT = +E.PORT || 3000;
const DAILY = +E.MAX_DAILY_LLM_CALLS || 2000, PER_MIN = +E.MAX_LLM_CALLS_PER_MINUTE_PER_IP || 15;
const GB = "https://generativelanguage.googleapis.com/v1beta/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const bad = (m, status = 502) => Object.assign(new Error(m), { status });
let model = E.GEMINI_MODEL || "", day = { d: "", n: 0 };
const hits = new Map();
setInterval(() => hits.clear(), 600000).unref();

const send = (res, code, obj, type = "application/json") => {
  res.writeHead(code, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(obj) : obj);
};
const body = (req, max = 200000) => new Promise((ok, no) => {
  let b = "", n = 0;
  req.on("data", c => { n += c.length; if (n > max) { no(bad("Request too large", 413)); req.destroy(); } else b += c; });
  req.on("end", () => ok(b)); req.on("error", no);
});

let ranked = [];
async function pickModels() {
  const r = await fetch(GB + "models?pageSize=200", { headers: { "x-goog-api-key": E.GEMINI_API_KEY } });
  if (!r.ok) throw bad("Gemini rejected the key (" + r.status + ")");
  const L = ((await r.json()).models || []).filter(x => (x.supportedGenerationMethods || []).includes("generateContent")
    && /^models\/gemini-/.test(x.name) && !/(embedding|image|tts|live|audio|robotics|computer|vision|imagen|veo|learnlm)/.test(x.name));
  const sc = x => (+(x.name.match(/gemini-(\d+(?:\.\d+)?)/) || [0, 0])[1]) * 10 + (/flash/.test(x.name) ? 2 : /pro/.test(x.name) ? 1 : 0)
    - (/lite/.test(x.name) ? 1.5 : 0) - (/preview|exp/.test(x.name) ? .5 : 0);
  L.sort((a, b) => sc(b) - sc(a));
  if (!L.length) throw bad("No Gemini text model is available for this key");
  return L.map(x => x.name.replace("models/", ""));
}
const wait = ms => new Promise(r => setTimeout(r, ms));
async function gemini(prompt) {
  if (!E.GEMINI_API_KEY) throw bad("GEMINI_API_KEY is not set on the server", 503);
  if (!E.GEMINI_MODEL && !ranked.length) { ranked = await pickModels(); console.log("Gemini models, best first:", ranked.slice(0, 3).join(", ")); }
  // Try the best model, retry on overload, then fall back to the next-best models.
  const cands = E.GEMINI_MODEL ? [E.GEMINI_MODEL] : [model, ...ranked].filter((m, i, a) => m && a.indexOf(m) === i).slice(0, 3);
  let last = 503; const t0 = Date.now();
  for (const m of cands) {
    for (let t = 0; t < 2; t++) {
      const left = 85000 - (Date.now() - t0);
      if (left < 8000) break;
      let r;
      try {
        r = await fetch(GB + "models/" + encodeURIComponent(m) + ":generateContent", {
          method: "POST", signal: AbortSignal.timeout(Math.min(+E.GEMINI_TIMEOUT_MS || 60000, left)),
          headers: { "content-type": "application/json", "x-goog-api-key": E.GEMINI_API_KEY },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", temperature: 0.4 } })
        });
      } catch (e) { last = 504; console.log("Gemini " + m + " failed: " + (e.name || e.message)); break; }
      if (r.ok) {
        model = m;
        const j = await r.json();
        const txt = (j.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("").replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
        try { return JSON.parse(txt); } catch { throw bad("Gemini returned invalid JSON"); }
      }
      last = r.status;
      console.log("Gemini " + m + " returned " + r.status);
      if (r.status === 404) break;
      if (![429, 500, 503, 504].includes(r.status)) throw bad("Gemini error " + r.status);
      await wait(1200 * (t + 1));
    }
  }
  throw bad(last === 429 ? "Gemini rate limit reached, try again shortly" : last === 504 ? "Gemini took too long to answer, try again or set GEMINI_MODEL to a faster model" : "Gemini is overloaded right now, try again in a moment", last === 429 ? 429 : last === 504 ? 504 : 503);
}
const sb = (q, o = {}) => fetch(E.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/nexera_state" + q, {
  ...o, headers: { apikey: E.SUPABASE_SERVICE_ROLE_KEY, ...(E.SUPABASE_SERVICE_ROLE_KEY.startsWith("sb_") ? {} : { authorization: "Bearer " + E.SUPABASE_SERVICE_ROLE_KEY }), "content-type": "application/json", ...(o.headers || {}) }
});
const sbOk = async r => { if (!r.ok) console.error("Supabase " + r.status + ": " + (await r.text()).slice(0, 300)); return r.ok; };

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    if (u.pathname.startsWith("/api/")) {
      const o = req.headers.origin;
      if (o && new URL(o).host !== req.headers.host) return send(res, 403, { error: "Cross-origin request blocked" });
      if (u.pathname === "/api/llm" && req.method === "POST") {
        const ip = (E.TRUST_PROXY === "1" && req.headers["x-forwarded-for"]?.split(",")[0].trim()) || req.socket.remoteAddress;
        const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 6e4);
        if (h.length >= PER_MIN) return send(res, 429, { error: "Too many requests, slow down" });
        h.push(now); hits.set(ip, h);
        const today = new Date().toISOString().slice(0, 10);
        if (day.d !== today) day = { d: today, n: 0 };
        if (day.n >= DAILY) return send(res, 429, { error: "Daily limit reached, try tomorrow" });
        day.n++;
        let prompt; try { prompt = JSON.parse(await body(req)).prompt; } catch { throw bad("Bad request", 400); }
        if (typeof prompt !== "string" || !prompt || prompt.length > 40000) throw bad("Bad prompt", 400);
        return send(res, 200, { json: await gemini(prompt) });
      }
      if (u.pathname === "/api/state") {
        const id = String(req.headers["x-csrf"] || "");
        if (!UUID.test(id)) throw bad("Missing client id", 400);
        if (!E.SUPABASE_URL || !E.SUPABASE_SERVICE_ROLE_KEY) throw bad("Supabase is not configured", 503);
        const q = "?client_id=eq." + encodeURIComponent(id);
        if (req.method === "GET") {
          const r = await sb(q + "&select=data"); if (!await sbOk(r)) throw bad("Database error");
          return send(res, 200, { d: (await r.json())[0]?.data || null });
        }
        if (req.method === "PUT") {
          let d; try { d = JSON.parse(await body(req, 400000)); } catch { throw bad("Bad JSON", 400); }
          const r = await sb("", { method: "POST", headers: { prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify({ client_id: id, data: d, updated_at: new Date().toISOString() }) });
          if (!await sbOk(r)) throw bad("Database error"); return send(res, 200, { ok: true });
        }
        if (req.method === "DELETE") { const r = await sb(q, { method: "DELETE" }); if (!await sbOk(r)) throw bad("Database error"); return send(res, 200, { ok: true }); }
      }
      return send(res, 404, { error: "Not found" });
    }
    if (req.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html"))
      return send(res, 200, fs.readFileSync(path.join(here, "public", "index.html")), "text/html; charset=utf-8");
    send(res, 404, "Not found", "text/plain");
  } catch (e) {
    console.error("Request failed:", e.message, e.cause ? "| cause: " + (e.cause.code || e.cause.message) : "");
    send(res, e.status || 500, { error: e.status ? e.message : "Server error: " + (e.cause?.code || e.name || "unknown") + ". Check the terminal for details." });
  }
}).listen(PORT, () => {
  console.log("Nexera running on http://localhost:" + PORT);
  if (!E.GEMINI_API_KEY) console.log("! GEMINI_API_KEY is empty: live Deepi AI is off");
  if (!E.SUPABASE_URL || !E.SUPABASE_SERVICE_ROLE_KEY) console.log("! Supabase is not configured: data stays in each browser");
});