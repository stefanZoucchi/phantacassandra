// PhantaCassandra — aggiornamento automatico (gira su GitHub Actions, senza Claude).
// Apre ogni sito con un browser senza interfaccia, legge il testo e scrive docs/data.json.
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const X = require("./extractors");
const { build } = require("./build");

const OUT = path.join(__dirname, "..", "docs", "data.json");
const MODE = process.env.MODE || "automatico";

const PLAN = [
  { key: "fantacalcio", url: "https://www.fantacalcio.it/probabili-formazioni-serie-a", fn: X.fantacalcio },
  { key: "sky", direct: { url: "https://sport.sky.it/calcio/serie-a/probabili-formazioni", fn: X.skyHub }, hub: ["https://sport.sky.it/calcio/serie-a/probabili-formazioni", "https://sport.sky.it/calcio/serie-a"], link: /sport\.sky\.it\/calcio\/serie-a\/\d{4}\/\d{2}\/\d{2}\/probabili-formazioni-serie-a[^"#?\s]*/, fn: X.lineFormat,
    // nei turni infrasettimanali Sky pubblica un articolo per partita
    perMatch: { hubs: ["https://sport.sky.it/calcio/serie-a/probabili-formazioni", "https://sport.sky.it/calcio/serie-a"], link: /sport\.sky\.it\/calcio\/serie-a\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+-probabili-formazioni-\d+-giornata/, fn: X.skyMatch } },
  { key: "gazzetta", url: "https://www.gazzetta.it/Calcio/prob_form/", fn: X.gazzetta },
  { key: "corriere", url: "https://www.corrieredellosport.it/probabili-formazioni/calcio/serie-a", fn: X.corriere },
  { key: "tmw", hub: "https://www.tuttomercatoweb.com/probabili-formazioni/", link: /tuttomercatoweb\.com\/probabili-formazioni\/probabili-formazioni-serie-a-ultime-\d+a-giornata[^"#?\s]*/, fn: X.lineFormat },
  { key: "sosfanta", url: "https://www.sosfanta.com/lista-formazioni/probabili-formazioni-serie-a/", fn: X.sosfanta },
  { key: "eurosport", hub: "https://www.eurosport.it/calcio/serie-a/", summary: /eurosport\.it\/calcio\/serie-a\/[^"#?\s]*probabili-formazioni-\d+a-giornata[^"#?\s]*story\.shtml/, multi: /eurosport\.it\/calcio\/serie-a\/[^"#?\s]*-probabili-formazioni-statistiche[^"#?\s]*story\.shtml/, fn: X.lineFormat },
  // Lega Serie A (formazioni ufficiali, una pagina per partita): DISATTIVATA perché inaffidabile e lenta.
  // Le ufficiali arrivano da Fantacalcio.it; lo storico giocatori si aggiorna da solo con il giro notturno (storico.yml).
  // Per riattivarla basta togliere "//" davanti alla riga qui sotto.
  // { key: "lega", legaHub: "https://www.legaseriea.it/it/serie-a", link: /legaseriea\.it\/(?:it\/)?serie-a\/match\/[0-9a-f]{32}\/[a-z0-9-]+-vs-[a-z0-9-]+/, fn: X.lega },
  { key: "goal", hub: ["https://www.goal.com/it/notizie", ...[2, 3, 4, 5].map(n => "https://www.goal.com/it/notizie/" + n)], link: /goal\.com\/it\/(?:liste|notizie)\/probabili-formazioni-serie-a-giornata-\d+[^"#?\s]*/, fn: X.lineFormat },
  // SportMediaset: hub con tab per partita (?match=idCasa:idTrasferta) — chiave "spm" come nel frontend
  { key: "spm", hub: "https://www.sportmediaset.mediaset.it/probabili-formazioni/serie-a/", multi: /sportmediaset\.mediaset\.it\/probabili-formazioni\/serie-a\/\?match=[0-9%A-Fa-f:]+/, fn: X.sportmediaset },
];

async function open(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2000);
  // chiude i banner dei cookie scegliendo il rifiuto quando c'è
  for (const label of ["Rifiuta", "Rifiuta tutto", "Continua senza accettare", "Non accetto"]) {
    const b = page.getByRole("button", { name: label }).first();
    if (await b.isVisible().catch(() => false)) { await b.click().catch(() => {}); await page.waitForTimeout(800); break; }
  }
}
// legge la pagina; se il sito la ricarica mentre leggiamo (es. Gazzetta con ?refresh_ce) aspetta e riprova
async function evalSafe(page, fn) {
  for (let i = 0; ; i++) {
    try {
      await page.waitForLoadState("load", { timeout: 15000 }).catch(() => {});
      const r = await page.evaluate(fn);
      if (i < 2 && r && r.teams && !Object.keys(r.teams).length) { await page.waitForTimeout(3000); continue; } // pagina non ancora pronta
      return r;
    } catch (e) {
      if (i >= 2 || !/context|navigat|destroyed/i.test(String(e.message))) throw e;
      await page.waitForTimeout(3000);
    }
  }
}
// link presenti nella pagina, anche quelli scritti nel codice e non come <a>
async function allLinks(page, re) {
  const a = await links(page, re);
  const html = await page.content();
  const b = [...html.matchAll(new RegExp(re.source, "g"))].map(m => m[0].startsWith("http") ? m[0] : (m[0].split("/")[0].split(".").length >= 3 ? "https://" : "https://www.") + m[0]);
  const host = new URL(page.url()).origin;
  const c = [...html.matchAll(/"(\/[^"\s]+?story\.shtml)"/g)].map(m => host + m[1]).filter(u => re.test(u));
  return [...new Set([...a, ...b, ...c])];
}
const links = (page, re) => page.$$eval("a[href]", (as, src) => { const r = new RegExp(src); return [...new Set(as.map(a => a.href).filter(h => r.test(h)))]; }, re.source);

// un articolo per partita: prende quelli della giornata più alta e li legge uno per uno
async function readPerMatch(page, s) {
  const P = s.perMatch, all = new Set(), seenPages = [];
  for (const h of P.hubs) { try { await open(page, h); (await allLinks(page, P.link)).forEach(u => all.add(u.replace(/[?#].*$/, ""))); seenPages.push(`"${(await page.title().catch(() => "")).slice(0, 40)}"`); } catch (e) { seenPages.push("non aperta: " + String(e.message).slice(0, 40)); } }
  const gOf = u => +((u.match(/-(\d+)-giornata/) || [])[1] || 0);
  const g = Math.max(0, ...[...all].map(gOf));
  const urls = [...all].filter(u => gOf(u) === g).slice(0, 10);
  if (!urls.length) throw new Error(`articoli delle partite non trovati (pagine aperte: ${seenPages.join(", ") || "nessuna"})`);
  const res = { giornata: g || null, teams: {}, out: {}, updated: "" };
  for (const u of urls) {
    try { await open(page, u); const r = await evalSafe(page, P.fn); Object.assign(res.teams, r.teams); if (r.updated > res.updated) res.updated = r.updated; } catch (e) {}
  }
  return { ...res, url: P.hubs[0] };
}

async function readLega(page, s) {
  await open(page, s.legaHub);
  const byId = {};
  for (const u of await allLinks(page, s.link)) {
    const id = (u.match(/match\/([0-9a-f]{32})/) || [])[1];
    if (id && !byId[id]) byId[id] = u.replace(/[?#].*$/, "").replace(/\/lineups\/?$/, "");
  }
  const urls = Object.values(byId).slice(0, 10);
  if (!urls.length) throw new Error("partite non trovate");

  // La Lega può rallentare su una singola partita. Non facciamo più dipendere
  // tutto il giro da quella pagina: ogni match ha la sua pagina e il suo timeout.
  // In questo modo, se 8 gare sono già finite, lo storico può comunque ricevere
  // i dati delle 8 gare anche se una delle 2 restanti è lenta/non disponibile.
  const MATCH_TIMEOUT = 35000;
  const CONCURRENCY = 4;
  const results = [];

  async function readOne(u) {
    const p = await page.context().newPage();
    try {
      const run = async () => {
        const base = u.replace(/\/?$/, "").replace(/\/(lineups|events)\/?$/, "");
        let r = null;
        try { await open(p, base + "/lineups"); r = await evalSafe(p, s.fn); }
        catch (e) { r = null; }
        if (!r || !Object.keys(r.teams || {}).length) {
          try { await open(p, base); r = await evalSafe(p, s.fn); }
          catch (e) { r = { teams: {} }; }
        }
        // Gli eventi servono soprattutto per le sostituzioni/uscite post-gara.
        try {
          await open(p, base + "/events");
          const ev = await evalSafe(p, s.fn);
          for (const [tn, L] of Object.entries(ev.teams || {})) {
            if (!r.teams[tn]) r.teams[tn] = L;
            else {
              if (L.subs?.length) r.teams[tn].subs = L.subs;
              if (L.exits?.length) r.teams[tn].exits = L.exits;
              if (L.bench?.length && !r.teams[tn].bench?.length) r.teams[tn].bench = L.bench;
            }
          }
        } catch (e) {}
        if (!r || !Object.keys(r.teams || {}).length) r = { teams: {}, why: `senza squadre (${(await p.title().catch(() => "")).slice(0, 30)})` };
        return r;
      };
      const r = await Promise.race([
        run(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("match troppo lento")), MATCH_TIMEOUT))
      ]);
      return r && r.teams ? r : { teams: {} };
    } catch (e) {
      return { teams: {}, why: String(e.message).slice(0, 30) };
    } finally {
      await p.close().catch(() => {});
    }
  }

  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    const batch = urls.slice(i, i + CONCURRENCY);
    const rs = await Promise.all(batch.map(readOne));
    results.push(...rs);
  }

  const res = { teams: {} };
  for (const r of results) Object.assign(res.teams, r.teams || {});
  if (!Object.keys(res.teams).length) {
    const why = {}; for (const r of results) { const k = r.why || "?"; why[k] = (why[k] || 0) + 1; }
    throw new Error(`nessuna partita Lega utilizzabile (${urls.length} link: ${Object.entries(why).map(([k, n]) => `${n}× ${k}`).join(", ")})`);
  }
  return { ...res, url: s.legaHub };
}

async function readSource(page, s) {
  if (s.legaHub) return readLega(page, s);
  if (s.direct) { // pagina con tutte le partite già pronte; se non si legge, si prova con gli articoli
    try { await open(page, s.direct.url); const r = await evalSafe(page, s.direct.fn); if (Object.keys(r.teams || {}).length) return { ...r, url: s.direct.url }; console.log(`${s.key}: pagina diretta senza formazioni (${(await page.title().catch(() => "")).slice(0, 40)}), provo gli articoli`); }
    catch (e) { console.log(`${s.key}: pagina diretta non letta (${String(e.message).slice(0, 60)}), provo gli articoli`); }
  }
  if (s.url) { await open(page, s.url); return { ...(await evalSafe(page, s.fn)), url: s.url }; }
  if (s.pages) { // l'articolo della giornata si trova scorrendo le pagine delle notizie
    for (let i = 1; i <= 8; i++) {
      await open(page, s.pages + i);
      const u = (await allLinks(page, s.link))[0];
      if (u) { await open(page, u); return { ...(await evalSafe(page, s.fn)), url: u }; }
    }
    throw new Error("articolo della giornata non trovato");
  }
  const hubs = [].concat(s.hub);
  await open(page, hubs[0]);
  if (s.multi) {
    const seen = new Set(await allLinks(page, s.multi));
    if (s.summary) { // pagina riassuntiva della giornata: contiene i link a tutte le partite
      const sum = (await links(page, s.summary))[0];
      if (sum) { await open(page, sum); (await allLinks(page, s.multi)).forEach(u => seen.add(u)); }
    }
    const done = new Set(); const all = { giornata: null, teams: {}, out: {}, updated: "" };
    while (done.size < 10) {
      const next = [...seen].find(u => !done.has(u)); if (!next) break; done.add(next);
      try { await open(page, next); const r = await evalSafe(page, s.fn); Object.assign(all.teams, r.teams); all.giornata = all.giornata ?? r.giornata; (await allLinks(page, s.multi)).forEach(u => seen.add(u)); } catch (e) {}
    }
    return { ...all, url: hubs[0] };
  }
  let found = await allLinks(page, s.link);
  for (const h of hubs.slice(1)) { if (found.length) break; try { await open(page, h); found = await allLinks(page, s.link); } catch (e) {} }
  if (!found.length && s.perMatch) return readPerMatch(page, s);
  if (!found.length) throw new Error(`articolo della giornata non trovato (ultima pagina: "${(await page.title().catch(() => "")).slice(0, 40)}")`);
  // l'articolo con il numero di giornata più alto
  const pick = found.sort((a, b) => (+(b.match(/(\d+)a?-giornata|giornata-(\d+)/) || []).slice(1).find(Boolean) || 0) - (+(a.match(/(\d+)a?-giornata|giornata-(\d+)/) || []).slice(1).find(Boolean) || 0))[0];
  await open(page, pick);
  return { ...(await evalSafe(page, s.fn)), url: pick };
}

// legge piu' siti insieme (ognuno nella sua scheda): il giro dura 2-3 minuti invece di 8
const PARALLEL = 5;
// tutto quello che viene scritto nel registro finisce anche in docs/ultimo-giro.txt (utile per capire cosa non va)
const LOG = [];
for (const k of ["log", "error"]) { const o = console[k].bind(console); console[k] = (...a) => { LOG.push(a.join(" ")); o(...a); }; }
const saveLog = () => { try { fs.writeFileSync(path.join(__dirname, "..", "docs", "ultimo-giro.txt"), LOG.join("\n") + "\n"); } catch (e) {} };

function romeMinutes(str) { // "28/10/2026 10:23" -> minuti dall'epoca (ora di Roma, basta per confronti vicini)
  const m = String(str || "").match(/(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})/); if (!m) return null;
  return Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5]) / 60000;
}

(async () => {
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : null;
  // giro automatico di riserva di GitHub: se cron-job.org ha gia' aggiornato da poco, non serve rifarlo
  // Ora legale/solare: GitHub ragiona solo in UTC, quindi ogni giro di riserva è programmato due volte
  // (una per l'ora solare, una per la legale). Qui si tiene solo quello che cade all'orario italiano giusto.
  if (process.env.EVENT === "schedule") {
    const t = require("./build").nowRome().full.match(/(\d{2}):(\d{2})$/), m = +t[1] * 60 + +t[2];
    const SLOTS = ["11:55", "14:25", "17:25", "17:55", "20:10"].map(x => +x.slice(0, 2) * 60 + +x.slice(3));
    if (!SLOTS.some(sl => m >= sl - 5 && m <= sl + 25)) { console.log(`Ore ${t[0]} a Roma: è il giro previsto per l'altra ora (legale/solare), saltato.`); return; }
  }
  if (process.env.EVENT === "schedule" && prev) {
    const { full } = require("./build").nowRome();
    const a = romeMinutes(prev.generated), b = romeMinutes(full);
    if (a != null && b != null && b - a >= 0 && b - a < 25) { console.log(`Dati gia' aggiornati alle ${prev.generated}: giro di riserva saltato.`); return; }
  }
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ locale: "it-IT", timezoneId: "Europe/Rome", viewport: { width: 1280, height: 2000 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" });
  // niente immagini, video e font: le pagine si caricano molto piu' in fretta
  await ctx.route("**/*", route => ["image", "media", "font"].includes(route.request().resourceType()) ? route.abort() : route.continue());
  const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ": troppo lento, saltato")), ms))]);
  const raw = {};
  const T0 = Date.now();
  const queue = [...PLAN];
  async function worker() {
    for (let s; (s = queue.shift());) {
      const page = await ctx.newPage(), t0 = Date.now();
      try { raw[s.key] = await withTimeout(readSource(page, s), (s.multi || s.perMatch || s.legaHub) ? 240000 : 120000, s.key); console.log(`letto ${s.key}: giornata ${raw[s.key].giornata ?? "?"}, ${Object.keys(raw[s.key].teams || {}).length} squadre (${Math.round((Date.now() - t0) / 1000)}s)`); }
      catch (e) { raw[s.key] = { error: String(e.message || e).slice(0, 120) }; console.log(`errore ${s.key}: ${raw[s.key].error}`); }
      await page.close().catch(() => {});
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  console.log(`Siti letti in ${Math.round((Date.now() - T0) / 1000)}s`);
  await browser.close();
  try {
    const data = build(raw, prev, MODE, console.log);
    for (const T of Object.values(data.teams || {})) delete T._legaPost;
    fs.writeFileSync(OUT, JSON.stringify(data));
    // lo storico dei giocatori (T/P/↑/↓/I/S) lo scrive scraper/storico.js dai tabellini della Gazzetta
    const off = Object.values(data.teams).filter(t => t.official).length;
    const nOut = Object.values(data.teams).reduce((a, t) => a + t.out.length, 0);
    console.log(`OK: ${data.giornata}ª giornata, ${data.sources.filter(s => s.ok).length} fonti, ${off} formazioni ufficiali, ${nOut} indisponibili. Salvato ${data.generated}.`);
    saveLog();
  } catch (e) {
    // pausa estiva: senza partite Fantacalcio.it non pubblica formazioni. Non è un errore (niente email di GitHub).
    const month = +require("./build").nowRome().full.slice(3, 5);
    if (/Fantacalcio\.it non letto/.test(e.message) && month >= 6 && month <= 8) { console.log("Pausa estiva: nessuna giornata da leggere, riprovo al prossimo giro."); return; }
    console.error("Aggiornamento non salvato: " + e.message); saveLog();
    process.exit(1);
  }
})();
