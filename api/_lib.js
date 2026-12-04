import { createHash } from 'node:crypto';

export const b64e = (u8) =>
  btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const b64d = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function decode(tok) {
  const st = new Blob([b64d(tok)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return JSON.parse(await new Response(st).text());
}

export const get = (url, headers = {}, ms = 25000) =>
  fetch(url, { headers: { 'User-Agent': 'VLC/3.0.20', ...headers }, signal: AbortSignal.timeout(ms) });

export const getLong = (url) => get(url, {}, 35000);

export const cleanBase = (u) => String(u || '').trim().replace(/\/+$/, '');

// type=m3u_plus -> include group-title e attributi (necessari per i gruppi).
// NB: type=m3u (solo live) su molti pannelli omette group-title e i canali finiscono
// tutti in "Senza gruppo": per questo si usa m3u_plus.
// output: ts di default; s.of permette di forzare m3u8.
export const xtM3uUrl = (s) =>
  `${cleanBase(s.u)}/get.php?username=${encodeURIComponent(s.a)}&password=${encodeURIComponent(s.p)}&type=m3u_plus&output=${s.of || 'ts'}`;

export const xtEpgUrl = (s) =>
  `${cleanBase(s.u)}/xmltv.php?username=${encodeURIComponent(s.a)}&password=${encodeURIComponent(s.p)}`;

export const xtApiUrl = (s, action = '') =>
  `${cleanBase(s.u)}/player_api.php?username=${encodeURIComponent(s.a)}&password=${encodeURIComponent(s.p)}${action ? '&action=' + action : ''}`;

export function parseM3U(txt) {
  const out = [];
  let cur = null;
  for (const raw of txt.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith('#EXTM3U')) continue;
    if (l.startsWith('#EXTINF')) {
      const m = l.match(/group-title="([^"]*)"/);
      cur = { inf: l, extra: '', group: (m && m[1]) || 'Senza gruppo' };
    } else if (l.startsWith('#')) {
      if (cur) cur.extra += l + '\n';
    } else if (cur) {
      cur.url = l;
      out.push(cur);
      cur = null;
    }
  }
  return out;
}

export function parseGroupsOnly(txt) {
  const counts = {};
  let pos = 0;
  while (true) {
    const idx = txt.indexOf('#EXTINF', pos);
    if (idx === -1) break;
    const eol = txt.indexOf('\n', idx);
    const line = eol === -1 ? txt.slice(idx) : txt.slice(idx, eol);
    const m = line.match(/group-title="([^"]*)"/);
    const g = (m && m[1]) || 'Senza gruppo';
    counts[g] = (counts[g] || 0) + 1;
    pos = eol === -1 ? txt.length : eol + 1;
  }
  return counts;
}

// Alcuni pannelli rispondono a get.php con codici non HTTP standard (es. "HTTP 885")
// o con pagine di blocco quando la chiamata arriva da un datacenter come Vercel,
// oppure quando lo User-Agent non è quello di un player. Da qui i tentativi:
// prima con User-Agent da player, poi (se get.php resta bloccata) l'API Xtream.
const UAS = ['VLC/3.0.20', 'IPTVSmartersPro/1.1', 'okhttp/4.9.0'];

async function getM3uText(s, firstMs = 20000, nextMs = 7000) {
  const notes = [];
  for (let i = 0; i < UAS.length; i++) {
    try {
      const r = await get(xtM3uUrl(s), { 'User-Agent': UAS[i] }, i === 0 ? firstMs : nextMs);
      if (!r.ok) {
        notes.push('HTTP ' + r.status);
        continue;
      }
      const txt = await r.text();
      if (!txt.includes('#EXTINF')) {
        notes.push('risposta senza canali #EXTINF');
        continue;
      }
      return { txt, notes };
    } catch (e) {
      notes.push(e && e.name === 'TimeoutError' ? 'timeout' : 'errore di rete');
    }
  }
  return { txt: null, notes: [...new Set(notes)] };
}

// Fallback completo: ricostruisce i canali live dall'API Xtream quando get.php
// è bloccata. Stessi nomi gruppo delle categorie usate dal selettore del pannello.
async function collectViaApi(s) {
  const [rc, rs] = await Promise.all([
    get(xtApiUrl(s, 'get_live_categories'), {}, 15000),
    get(xtApiUrl(s, 'get_live_streams'), {}, 20000),
  ]);
  if (!rc.ok || !rs.ok) throw new Error(`API HTTP ${rc.ok ? rs.status : rc.status}`);
  const cats = await rc.json().catch(() => null);
  const streams = await rs.json().catch(() => null);
  if (!Array.isArray(streams) || !streams.length) throw new Error('API senza canali');

  const cname = new Map();
  if (Array.isArray(cats)) {
    for (const c of cats) {
      if (c && c.category_id !== undefined) cname.set(String(c.category_id), String(c.category_name || ''));
    }
  }

  const base = cleanBase(s.u);
  return streams.map((st) => {
    const name = String(st.name || st.title || 'Canale').replace(/"/g, "'");
    const group = cname.get(String(st.category_id)) || 'Senza gruppo';
    const logo = st.stream_icon ? String(st.stream_icon).replace(/"/g, "'") : '';
    const inf =
      `#EXTINF:-1 tvg-id="${st.epg_channel_id || ''}" tvg-name="${name}"` +
      (logo ? ` tvg-logo="${logo}"` : '') +
      ` group-title="${group.replace(/"/g, "'")}",${name}`;
    return {
      inf,
      extra: '',
      group,
      url: `${base}/live/${encodeURIComponent(s.a)}/${encodeURIComponent(s.p)}/${st.stream_id}.ts`,
    };
  });
}

// Allinea le URL dei canali al formato HLS quando il provider accetta solo m3u8:
// alcuni pannelli restituiscono .ts anche con output=m3u8, e quei .ts danno 403.
const toHls = (items) =>
  items.map((c) =>
    c.url && /\.ts(\?|$)/i.test(c.url) ? { ...c, url: c.url.replace(/\.ts(\?|$)/i, '.m3u8$1') } : c
  );

export async function collect(s) {
  const first = s.of || 'ts';
  const other = first === 'm3u8' ? 'ts' : 'm3u8';
  let res = await getM3uText({ ...s, of: first });
  let usedOf = first;
  if (!res.txt) {
    const alt = await getM3uText({ ...s, of: other });
    if (alt.txt) {
      res = alt;
      usedOf = other;
    }
  }
  if (res.txt) {
    const items = parseM3U(res.txt);
    return usedOf === 'm3u8' ? toHls(items) : items;
  }
  try {
    const items = await collectViaApi(s);
    return (s.of || 'ts') === 'm3u8' ? toHls(items) : items;
  } catch (e) {
    const why = [e.message || String(e), ...res.notes].join(' · ');
    throw new Error(`bloccata dal provider: ${why}`);
  }
}

// Recupera i gruppi di una lista Xtream: prova da get.php (con conteggi reali),
// con fallback sulle API categorie se get.php fallisce, è vuoto o non espone i gruppi.
export async function fetchXtreamGroups(s) {
  const { txt } = await getM3uText(s, 18000, 7000);
  if (txt) {
    const g = parseGroupsOnly(txt);
    const names = Object.keys(g);
    // Se il provider non manda group-title, tutto finisce in "Senza gruppo":
    // meglio le categorie live dell'API che un unico gruppo inutilizzabile.
    const flat = names.length === 1 && names[0] === 'Senza gruppo';
    if (names.length && !flat) return { groups: g, source: 'm3u' };
  }

  const r = await get(xtApiUrl(s, 'get_live_categories'), {}, 10000);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const cats = await r.json();
  if (!Array.isArray(cats)) throw new Error('Categorie non disponibili');
  const groups = {};
  for (const c of cats) {
    if (c && c.category_name) groups[String(c.category_name)] = null;
  }
  if (!Object.keys(groups).length) throw new Error('Nessun gruppo disponibile per questa lista');
  return { groups, source: 'api' };
}

// ---- Filtro gruppi per sorgente ----
// gm === 'in' -> whitelist (include SOLO i gruppi presenti in gr)
// altrimenti -> blacklist (include tutti TRANNE quelli in x)
//
// ATTENZIONE: i nomi salvati in gr/x possono arrivare da DUE fonti diverse:
// il group-title della M3U (get.php) oppure le category_name dell'API Xtream
// (fallback di fetchXtreamGroups). Per questo il confronto è normalizzato
// (maiuscole, spazi, accenti, separatori) e tollerante: prima si cercava
// l'uguaglianza esatta e con un nome diverso la lista finiva con 0 canali.
export const normGroup = (n) =>
  String(n ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[|•·»«\/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const groupMatch = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a)));

// Dato l'elenco dei gruppi realmente presenti nella lista, restituisce l'insieme
// dei gruppi da tenere. `requested` è quanti nomi erano stati scelti.
export function resolveAllowed(s, groups) {
  const all = [...new Set(groups)];
  if (s.gm === 'in') {
    const want = [...new Set((s.gr || []).map(normGroup).filter(Boolean))];
    const allow = new Set();
    if (!want.length) return { allow, requested: 0 };
    for (const g of all) {
      const ng = normGroup(g);
      if (want.some((w) => groupMatch(w, ng))) allow.add(g);
    }
    return { allow, requested: want.length };
  }
  const ex = new Set((s.x || []).map(normGroup));
  return { allow: new Set(all.filter((g) => !ex.has(normGroup(g)))), requested: ex.size };
}

// Applica il filtro agli elementi di una lista. Se la lista è in whitelist ma
// nessuno dei gruppi scelti esiste davvero (nome cambiato, provider diverso,
// gruppi presi dalle categorie API), NON restituisce una playlist vuota:
// include tutti i canali e lo segnala con fallenBack.
export function filterSource(s, items) {
  const groups = items.map((c) => c.group);
  const { allow, requested } = resolveAllowed(s, groups);
  let kept = items.filter((c) => allow.has(c.group));
  const fallenBack = s.gm === 'in' && !kept.length && items.length > 0;
  if (fallenBack) kept = items;
  return { kept, allow, requested, fallenBack };
}

export function groupAllowed(s, groupName) {
  return resolveAllowed(s, [groupName]).allow.has(groupName);
}

// ---- Archivio condiviso (Upstash Redis collegato da Vercel) ----
const DB_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const DB_TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const DB_KEY = 'iptvhub:cfg';

export const hasDb = () => Boolean(DB_URL && DB_TOK);

const dbAuth = () => {
  if (!DB_URL || !DB_TOK) throw new Error('Database Redis non collegato al progetto Vercel');
  return { Authorization: 'Bearer ' + DB_TOK };
};

export async function loadCfg() {
  const r = await fetch(`${DB_URL}/get/${DB_KEY}`, { headers: dbAuth(), cache: 'no-store' });
  if (!r.ok) throw new Error('Errore lettura database Redis (HTTP ' + r.status + ')');
  const j = await r.json();
  return j.result ? JSON.parse(j.result) : { s: [], mode: 'manual', n: 3 };
}

export async function saveCfg(cfg) {
  const r = await fetch(DB_URL, {
    method: 'POST',
    headers: { ...dbAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify(['SET', DB_KEY, JSON.stringify(cfg)]),
  });
  if (!r.ok) throw new Error('Salvataggio su Redis fallito (HTTP ' + r.status + ')');
}

export async function getCfg(q) {
  if (q.has('k')) {
    const cfg = await loadCfg();
    if (!cfg.k || cfg.k !== q.get('k')) throw new Error('Chiave non valida');
    return cfg;
  }
  if (q.has('c')) return decode(q.get('c'));
  throw new Error('Parametro k o c mancante');
}

// ---- Modifica canali (override per canale, hash URL stream) ----
export const uh = (url) => createHash('sha1').update(url).digest('hex').slice(0, 12);

function splitInf(inf) {
  let q = false;
  for (let i = 0; i < inf.length; i++) {
    if (inf[i] === '"') q = !q;
    else if (inf[i] === ',' && !q) return [inf.slice(0, i), inf.slice(i + 1)];
  }
  return [inf, ''];
}

const attr = (h, k) => (h.match(new RegExp(`(?:^|\\s)${k}="([^"]*)"`)) || [])[1] || '';

export function infParts(inf) {
  const [h, name] = splitInf(inf);
  return { name: name.trim(), id: attr(h, 'tvg-id'), logo: attr(h, 'tvg-logo') };
}

const setAttr = (h, k, v) => {
  const re = new RegExp(`(\\s)${k}="[^"]*"`);
  const kv = `${k}="${String(v).replace(/"/g, "'")}"`;
  return re.test(h) ? h.replace(re, (m, sp) => sp + kv) : h.replace(/^(#EXTINF:\S+)/, (m, d) => `${d} ${kv}`);
};

export function applyOv(inf, o) {
  if (!o) return inf;
  let [h, name] = splitInf(inf);
  if (o.i !== undefined) h = setAttr(h, 'tvg-id', o.i);
  if (o.l !== undefined) h = setAttr(h, 'tvg-logo', o.l);
  if (o.g !== undefined) h = setAttr(h, 'group-title', o.g);
  return h + ',' + (o.n !== undefined ? o.n : name);
}

// ---- Stato account Xtream ----
const stCache = new Map();

// Esegue fn su items con concorrenza limitata (evita di saturare le invocazioni).
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) break;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function xtStatus(s, fresh = false) {
  const key = `${cleanBase(s.u)}|${s.a}`;
  const hit = stCache.get(key);
  if (!fresh && hit && Date.now() - hit.t < 45000) return hit.v;

  const t0 = Date.now();
  let v;
  try {
    const r = await get(xtApiUrl(s), {}, 9000);
    const ms = Date.now() - t0;
    if (!r.ok) {
      v = { ok: false, state: 'offline', verdict: 'offline', why: `HTTP ${r.status}`, http: r.status, ms };
    } else {
      const data = await r.json().catch(() => null);
      const u = data && data.user_info;
      if (!u || +u.auth !== 1) {
        v = { ok: false, state: 'disabled', verdict: 'invalid', why: 'credenziali non valide', ms };
      } else {
        const exp = +u.exp_date ? +u.exp_date * 1000 : null;
        const cons = +u.active_cons || 0;
        // Su molti pannelli max_connections = 0 significa "illimitate", non "satura".
        const rawMax = u.max_connections;
        const unlimited = rawMax === undefined || rawMax === null || +rawMax === 0;
        const max = unlimited ? 0 : +rawMax;
        const free = unlimited ? 0 : Math.max(0, max - cons);
        const formats = Array.isArray(u.allowed_output_formats) ? u.allowed_output_formats.map(String) : null;
        const st = String(u.status || 'Active').toLowerCase();

        v = { ok: true, state: 'online', verdict: 'ready', why: '', http: r.status, exp, cons, max, unlimited, free, formats, ms };
        if (st !== 'active') {
          const map = { expired: 'scaduta', disabled: 'disattivata', banned: 'bloccata' };
          Object.assign(v, {
            ok: false,
            state: st === 'expired' ? 'expired' : 'disabled',
            verdict: st === 'expired' ? 'expired' : 'disabled',
            why: map[st] || 'account ' + st,
          });
        } else if (exp && exp < Date.now()) {
          Object.assign(v, { ok: false, state: 'expired', verdict: 'expired', why: 'scaduta' });
        } else if (!unlimited && cons >= max) {
          Object.assign(v, { ok: false, state: 'busy', verdict: 'busy', why: 'occupata' });
        }
      }
    }
  } catch (e) {
    const ms = Date.now() - t0;
    v = {
      ok: false,
      state: 'offline',
      verdict: 'offline',
      why: e && e.name === 'TimeoutError' ? 'timeout (>9s)' : 'offline / bloccata',
      ms,
    };
  }
  stCache.set(key, { t: Date.now(), v });
  return v;
}

// Prova a scaricare i primi byte del flusso: conferma MPEG-TS / HLS, scarta HTML d'errore.
// Riporta anche status HTTP e content-type per capire il motivo di un 403.
async function probeUrl(url, ua = 'VLC/3.0.20', ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': ua, Range: 'bytes=0-4095' },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (!r.ok) return { ok: false, http: r.status, ct, why: `HTTP ${r.status}` };
    const reader = r.body.getReader();
    const { value, done } = await reader.read();
    reader.cancel().catch(() => {});
    if (done || !value || !value.length) return { ok: false, http: r.status, ct, why: 'stream vuoto' };
    if (ct.includes('mpegurl') || ct.includes('m3u8')) {
      const head = new TextDecoder().decode(value.slice(0, 32));
      return head.includes('#EXTM3U')
        ? { ok: true, http: r.status, ct, kind: 'hls', why: 'HLS' }
        : { ok: false, http: r.status, ct, why: 'playlist non valida' };
    }
    if (value[0] === 0x47) return { ok: true, http: r.status, ct, kind: 'ts', why: 'MPEG-TS' };
    const head = new TextDecoder().decode(value.slice(0, 64)).trim();
    if (head.startsWith('<')) return { ok: false, http: r.status, ct, why: 'HTML (errore provider)' };
    return { ok: true, http: r.status, ct, kind: 'data', why: 'flusso dati' };
  } catch (e) {
    return { ok: false, http: 0, ct: '', why: e && e.name === 'AbortError' ? 'timeout' : 'non raggiungibile' };
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

// Wrapper storico: serve solo a sapere sì/no.
const probeStream = (url) => probeUrl(url);

// Varianti della stessa URL: formato (.ts/.m3u8) e User-Agent.
// Serve a capire se il 403 dipende dal formato o dal client.
function urlVariants(u) {
  const out = [];
  const add = (url, ua, label) => {
    if (!out.some((x) => x.url === url && x.ua === ua)) out.push({ url, ua, label });
  };
  add(u, 'VLC/3.0.20', 'originale · UA VLC');
  add(u, 'Mozilla/5.0', 'originale · UA browser');
  const hls = u.replace(/\.ts(\?|$)/i, '.m3u8$1');
  if (hls !== u) {
    add(hls, 'VLC/3.0.20', 'HLS .m3u8 · UA VLC');
    add(hls, 'Mozilla/5.0', 'HLS .m3u8 · UA browser');
  }
  return out;
}

// Verifica a due livelli:
//  - quick: stato account da player_api (online / scaduta / occupata / credenziali / offline)
//  - deep:  + formato supportato, get.php con #EXTINF e probe del primo canale
export async function xtVerify(s, deep = false, items = null) {
  const t0 = Date.now();
  const base = await xtStatus(s, true);
  const host = cleanBase(s.u);
  const out = { ...base, host, checkMs: Date.now() - t0 };
  if (!base.ok) return out;

  if (base.formats && !base.formats.includes('ts') && !base.formats.includes('m3u8')) {
    return {
      ...out,
      ok: false,
      verdict: 'bad_format',
      why: 'formato output non supportato (' + base.formats.join(', ') + ')',
    };
  }
  if (!deep) return out;
  out.deep = true;

  const onlyHls = !!(base.formats && !base.formats.includes('ts') && base.formats.includes('m3u8'));
  const collectSrc = onlyHls ? { ...s, of: 'm3u8' } : s;

  let list = items;
  let collectMs;
  if (!list) {
    const c0 = Date.now();
    try {
      list = await collect(collectSrc);
    } catch (e) {
      return {
        ...out,
        ok: false,
        verdict: 'no_channels',
        why: String(e.message || e),
        collectMs: Date.now() - c0,
      };
    }
    collectMs = Date.now() - c0;
    out.collectMs = collectMs;
  }
  const allowed = list.filter((c) => groupAllowed(s, c.group));
  if (!allowed.length) {
    return { ...out, ok: false, verdict: 'no_channels', why: 'nessun canale nei gruppi scelti' };
  }
  const groups = new Set(allowed.map((c) => c.group)).size;

  // Non aprire lo stream se il test lascerebbe 0 slot liberi: altrimenti il player
  // verrebbe rifiutato ("accesso negato" / max connessioni) subito dopo la verifica.
  const canProbe = base.unlimited || (base.free || 0) >= 2;
  if (!canProbe) {
    return {
      ...out,
      verdict: 'ready',
      channels: allowed.length,
      groups,
      probeSkipped: true,
      probe: { ok: null, why: 'non testato: il test occuperebbe l’ultimo slot libero' },
      suggestOf: onlyHls ? 'm3u8' : undefined,
      totalMs: Date.now() - t0,
    };
  }

  const p0 = Date.now();
  const probe = await probeStream(allowed[0].url);
  let probeMs = Date.now() - p0;
  if (probe.ok) {
    return {
      ...out,
      verdict: 'ready',
      channels: allowed.length,
      groups,
      probe,
      probeMs,
      suggestOf: onlyHls ? 'm3u8' : undefined,
      totalMs: Date.now() - t0,
    };
  }

  // Il provider può rifiutare il formato .ts (403) anche se l'account è attivo.
  // Riprova in HLS prima di dichiarare la lista rotta.
  const hlsUrl = allowed[0].url.replace(/\.ts(\?|$)/i, '.m3u8$1');
  if (hlsUrl !== allowed[0].url) {
    const p1 = Date.now();
    const probeHls = await probeUrl(hlsUrl);
    probeMs += Date.now() - p1;
    if (probeHls.ok) {
      return {
        ...out,
        verdict: 'ready',
        channels: allowed.length,
        groups,
        probe: probeHls,
        tsProbe: probe,
        probeMs,
        suggestOf: 'm3u8',
        why: '',
        totalMs: Date.now() - t0,
      };
    }
  }

  return {
    ...out,
    ok: false,
    verdict: 'stream_dead',
    why: probe.why,
    channels: allowed.length,
    groups,
    probe,
    probeMs,
    totalMs: Date.now() - t0,
  };
}

// Diagnosi stream: prova la URL reale che finirà nel player con varianti di
// formato e User-Agent, riportando status HTTP e tipo di risposta.
export async function xtStreamDiag(s, items = null) {
  const base = await xtStatus(s, true);
  const out = { ...base, host: cleanBase(s.u), variants: [] };
  if (!base.ok) return out;

  let list = items;
  let collectErr = null;
  if (!list) {
    try {
      list = await collect(s);
    } catch (e) {
      collectErr = String(e.message || e);
    }
  }
  const allowed = (list || []).filter((c) => groupAllowed(s, c.group));
  if (!allowed.length) {
    return {
      ...out,
      ok: false,
      verdict: 'no_channels',
      why: collectErr || 'nessun canale nei gruppi scelti',
      variants: [],
    };
  }

  const first = allowed[0];
  // Sequenziale: ogni prova apre uno stream e su account con pochi slot non
  // vogliamo occuparli tutti insieme.
  const variants = await mapLimit(urlVariants(first.url), 1, async (v) => {
    const p = await probeUrl(v.url, v.ua);
    return {
      label: v.label,
      ua: v.ua,
      url: v.url,
      ok: p.ok,
      http: p.http,
      ct: p.ct,
      kind: p.kind,
      why: p.why,
    };
  });

  return {
    ...out,
    verdict: 'ready',
    channel: infParts(first.inf).name,
    group: first.group,
    url: first.url,
    variants,
  };
}

// Campiona active_cons nel tempo per capire se la lista è occupata da altri.
export async function xtOccupancy(s, samples = 3, gapMs = 3500) {
  const vals = [];
  let last = null;
  for (let k = 0; k < samples; k++) {
    const v = await xtStatus(s, true);
    if (v.verdict !== 'ready' && v.verdict !== 'busy') {
      return { ...v, occupancy: 'unknown', samples: vals };
    }
    vals.push(v.cons || 0);
    last = v;
    if (k < samples - 1) await new Promise((r) => setTimeout(r, gapMs));
  }
  const mx = Math.max(...vals);
  const mn = Math.min(...vals);
  let occupancy = 'free';
  let note = 'Nessuna connessione attiva: libera.';
  if (mn > 0 && mx === mn) {
    occupancy = 'external';
    note = 'Connessioni attive mentre non stai riproducendo: probabile uso esterno o sessione zombie.';
  } else if (mx > mn) {
    occupancy = 'fluctuating';
    note = 'Le connessioni cambiano nel tempo: probabile account condiviso o uso intermittente.';
  } else if (mx > 0) {
    occupancy = 'active';
    note = 'Connessione attiva.';
  }
  return {
    ok: true,
    verdict: last.verdict,
    occupancy,
    note,
    samples: vals,
    cons: last.cons,
    max: last.max,
    unlimited: last.unlimited,
    exp: last.exp,
  };
}

// Selezione liste da includere nella playlist finale:
// - mode === 'manual': usa le liste spuntate (s.e !== 0), scartando quelle sicuramente non valide
// - mode === 'pool': tra le liste del pool, prende le prime N libere (più slot liberi prima)
export async function pickActive(cfg, fresh = false) {
  const all = (cfg.s || []).filter((s) => !s.t || s.t === 'xtream');
  const selected = all.filter((s) => s.e !== 0);
  const mode = cfg.mode === 'pool' ? 'pool' : 'manual';

  if (mode === 'manual') {
    if (!selected.length) return { mode, act: [], skipped: [], notes: 'nessuna lista selezionata' };
    const statuses = await mapLimit(selected, 6, (s) => xtStatus(s, fresh));
    const act = [];
    const skipped = [];
    selected.forEach((s, i) => {
      const st = statuses[i];
      // offline/timeout lasciano il dubbio: includo comunque per non rompere una playlist valida.
      if (st.verdict === 'expired' || st.verdict === 'invalid' || st.verdict === 'disabled' || st.verdict === 'busy') {
        skipped.push({ n: s.n, reason: st.why || st.verdict });
      } else {
        act.push(s);
      }
    });
    return {
      mode,
      act,
      skipped,
      notes: act.length ? `manuale: ${act.map((s) => s.n).join(', ')}` : 'nessuna lista valida selezionata',
    };
  }

  const limit = Math.max(1, +cfg.n || 3);
  const pool = selected.filter((s) => s.pl !== 0);
  if (!pool.length) {
    return { mode, act: [], skipped: [], notes: 'nessuna lista nel pool' };
  }

  const statuses = await mapLimit(pool, 6, (s) => xtStatus(s, fresh));
  const ready = [];
  const skipped = [];

  pool.forEach((s, i) => {
    const st = statuses[i];
    if (st.verdict === 'ready') ready.push({ s, st });
    else skipped.push({ n: s.n, reason: st.why || st.verdict });
  });

  // Più slot liberi prima: meno rischio di trovare l'account saturo al momento del play.
  ready.sort((a, b) => (b.st.unlimited ? 1e9 : b.st.free) - (a.st.unlimited ? 1e9 : a.st.free));
  const act = ready.slice(0, limit).map((x) => x.s);
  ready.slice(limit).forEach((x) => skipped.push({ n: x.s.n, reason: 'riserva (libera)' }));

  return {
    mode,
    act,
    skipped,
    notes: `pool (${act.length}/${limit}): ${act.map((s) => s.n).join(', ') || 'nessuna'}` +
      (skipped.length ? ` | escluse: ${skipped.map((x) => `${x.n} (${x.reason})`).join(', ')}` : ''),
  };
}

// EPG automatici dalle liste Xtream attive
export async function epgUrls(cfg) {
  const { act } = await pickActive(cfg, false);
  return [...new Set(act.map((s) => xtEpgUrl(s)))];
}

// Test completo di una lista Xtream (account + canali + stream)
export async function testSource(s) {
  if (!s) return '❌ Nessuna lista da provare';
  const v = await xtVerify(s, true);
  const d = v.exp ? new Date(v.exp).toLocaleDateString('it-IT') : null;
  const max = v.unlimited ? '∞' : v.max;
  if (v.verdict === 'ready') {
    return `🟢 Pronta (${v.cons || 0}/${max} connessioni${v.channels ? `, ${v.channels} canali` : ''}${v.probe && v.probe.ok ? ', stream OK' : ''})${d ? ' · scade il ' + d : ''} · ${v.ms}ms`;
  }
  const icon = v.verdict === 'busy' ? '🟡' : '🔴';
  return `${icon} ${v.why || v.verdict}${d ? ' (scadenza ' + d + ')' : ''}${v.max !== undefined ? ` · connessioni ${v.cons || 0}/${max}` : ''} · ${v.ms}ms`;
}
