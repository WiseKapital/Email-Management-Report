const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

let geoip = null;
try { geoip = require('geoip-lite'); } catch { geoip = null; }

const ISPS_MLJ = ['Hotmail', 'Outlook', 'Gmail', 'Yahoo', 'Aol', 'iCloud', 'Other'];
const ISPS_SEG = ['Outlook', 'Hotmail', 'Gmail', 'Yahoo', 'iCloud', 'Aol', 'Other'];
const MESES_CARPETA = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
];
const MESES_CARPETA_CAP = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];
const MESES_CORTOS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function obtenerAyerColombia() {
    const ahoraCol = new Date(Date.now() - 5 * 60 * 60 * 1000);
    const hoyCol = ahoraCol.toISOString().slice(0, 10);
    const ayerCol = new Date(ahoraCol.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return { hoyCol, ayerCol };
}

const ISP_EXACT = {
    'gmail.com': 'Gmail', 'googlemail.com': 'Gmail',
    'hotmail.com': 'Hotmail', 'hotmail.ca': 'Hotmail', 'hotmail.fr': 'Hotmail',
    'hotmail.es': 'Hotmail', 'hotmail.de': 'Hotmail', 'hotmail.co.uk': 'Hotmail',
    'hotmail.co.nz': 'Hotmail', 'hotmail.com.ar': 'Hotmail', 'hotmail.com.mx': 'Hotmail',
    'outlook.com': 'Outlook', 'outlook.es': 'Outlook', 'outlook.com.ar': 'Outlook',
    'outlook.co.nz': 'Outlook', 'live.com': 'Outlook', 'live.ca': 'Outlook',
    'live.fr': 'Outlook', 'live.com.ar': 'Outlook', 'msn.com': 'Outlook',
    'yahoo.com': 'Yahoo', 'yahoo.ca': 'Yahoo', 'yahoo.co.uk': 'Yahoo',
    'yahoo.fr': 'Yahoo', 'yahoo.de': 'Yahoo', 'yahoo.es': 'Yahoo',
    'yahoo.com.ar': 'Yahoo', 'yahoo.com.mx': 'Yahoo', 'ymail.com': 'Yahoo', 'y7mail.com': 'Yahoo',
    'aol.com': 'Aol', 'aol.co.uk': 'Aol', 'aim.com': 'Aol',
    'icloud.com': 'iCloud', 'me.com': 'iCloud', 'mac.com': 'iCloud'
};

const ISP_KEYWORDS = [
    ['gmail', 'Gmail'], ['googlemail', 'Gmail'],
    ['hotmail', 'Hotmail'], ['outlook', 'Outlook'], ['live.', 'Outlook'],
    ['yahoo', 'Yahoo'], ['ymail', 'Yahoo'],
    ['aol.', 'Aol'], ['icloud', 'iCloud']
];

function classifyISP(valor) {
    if (!valor) return 'Other';
    let text = String(valor).toLowerCase().trim();
    if (text.includes('@')) text = text.split('@').pop();
    text = text.replace(/\s+/g, '').replace('apple', 'icloud');
    if (ISP_EXACT[text]) return ISP_EXACT[text];
    for (const [kw, name] of ISP_KEYWORDS) {
        if (text.includes(kw)) return name;
    }
    return 'Other';
}

function extraerDominioEmail(valor) {
    if (!valor) return 'Unknown';
    let text = String(valor).trim().toLowerCase();
    const m = text.match(/<([^>]+)>/);
    if (m) text = m[1].trim();
    if (text.includes('@')) text = text.split('@').pop().trim();
    return text || 'Unknown';
}

function nuevoMapaISPs() {
    const mapa = {};
    for (const isp of ISPS_MLJ) {
        mapa[isp] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0, Complaint: 0, UnsubBlocked: 0 };
    }
    return mapa;
}

function parseCsvLine(line) {
    const res = []; let cur = '', q = false;
    for (const ch of line) {
        if (ch === '"') q = !q;
        else if (ch === ',' && !q) { res.push(cur.trim()); cur = ''; }
        else cur += ch;
    }
    return [...res, cur.trim()].map(s => s.replace(/^"|"$/g, '').trim());
}

const esperar = (ms) => new Promise(r => setTimeout(r, ms));
const cleanSourceVal = (v) => {
    const s = String(v ?? '').trim();
    return (!s || s.toLowerCase() === 'null') ? '' : s;
};
const nuevoSourceRow = (totalLeads = 0) => ({ TotalLeads: totalLeads, Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 });

// =======================================================
// 0. MAPA DE CÓDIGOS DE CAMPAÑA Y LISTA DE SEGMENTS PERMITIDOS
// =======================================================
function cargarMapaCodigos(anioNum, mesNum) {
    const codeToBrand = {};
    const rutaRaiz = 'campaign_codes.json';
    const rutaLegacy = path.join(String(anioNum), 'Campaign codes', MESES_CARPETA_CAP[mesNum - 1], 'campaign_codes.json');
    const rutaCodes = fs.existsSync(rutaRaiz) ? rutaRaiz : rutaLegacy;
    try {
        if (fs.existsSync(rutaCodes)) {
            const raw = JSON.parse(fs.readFileSync(rutaCodes, 'utf8'));
            const mapa = raw?.brands || raw || {};
            for (const [brand, codesStr] of Object.entries(mapa)) {
                for (const c of String(codesStr || '').split(/[,;\s]+/)) {
                    const code = c.trim().toUpperCase();
                    if (code) codeToBrand[code] = brand.trim();
                }
            }
            console.log(`Campaign codes cargados (${Object.keys(codeToBrand).length} codigos) desde: ${rutaCodes}`);
        }
    } catch (e) {
        console.warn(`Aviso leyendo ${rutaCodes}: ${e.message}`);
    }
    return codeToBrand;
}

function cargarSegmentsNames() {
    const ruta = 'Segments_names.json';
    const allowedMap = new Map(); // lower -> nombre canonico
    try {
        if (fs.existsSync(ruta)) {
            const raw = JSON.parse(fs.readFileSync(ruta, 'utf8'));
            const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.segments) ? raw.segments : []);
            for (const item of list) {
                const name = String(item || '').trim();
                if (name) {
                    const key = name.toLowerCase();
                    if (!allowedMap.has(key)) allowedMap.set(key, name);
                }
            }
        }
    } catch (e) {
        console.warn(`Aviso leyendo ${ruta}: ${e.message}`);
    }
    console.log(`Segments_names.json cargado (${allowedMap.size} segmentos): ${[...allowedMap.values()].join(', ') || 'ninguno'}`);
    return allowedMap;
}

function limpiarCid(titulo) {
    return String(titulo || '')
        .replace(/\s*-\s*Draft$/i, '')
        .replace(/\s*\(Copy\)$/i, '')
        .replace(/_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]+$/, '')
        .trim();
}

function resolverBrandPorTitulo(titulo, codeToBrand) {
    if (!titulo) return 'Unknown';
    const clean = limpiarCid(titulo)
        .replace(/^Copy of\s+/i, '')
        .replace(/^(?:MLJ(?:SH|1|2)|SEGSH|SEG)(?:US|CA|NZ|UK)?(?=\d|[A-Za-z_])/i, '').trim();
    const upper = clean.toUpperCase();
    const codigos = Object.keys(codeToBrand).sort((a, b) => b.length - a.length);

    const buscar = (allowUnderscoreAfter) => {
        for (const code of codigos) {
            let pos = 0, idx;
            while ((idx = upper.indexOf(code, pos)) !== -1) {
                const prev = clean[idx - 1] || '';
                const next = clean[idx + code.length] || '';
                if (!/[A-Za-z]/.test(prev) && (allowUnderscoreAfter ? !/[A-Z]/.test(next) : !/[A-Z_]/.test(next))) {
                    return codeToBrand[code];
                }
                pos = idx + 1;
            }
        }
        return '';
    };

    return buscar(false) || buscar(true) || clean || 'Unknown';
}

function formatCampDomains(domMap) {
    const entries = Object.entries(domMap || {}).filter(([d]) => d && d !== 'Unknown');
    if (!entries.length) return '';
    if (entries.length === 1) return entries[0][0];
    return entries
        .map(([d, w]) => [d, (w.clicks || 0) > 0 ? w.clicks : (w.deliv || 1)])
        .sort((a, b) => b[1] - a[1])
        .map(([d, v]) => `${d}:${v}`)
        .join('|');
}

// =======================================================
// 1. MAILJET (ISP + Dominio + Brand + Campaign + Source)
// =======================================================
async function fetchMailjetPage(url, headers, intentos = 3) {
    for (let i = 1; i <= intentos; i++) {
        try {
            const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
            if (res.ok) {
                const raw = await res.text();
                return JSON.parse(raw.replace(/:\s*(\d{16,})(?=[,\s}\]])/g, ':"$1"'));
            }
            if ([429, 500, 502, 503, 504].includes(res.status) && i < intentos) {
                await esperar(i * 2000);
                continue;
            }
            throw new Error(`Mailjet HTTP ${res.status} en ${url}`);
        } catch (err) {
            if (i === intentos) throw err;
            await esperar(i * 2000);
        }
    }
}

async function fetchAllMailjet(urlBase, headers) {
    const todos = [];
    let offset = 0;
    const limit = 1000;
    while (true) {
        const sep = urlBase.includes('?') ? '&' : '?';
        const json = await fetchMailjetPage(`${urlBase}${sep}Limit=${limit}&Offset=${offset}`, headers);
        const data = json.Data || [];
        todos.push(...data);
        if (data.length < limit) break;
        offset += limit;
    }
    return todos;
}

async function obtenerSourcesMailjet(nombreCuenta, headers, allowedSegments) {
    const emailToSource = new Map();
    const sourceCounts = {};
    if (!allowedSegments || allowedSegments.size === 0) return { emailToSource, sourceCounts };
    for (const canonical of allowedSegments.values()) sourceCounts[canonical] = 0;
    try {
        const [contacts, contactData] = await Promise.all([
            fetchAllMailjet('https://api.mailjet.com/v3/REST/contact', headers),
            fetchAllMailjet('https://api.mailjet.com/v3/REST/contactdata', headers)
        ]);
        const idToEmail = new Map();
        for (const c of contacts) {
            if (c.ID != null && c.Email) idToEmail.set(String(c.ID), String(c.Email).trim().toLowerCase());
        }
        for (const row of contactData) {
            const sObj = (row.Data || []).find(d => String(d.Name || '').toLowerCase() === 'source');
            const rawSrc = cleanSourceVal(sObj?.Value);
            if (!rawSrc) continue;
            const canonical = allowedSegments.get(rawSrc.toLowerCase());
            if (!canonical) continue;
            sourceCounts[canonical] = (sourceCounts[canonical] || 0) + 1;
            const em = idToEmail.get(String(row.ContactID ?? row.ID));
            if (em) emailToSource.set(em, canonical);
        }
        console.log(`${nombreCuenta} Sources Mailjet (filtrados) -> ${Object.keys(sourceCounts).length} sources | ${emailToSource.size} emails mapeados`);
    } catch (e) {
        console.warn(`${nombreCuenta} aviso sources Mailjet (${e.message})`);
    }
    return { emailToSource, sourceCounts };
}

async function procesarMailjet(nombreCuenta, apiKey, secretKey, fechaStr, codeToBrand = {}, allowedSegments = new Map()) {
    const auth = Buffer.from(`${apiKey}:${secretKey}`).toString('base64');
    const headers = { Authorization: `Basic ${auth}` };
    const [y, m, d] = fechaStr.split('-').map(Number);

    const fromMs = Date.UTC(y, m - 1, d, 5, 0, 0, 0);
    const toMs = Date.UTC(y, m - 1, d + 1, 4, 59, 59, 999);
    const fromTS = new Date(fromMs).toISOString().slice(0, 19) + 'Z';
    const toTS = new Date(Date.UTC(y, m - 1, d + 1, 5, 0, 0)).toISOString().slice(0, 19) + 'Z';

    const enAyer = (iso) => {
        if (!iso) return true;
        const t = Date.parse(iso);
        return Number.isNaN(t) || (t >= fromMs && t <= toMs);
    };

    const porISP = nuevoMapaISPs();
    const porDominio = {};
    const porBrand = {};
    const porCampaign = {};
    const porSource = {};
    const campDomainWeights = {};

    const { emailToSource, sourceCounts } = await obtenerSourcesMailjet(nombreCuenta, headers, allowedSegments);
    for (const [src, cnt] of Object.entries(sourceCounts)) {
        porSource[src] = nuevoSourceRow(cnt);
    }

    const senderMap = {};
    try {
        const senders = await fetchAllMailjet('https://api.mailjet.com/v3/REST/sender', headers);
        for (const s of senders) {
            if (s.ID != null && s.Email) {
                const dom = extraerDominioEmail(s.Email);
                senderMap[String(s.ID)] = dom;
                if ((!s.Status || String(s.Status).toLowerCase() === 'active') && dom && dom !== 'Unknown') {
                    if (!porDominio[dom]) porDominio[dom] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
                }
            }
        }
    } catch (e) {
        console.warn(`${nombreCuenta} aviso senders (${e.message})`);
    }

    const mensajes = await fetchAllMailjet(
        `https://api.mailjet.com/v3/REST/message?FromTS=${fromTS}&ToTS=${toTS}&ShowContactAlt=true&ShowSubject=true`,
        headers
    );

    const campBrandMap = {};
    const campTitleMap = {};
    const campIds = [...new Set(mensajes.map(x => String(x.CampaignID || '')).filter(id => id && id !== '0'))];
    for (const cid of campIds) {
        try {
            const cRes = await fetchMailjetPage(`https://api.mailjet.com/v3/REST/campaign/${cid}`, headers);
            const cObj = cRes?.Data?.[0];
            let title = cObj?.Subject || '';
            const nlId = cObj?.NewsLetterID || String(cObj?.CustomValue || '').match(/mj\.nl=(\d+)/i)?.[1];
            if (nlId) {
                const dRes = await fetchMailjetPage(`https://api.mailjet.com/v3/REST/campaigndraft/${nlId}`, headers).catch(() => null);
                if (dRes?.Data?.[0]?.Title) title = dRes.Data[0].Title;
            }
            const cleanTitle = limpiarCid(title || cid) || String(cid);
            campTitleMap[cid] = cleanTitle;
            campBrandMap[cid] = resolverBrandPorTitulo(cleanTitle, codeToBrand);
        } catch {
            campTitleMap[cid] = cid;
            campBrandMap[cid] = 'Unknown';
        }
    }

    let openIds = null;
    try {
        const opens = await fetchAllMailjet(`https://api.mailjet.com/v3/REST/openinformation?FromTS=${fromTS}&ToTS=${toTS}`, headers);
        openIds = new Set(opens.filter(o => enAyer(o.OpenedAt)).map(o => String(o.MessageID)));
    } catch (e) {
        console.warn(`${nombreCuenta} aviso openinformation (${e.message}) -> usando Status del mensaje`);
    }

    let clickIds = null;
    try {
        const clicks = await fetchAllMailjet(`https://api.mailjet.com/v3/REST/clickstatistics?FromTS=${fromTS}&ToTS=${toTS}`, headers);
        clickIds = new Set(clicks.filter(c => enAyer(c.ClickedAt)).map(c => String(c.MessageID)));
    } catch (e) {
        console.warn(`${nombreCuenta} aviso clickstatistics (${e.message}) -> usando Status del mensaje`);
    }

    const sumarMetricas = (mapa, key, deliv, soft, hard, open, click) => {
        if (!mapa[key]) mapa[key] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
        const row = mapa[key];
        if (deliv) row.Delivered += 1;
        if (soft) row.SoftBounce += 1;
        if (hard) row.HardBounce += 1;
        if (open) row.Open += 1;
        if (click) row.Click += 1;
    };

    for (const msg of mensajes) {
        if (msg.ArrivedAt && !enAyer(msg.ArrivedAt)) continue;
        const campId = Number(msg.CampaignID || 0);
        const subj = String(msg.Subject || '');
        if (campId === 0 || /\[test\]|\btest\b/i.test(subj)) continue;

        const idStr = String(msg.ID);
        const campIdStr = String(msg.CampaignID);
        const st = String(msg.Status || '').toLowerCase();
        const emailLower = String(msg.ContactAlt || '').trim().toLowerCase();
        const isp = classifyISP(msg.ContactAlt);
        const domRemitente = (msg.SenderID != null && senderMap[String(msg.SenderID)]) || 'Unknown';
        const brandName = campBrandMap[campIdStr] || 'Unknown';
        const campTitle = campTitleMap[campIdStr] || campIdStr;

        const blocked = st === 'blocked';
        const soft = st.includes('soft') || (st === 'bounce' && !msg.StatePermanent);
        const hard = st.includes('hard') || (st === 'bounce' && Boolean(msg.StatePermanent));
        const unsub = st === 'unsub';
        const spam = st === 'spam';
        const clicked = (clickIds ? clickIds.has(idStr) : false) || st === 'clicked';
        const opened = (openIds ? openIds.has(idStr) : st === 'clicked') || st === 'opened';
        const delivered = !(hard || soft || blocked);

        const r = porISP[isp];
        if (delivered) r.Delivered += 1;
        if (soft) r.SoftBounce += 1;
        if (hard) r.HardBounce += 1;
        if (opened) r.Open += 1;
        if (clicked) r.Click += 1;
        if (spam) r.Complaint += 1;
        if (unsub || blocked) r.UnsubBlocked += 1;

        sumarMetricas(porDominio, domRemitente, delivered, soft, hard, opened, clicked);
        sumarMetricas(porBrand, brandName, delivered, soft, hard, opened, clicked);
        sumarMetricas(porCampaign, campTitle, delivered, soft, hard, opened, clicked);

        const srcName = emailToSource.get(emailLower);
        if (srcName) {
            const sr = porSource[srcName] || (porSource[srcName] = nuevoSourceRow(sourceCounts[srcName] || 0));
            if (delivered) sr.Delivered += 1;
            if (soft) sr.SoftBounce += 1;
            if (hard) sr.HardBounce += 1;
            if (opened) sr.Open += 1;
            if (clicked) sr.Click += 1;
        }

        if (domRemitente && domRemitente !== 'Unknown') {
            if (!campDomainWeights[campTitle]) campDomainWeights[campTitle] = {};
            const dw = campDomainWeights[campTitle][domRemitente] || (campDomainWeights[campTitle][domRemitente] = { deliv: 0, clicks: 0 });
            if (delivered) dw.deliv += 1;
            if (clicked) dw.clicks += 1;
        }
    }

    const porCampaignDom = {};
    for (const [ct, dm] of Object.entries(campDomainWeights)) {
        porCampaignDom[ct] = formatCampDomains(dm);
    }

    return { porISP, porDominio, porBrand, porCampaign, porCampaignDom, porSource };
}

// =======================================================
// 2. SENDGRID - ESTADÍSTICAS POR ISP + GEO
// =======================================================
async function procesarSendgrid(apiKey, fechaStr) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    const porISP = nuevoMapaISPs();
    const estados = {};

    const resISP = await fetch(
        `https://api.sendgrid.com/v3/mailbox_providers/stats?start_date=${fechaStr}&end_date=${fechaStr}&aggregated_by=day`,
        { headers }
    );
    if (!resISP.ok) throw new Error(`SendGrid ISP HTTP ${resISP.status}`);
    const dataISP = await resISP.json();

    for (const dia of (Array.isArray(dataISP) ? dataISP : [])) {
        for (const s of (dia.stats || [])) {
            const isp = classifyISP(s.name);
            const m = s.metrics || {};
            porISP[isp].Delivered += m.delivered || 0;
            porISP[isp].SoftBounce += m.blocks || 0;
            porISP[isp].HardBounce += m.bounces || 0;
            porISP[isp].Open += m.opens || 0;
            porISP[isp].Click += m.clicks || 0;
            porISP[isp].Complaint += m.spam_reports || 0;
            porISP[isp].UnsubBlocked += m.unsubscribes || 0;
        }
    }

    const resGeo = await fetch(
        `https://api.sendgrid.com/v3/geo/stats?start_date=${fechaStr}&end_date=${fechaStr}&aggregated_by=day&country=US`,
        { headers }
    );
    if (resGeo.ok) {
        const dataGeo = await resGeo.json();
        for (const dia of (Array.isArray(dataGeo) ? dataGeo : [])) {
            for (const s of (dia.stats || [])) {
                const st = String(s.name || '').trim().toUpperCase();
                if (!st || st === 'ALL' || st === 'US') continue;
                const c = (s.metrics && s.metrics.clicks) ? s.metrics.clicks : 0;
                if (c > 0) estados[st] = (estados[st] || 0) + c;
            }
        }
    }

    return { porISP, estados };
}

// =======================================================
// 2A. SENDGRID - EXPORTAR CONTACTOS -> SOURCE (FILTRADO)
// =======================================================
async function obtenerSourcesSendgrid(nombreCuenta, apiKey, allowedSegments) {
    const emailToSource = new Map();
    const sourceCounts = {};
    if (!allowedSegments || allowedSegments.size === 0) return { emailToSource, sourceCounts };
    for (const canonical of allowedSegments.values()) sourceCounts[canonical] = 0;
    const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    try {
        const rExp = await fetch('https://api.sendgrid.com/v3/marketing/contacts/exports', {
            method: 'POST', headers, body: JSON.stringify({ file_type: 'csv' }), signal: AbortSignal.timeout(20000)
        });
        if (!rExp.ok) { console.warn(`${nombreCuenta} export HTTP ${rExp.status}`); return { emailToSource, sourceCounts }; }
        const expId = (await rExp.json()).id;
        let statusJson = null;
        for (let i = 1; i <= 25; i++) {
            await esperar(4000);
            const rSt = await fetch(`https://api.sendgrid.com/v3/marketing/contacts/exports/${expId}`, { headers, signal: AbortSignal.timeout(20000) });
            if (!rSt.ok) break;
            statusJson = await rSt.json();
            if (statusJson.status === 'ready' || statusJson.status === 'failure') break;
        }
        if (!statusJson || statusJson.status !== 'ready' || !statusJson.urls?.length) {
            console.warn(`${nombreCuenta} export no listo: ${statusJson?.status}`);
            return { emailToSource, sourceCounts };
        }
        for (const url of statusJson.urls) {
            const rFile = await fetch(url, { signal: AbortSignal.timeout(60000) });
            let buf = Buffer.from(await rFile.arrayBuffer());
            if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
            const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
            if (!lines.length) continue;
            const hCsv = parseCsvLine(lines[0]).map(h => h.toLowerCase());
            const idxEmail = hCsv.findIndex(h => h === 'email');
            const idxSrc = hCsv.findIndex(h => h === 'source');
            if (idxEmail < 0 || idxSrc < 0) continue;
            for (let i = 1; i < lines.length; i++) {
                const cols = parseCsvLine(lines[i]);
                const em = String(cols[idxEmail] || '').trim().toLowerCase();
                const rawSrc = cleanSourceVal(cols[idxSrc]);
                if (!rawSrc) continue;
                const canonical = allowedSegments.get(rawSrc.toLowerCase());
                if (!canonical) continue;
                sourceCounts[canonical] = (sourceCounts[canonical] || 0) + 1;
                if (em) emailToSource.set(em, canonical);
            }
        }
        console.log(`${nombreCuenta} Sources SendGrid (filtrados) -> ${Object.keys(sourceCounts).length} sources | ${emailToSource.size} emails mapeados`);
    } catch (e) {
        console.warn(`${nombreCuenta} aviso sources SendGrid (${e.message})`);
    }
    return { emailToSource, sourceCounts };
}

// =======================================================
// 2B. SENDGRID - BREAKDOWN POR DOMINIO Y SOURCE
// =======================================================
function parseResetMs(resetHeader) {
    if (!resetHeader) return 0;
    const n = Number(resetHeader);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e9 ? n * 1000 : Date.now() + n * 1000;
}

async function procesarSendgridDominios(nombreCuenta, apiKey, fechaStr, allowedSegments = new Map()) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    const [y, m, d] = fechaStr.split('-').map(Number);

    const fromMs = Date.UTC(y, m - 1, d, 5, 0, 0, 0);
    const toMs = Date.UTC(y, m - 1, d + 1, 4, 59, 59, 999);
    const fromSec = Math.floor(fromMs / 1000);
    const toSec = Math.floor(toMs / 1000);

    const sgSourcesPromise = obtenerSourcesSendgrid(nombreCuenta, apiKey, allowedSegments);

    const porDominio = {};
    const porSource = {};
    const asegurarDom = (dom) => {
        if (!dom || dom === 'Unknown') return null;
        if (!porDominio[dom]) porDominio[dom] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
        return porDominio[dom];
    };

    try {
        const [rWl, rVs, rMs] = await Promise.all([
            fetch('https://api.sendgrid.com/v3/whitelabel/domains?limit=500', { headers, signal: AbortSignal.timeout(15000) }).catch(() => null),
            fetch('https://api.sendgrid.com/v3/verified_senders?limit=500', { headers, signal: AbortSignal.timeout(15000) }).catch(() => null),
            fetch('https://api.sendgrid.com/v3/marketing/senders', { headers, signal: AbortSignal.timeout(15000) }).catch(() => null)
        ]);
        if (rWl && rWl.ok) {
            const wl = await rWl.json().catch(() => []);
            for (const item of (Array.isArray(wl) ? wl : [])) if (item.domain) asegurarDom(String(item.domain).trim().toLowerCase());
        }
        if (rVs && rVs.ok) {
            const vs = await rVs.json().catch(() => ({}));
            for (const item of (Array.isArray(vs.results) ? vs.results : [])) if (item.from_email) asegurarDom(extraerDominioEmail(item.from_email));
        }
        if (rMs && rMs.ok) {
            const ms = await rMs.json().catch(() => []);
            for (const item of (Array.isArray(ms) ? ms : (Array.isArray(ms.results) ? ms.results : []))) {
                const em = item.from?.email || item.from_email;
                if (em) asegurarDom(extraerDominioEmail(em));
            }
        }
    } catch {}

    async function fetchSuppresions(endpoint) {
        const set = new Set();
        let offset = 0;
        const limit = 500;
        while (true) {
            try {
                const res = await fetch(
                    `https://api.sendgrid.com/v3/suppression/${endpoint}?start_time=${fromSec}&end_time=${toSec}&limit=${limit}&offset=${offset}`,
                    { headers, signal: AbortSignal.timeout(20000) }
                );
                if (!res.ok) break;
                const data = await res.json();
                if (!Array.isArray(data) || !data.length) break;
                for (const item of data) if (item.email) set.add(String(item.email).trim().toLowerCase());
                if (data.length < limit) break;
                offset += limit;
            } catch { break; }
        }
        return set;
    }

    const [bouncedEmails, invalidEmails, blockedEmails] = await Promise.all([
        fetchSuppresions('bounces'),
        fetchSuppresions('invalid_emails'),
        fetchSuppresions('blocks')
    ]);
    for (const em of invalidEmails) bouncedEmails.add(em);

    let nextAllowedAt = 0;

    async function sgActivityFetch(url, intentos = 8) {
        for (let i = 1; i <= intentos; i++) {
            const esperaAntes = nextAllowedAt - Date.now();
            if (esperaAntes > 0) await esperar(esperaAntes);
            try {
                const res = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
                const rem = res.headers.get('x-ratelimit-remaining');
                const resetMs = parseResetMs(res.headers.get('x-ratelimit-reset'));
                if (rem !== null && Number(rem) <= 0) nextAllowedAt = Math.max(Date.now() + 12000, resetMs > 0 ? resetMs + 2000 : 0);
                if (res.ok) return await res.json();
                if (res.status === 429 && i < intentos) {
                    const backoff = Math.min(65000, i * 15000);
                    const waitMs = Math.max(backoff, resetMs > 0 ? (resetMs - Date.now() + 2000) : 0);
                    console.log(`${nombreCuenta} RateLimit /v3/messages (intento ${i}/${intentos}), esperando ${Math.ceil(waitMs / 1000)}s...`);
                    nextAllowedAt = Date.now() + waitMs;
                    continue;
                }
                if ([500, 502, 503, 504].includes(res.status) && i < intentos) { await esperar(i * 3000); continue; }
                const errTxt = await res.text().catch(() => '');
                throw new Error(`SendGrid /v3/messages HTTP ${res.status} ${errTxt}`);
            } catch (err) {
                if (i < intentos && !String(err.message).includes('HTTP 4')) {
                    console.log(`${nombreCuenta} aviso red/timeout (intento ${i}/${intentos}): ${err.message}, reintentando...`);
                    await esperar(i * 5000);
                    continue;
                }
                throw err;
            }
        }
    }

    const msgMap = new Map();

    async function fetchWindow(startMs, endMs, extraFilter = '') {
        const startIso = new Date(startMs).toISOString().slice(0, 19) + 'Z';
        const endIso = new Date(endMs).toISOString().slice(0, 19) + 'Z';
        const query = `last_event_time BETWEEN TIMESTAMP "${startIso}" AND TIMESTAMP "${endIso}"${extraFilter}`;
        const url = `https://api.sendgrid.com/v3/messages?limit=1000&query=${encodeURIComponent(query)}`;
        const json = await sgActivityFetch(url);
        const msgs = Array.isArray(json.messages) ? json.messages : [];
        for (const msg of msgs) if (msg.msg_id) msgMap.set(msg.msg_id, msg);

        if (msgs.length >= 1000) {
            const spanSec = Math.floor((endMs - startMs) / 1000);
            if (spanSec > 1) {
                const midMs = Math.floor((startMs + endMs) / 2000) * 1000;
                await fetchWindow(startMs, midMs, extraFilter);
                await fetchWindow(midMs, endMs, extraFilter);
            } else if (!extraFilter) {
                await fetchWindow(startMs, endMs, ' AND status="delivered"');
                await fetchWindow(startMs, endMs, ' AND status="not_delivered"');
                await fetchWindow(startMs, endMs, ' AND status="processing"');
            } else if (extraFilter === ' AND status="delivered"') {
                await fetchWindow(startMs, endMs, ' AND status="delivered" AND to_email < "f"');
                await fetchWindow(startMs, endMs, ' AND status="delivered" AND to_email >= "f" AND to_email < "l"');
                await fetchWindow(startMs, endMs, ' AND status="delivered" AND to_email >= "l" AND to_email < "r"');
                await fetchWindow(startMs, endMs, ' AND status="delivered" AND to_email >= "r"');
            }
        }
    }

    const stepMs = 6 * 60 * 60 * 1000;
    for (let t = fromMs; t < toMs; t += stepMs) {
        await fetchWindow(t, Math.min(t + stepMs - 1000, toMs));
    }
    console.log(`${nombreCuenta} mensajes recuperados por actividad: ${msgMap.size}`);

    const { emailToSource, sourceCounts } = await sgSourcesPromise;
    for (const [src, cnt] of Object.entries(sourceCounts)) {
        porSource[src] = nuevoSourceRow(cnt);
    }
    const asegurarSrc = (src) => src ? (porSource[src] || (porSource[src] = nuevoSourceRow(sourceCounts[src] || 0))) : null;

    const unresolved = [];
    for (const msg of msgMap.values()) {
        const dom = extraerDominioEmail(msg.from_email);
        const dRow = asegurarDom(dom) || (porDominio.Unknown = porDominio.Unknown || { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 });
        const st = String(msg.status || '').toLowerCase();
        const toEm = String(msg.to_email || '').trim().toLowerCase();
        const srcName = emailToSource.get(toEm) || '';
        const sr = asegurarSrc(srcName);

        if (st === 'delivered') {
            dRow.Delivered += 1;
            if (sr) sr.Delivered += 1;
        } else if (st === 'not_delivered') {
            if (bouncedEmails.has(toEm)) {
                dRow.HardBounce += 1;
                if (sr) sr.HardBounce += 1;
            } else if (blockedEmails.has(toEm)) {
                dRow.SoftBounce += 1;
                if (sr) sr.SoftBounce += 1;
            } else {
                unresolved.push({ msgId: msg.msg_id, dom: dom || 'Unknown', src: srcName });
            }
        }

        const opens = Number(msg.opens_count || 0);
        const clicks = Number(msg.clicks_count || 0);
        dRow.Open += opens;
        dRow.Click += clicks;
        if (sr) {
            sr.Open += opens;
            sr.Click += clicks;
        }
    }

    for (let i = 0; i < unresolved.length; i++) {
        const { msgId, dom, src } = unresolved[i];
        const dRow = porDominio[dom] || (porDominio[dom] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 });
        const sr = asegurarSrc(src);
        if (i < 15 && msgId) {
            try {
                const detail = await sgActivityFetch(`https://api.sendgrid.com/v3/messages/${encodeURIComponent(msgId)}`);
                const evs = Array.isArray(detail.events) ? detail.events.map(e => String(e.event_name || '').toLowerCase()) : [];
                if (evs.includes('bounce') || evs.includes('dropped')) {
                    dRow.HardBounce += 1;
                    if (sr) sr.HardBounce += 1;
                } else {
                    dRow.SoftBounce += 1;
                    if (sr) sr.SoftBounce += 1;
                }
                continue;
            } catch {}
        }
        dRow.SoftBounce += 1;
        if (sr) sr.SoftBounce += 1;
    }

    return { porDominio, porSource };
}

// =======================================================
// 2C. SENDGRID - BREAKDOWN POR BRAND, CAMPAIGN C_ID Y DOMINIO
// =======================================================
function distribuirSoftBounce(mapa, softBounceTotal) {
    const activeEntries = Object.entries(mapa || {});
    if (softBounceTotal <= 0 || activeEntries.length === 0) return;
    if (activeEntries.length === 1) { activeEntries[0][1].SoftBounce += softBounceTotal; return; }
    const totDeliv = activeEntries.reduce((a, [, v]) => a + (v.Delivered || 0), 0);
    let rem = softBounceTotal;
    activeEntries.forEach(([, v], idx) => {
        if (idx === activeEntries.length - 1) v.SoftBounce += rem;
        else {
            const part = totDeliv > 0 ? Math.round((v.Delivered / totDeliv) * softBounceTotal) : Math.floor(softBounceTotal / activeEntries.length);
            v.SoftBounce += part;
            rem -= part;
        }
    });
}

async function procesarSendgridBrandsYCampaigns(nombreCuenta, apiKey, fechaStr, codeToBrand = {}, softBounceTotal = 0) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    const porBrand = {}, porCampaign = {}, campDomMap = {}, porCampaignDom = {};
    const targetMs = Date.parse(`${fechaStr}T12:00:00Z`);

    const senderIdToDom = {};
    try {
        const [rMs, rVs] = await Promise.all([
            fetch('https://api.sendgrid.com/v3/marketing/senders', { headers, signal: AbortSignal.timeout(15000) }).catch(() => null),
            fetch('https://api.sendgrid.com/v3/verified_senders?limit=500', { headers, signal: AbortSignal.timeout(15000) }).catch(() => null)
        ]);
        if (rMs && rMs.ok) {
            const ms = await rMs.json().catch(() => []);
            for (const s of (Array.isArray(ms) ? ms : (ms.results || []))) {
                const em = s.from?.email || s.from_email;
                if (s.id != null && em) senderIdToDom[String(s.id)] = extraerDominioEmail(em);
            }
        }
        if (rVs && rVs.ok) {
            const vs = await rVs.json().catch(() => ({}));
            for (const s of (vs.results || [])) {
                if (s.id != null && s.from_email && !senderIdToDom[String(s.id)]) senderIdToDom[String(s.id)] = extraerDominioEmail(s.from_email);
            }
        }
    } catch {}

    const singlesends = [];
    let nextUrl = 'https://api.sendgrid.com/v3/marketing/singlesends?page_size=100';
    for (let page = 0; page < 5 && nextUrl; page++) {
        const res = await fetch(nextUrl, { headers, signal: AbortSignal.timeout(15000) });
        if (!res.ok) break;
        const json = await res.json();
        singlesends.push(...(Array.isArray(json.result) ? json.result : []));
        const nxt = json._metadata?.next;
        nextUrl = nxt ? (nxt.startsWith('http') ? nxt : `https://api.sendgrid.com${nxt}`) : null;
    }

    const candidatos = singlesends.filter(ss => {
        if (ss.status !== 'triggered' || !ss.id || !ss.send_at) return false;
        const t = Date.parse(ss.send_at);
        return Number.isNaN(t) || Math.abs(targetMs - t) <= 10 * 24 * 60 * 60 * 1000;
    });

    for (const ss of candidatos) {
        try {
            const stRes = await fetch(`https://api.sendgrid.com/v3/marketing/stats/singlesends/${ss.id}?aggregated_by=day&start_date=${fechaStr}&end_date=${fechaStr}`, { headers, signal: AbortSignal.timeout(15000) });
            if (!stRes.ok) continue;
            const stJson = await stRes.json();
            let deliv = 0, hard = 0, opens = 0, clicks = 0;
            for (const r of (Array.isArray(stJson.results) ? stJson.results : [])) {
                const m = r.stats || {};
                deliv += Number(m.delivered || 0);
                hard += Number(m.bounces || 0) + Number(m.invalid_emails || 0) + Number(m.bounce_drops || 0);
                opens += Number(m.opens || 0);
                clicks += Number(m.clicks || 0);
            }
            if (deliv + hard + opens + clicks > 0) {
                const cid = limpiarCid(ss.name || ss.id) || String(ss.id);
                const brand = resolverBrandPorTitulo(cid, codeToBrand);
                if (!porBrand[brand]) porBrand[brand] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
                porBrand[brand].Delivered += deliv; porBrand[brand].HardBounce += hard; porBrand[brand].Open += opens; porBrand[brand].Click += clicks;
                if (!porCampaign[cid]) porCampaign[cid] = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
                porCampaign[cid].Delivered += deliv; porCampaign[cid].HardBounce += hard; porCampaign[cid].Open += opens; porCampaign[cid].Click += clicks;

                let sid = ss.email_config?.sender_id;
                if (sid == null) {
                    const det = await fetch(`https://api.sendgrid.com/v3/marketing/singlesends/${ss.id}`, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null);
                    if (det && det.ok) sid = (await det.json().catch(() => ({}))).email_config?.sender_id;
                }
                if (sid != null) {
                    let dom = senderIdToDom[String(sid)];
                    if (!dom) {
                        const sDet = await fetch(`https://api.sendgrid.com/v3/marketing/senders/${sid}`, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null);
                        if (sDet && sDet.ok) {
                            const sj = await sDet.json().catch(() => ({}));
                            const em = sj.from?.email || sj.from_email;
                            if (em) dom = senderIdToDom[String(sid)] = extraerDominioEmail(em);
                        }
                    }
                    if (dom && dom !== 'Unknown') {
                        if (!campDomMap[cid]) campDomMap[cid] = {};
                        const dw = campDomMap[cid][dom] || (campDomMap[cid][dom] = { deliv: 0, clicks: 0 });
                        dw.deliv += deliv; dw.clicks += clicks;
                    }
                }
            }
        } catch {}
    }

    for (const [ct, dm] of Object.entries(campDomMap)) porCampaignDom[ct] = formatCampDomains(dm);
    distribuirSoftBounce(porBrand, softBounceTotal);
    distribuirSoftBounce(porCampaign, softBounceTotal);
    console.log(`${nombreCuenta} Single Sends -> brands: ${Object.keys(porBrand).length} | campaign C_IDs: ${Object.keys(porCampaign).length}`);
    return { porBrand, porCampaign, porCampaignDom };
}

// =======================================================
// 3. CLOUDFLARE D1 (solo clics de AYER -> Estados USA)
// =======================================================
async function obtenerEstadosCloudflare(urlBase, fechaStr) {
    const porCuenta = { MLJ1: {}, MLJ2: {}, MLJ_SH: {} };
    if (!urlBase || !urlBase.startsWith('http') || !geoip) return porCuenta;
    const sep = urlBase.includes('?') ? '&' : '?';
    const res = await fetch(`${urlBase}${sep}fecha=${fechaStr}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const clics = (await res.json()).clics || [];
    console.log(`Cloudflare D1 clics encontrados para ${fechaStr}: ${clics.length}`);
    for (const c of clics) {
        if (c.fecha !== fechaStr || !c.ip || Number(c.campaign_id || 0) === 0) continue;
        const geo = geoip.lookup(c.ip);
        if (geo && geo.country === 'US' && geo.region) {
            const cta = c.cuenta || 'MLJ1';
            if (!porCuenta[cta]) porCuenta[cta] = {};
            const st = String(geo.region).toUpperCase();
            porCuenta[cta][st] = (porCuenta[cta][st] || 0) + 1;
        }
    }
    return porCuenta;
}

// =======================================================
// 4. GUARDAR CSVs: maildata, ESP - IP Breakdown, ESP-Brand, ESP - Campaign, ESP - Segment
// =======================================================
const pct = (n, d) => (d > 0 ? ((n / d) * 100).toFixed(2) + '%' : '0.00%');
const formatEstados = (mapa) => {
    const items = Object.entries(mapa || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    return items.length ? items.map(([k, v]) => `${k}: ${v}`).join(' | ') : '';
};
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const filaCSV = (esp, domain, m, usStates = '') => [
    esp, domain, m.Delivered, m.SoftBounce, m.HardBounce, m.Open, pct(m.Open, m.Delivered),
    m.Click, pct(m.Click, m.Open), pct(m.Click, m.Delivered), m.Complaint, m.UnsubBlocked,
    '', '', '', usStates, ''
].map(csvCell).join(',');

function sumarBloque(porISP) {
    const tot = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0, Complaint: 0, UnsubBlocked: 0 };
    for (const m of Object.values(porISP)) for (const k of Object.keys(tot)) tot[k] += m[k];
    return tot;
}
function sumarBloqueMapa(porClave) {
    const tot = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
    for (const m of Object.values(porClave || {})) for (const k of Object.keys(tot)) tot[k] += (m[k] || 0);
    return tot;
}
function filaBreakdownCSV(nombre, m, extra = null) {
    const vol = (m.Delivered || 0) + (m.SoftBounce || 0) + (m.HardBounce || 0);
    const cols = [nombre, vol, m.Delivered || 0, m.SoftBounce || 0, m.HardBounce || 0, m.Open || 0, m.Click || 0];
    if (extra !== null) cols.push(extra);
    return cols.map(csvCell).join(',');
}
function guardarBreakdownCSV(rutaArchivo, header, bloques, withDomainCol = false) {
    const lineas = [header];
    for (const blk of bloques) {
        lineas.push(filaBreakdownCSV(blk.nombre, sumarBloqueMapa(blk.mapa), withDomainCol ? '' : null));
        const entries = Object.entries(blk.mapa || {}).sort((a, b) => {
            const va = (a[1].Delivered || 0) + (a[1].SoftBounce || 0) + (a[1].HardBounce || 0);
            const vb = (b[1].Delivered || 0) + (b[1].SoftBounce || 0) + (b[1].HardBounce || 0);
            return vb - va || a[0].localeCompare(b[0]);
        });
        for (const [clave, metrics] of entries) {
            lineas.push(filaBreakdownCSV(clave, metrics, withDomainCol ? ((blk.doms && blk.doms[clave]) || '') : null));
        }
    }
    fs.mkdirSync(path.dirname(rutaArchivo), { recursive: true });
    fs.writeFileSync(rutaArchivo, '\uFEFF' + lineas.join('\r\n'), 'utf8');
}
function guardarSegmentCSV(rutaArchivo, bloques) {
    const lineas = ['ESP/Source,Total leads,VOLUME,Delivered,Soft Bounce,Hard Bounce,Opened,Clicks'];
    for (const blk of bloques) {
        const tot = { TotalLeads: 0, Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0 };
        for (const m of Object.values(blk.mapa || {})) for (const k of Object.keys(tot)) tot[k] += (m[k] || 0);
        const totVol = tot.Delivered + tot.SoftBounce + tot.HardBounce;
        lineas.push([blk.nombre, tot.TotalLeads, totVol, tot.Delivered, tot.SoftBounce, tot.HardBounce, tot.Open, tot.Click].map(csvCell).join(','));
        const entries = Object.entries(blk.mapa || {}).sort((a, b) => {
            const va = (a[1].Delivered || 0) + (a[1].SoftBounce || 0) + (a[1].HardBounce || 0);
            const vb = (b[1].Delivered || 0) + (b[1].SoftBounce || 0) + (b[1].HardBounce || 0);
            return (b[1].TotalLeads - a[1].TotalLeads) || (vb - va) || a[0].localeCompare(b[0]);
        });
        for (const [src, m] of entries) {
            const vol = (m.Delivered || 0) + (m.SoftBounce || 0) + (m.HardBounce || 0);
            lineas.push([src, m.TotalLeads || 0, vol, m.Delivered || 0, m.SoftBounce || 0, m.HardBounce || 0, m.Open || 0, m.Click || 0].map(csvCell).join(','));
        }
    }
    fs.mkdirSync(path.dirname(rutaArchivo), { recursive: true });
    fs.writeFileSync(rutaArchivo, '\uFEFF' + lineas.join('\r\n'), 'utf8');
}

// =======================================================
// 5. ENVIAR REG / PLAYER (con LEAD_ID y TOTAL_AMOUNT) A GOOGLE SHEETS
// =======================================================
function extraerLeadIdDeCid(cId) {
    if (!cId) return '';
    const s = String(cId).replace(/\s*-\s*Draft$/i, '').replace(/\s*\(Copy\)$/i, '').trim();
    const m = s.match(/_((?=[A-Za-z0-9]*\d)[A-Za-z0-9]+)$/);
    return m ? m[1].trim() : '';
}

function normIsoDate(d) {
    const s = String(d || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return `${s.slice(6, 10)}-${s.slice(0, 2)}-${s.slice(3, 5)}`;
    return s;
}

async function enviarLeadsAGoogleSheets(webhookUrl, fechaStr, anioNum, mesNum) {
    if (!webhookUrl || !webhookUrl.startsWith('http')) {
        console.log('GSHEETS_WEBHOOK_URL no configurado; omitiendo envio a LEADS_DB.');
        return;
    }
    const cap = MESES_CARPETA_CAP[mesNum - 1];
    const low = MESES_CARPETA[mesNum - 1];
    const rutas = [
        path.join(String(anioNum), `data_${low}.json`),
        path.join(String(anioNum), `data_${cap}.json`),
        `data_${low}.json`
    ];
    const rutaJson = rutas.find(r => fs.existsSync(r));
    if (!rutaJson) {
        console.log(`No se encontro JSON del mes para ${fechaStr}; omitiendo envio a LEADS_DB.`);
        return;
    }

    const raw = JSON.parse(fs.readFileSync(rutaJson, 'utf8'));
    const registros = (raw.daily_records || []).filter(r => normIsoDate(r.date) === fechaStr);
    if (!registros.length) {
        console.log(`Sin daily_records para ${fechaStr} en ${rutaJson}.`);
        return;
    }

    const eventos = [];
    for (const r of registros) {
        const bd = Array.isArray(r.esp_ip_breakdown) ? r.esp_ip_breakdown : [];
        if (!bd.length) continue;

        const brandRevMap = {};
        for (const [bn, bv] of Object.entries(r.brands || {})) {
            brandRevMap[bn.trim().toLowerCase()] = {
                revenue: Number(bv?.revenue || 0),
                ftds: Number(bv?.users ?? bv?.ftds ?? bv?.players ?? 0)
            };
        }
        const brandBdFtds = {};
        for (const it of bd) {
            if (it.is_total || it.is_overall) continue;
            const bk = String(it.brand || '').trim().toLowerCase();
            if (bk && bk !== '-') brandBdFtds[bk] = (brandBdFtds[bk] || 0) + Number(it.ftds ?? it.users ?? 0);
        }

        for (const it of bd) {
            if (it.is_total || it.is_overall) continue;
            const leadId = extraerLeadIdDeCid(it.c_id);
            const brand = String(it.brand || '').trim();
            if (!leadId || !brand || brand === '-') continue;

            const sig = Number(it.signups || 0);
            const ftd = Number(it.ftds ?? it.users ?? 0);

            if (sig > 0) {
                eventos.push({ lead_id: leadId, tipo: 'REG', brand, amount: 0 });
            }
            if (ftd > 0) {
                let amount = Number(it.revenue ?? it.ftd_revenue ?? it.total_amount ?? it.amount ?? 0);
                if (amount <= 0) {
                    const brInfo = brandRevMap[brand.toLowerCase()];
                    const denom = (brInfo && brInfo.ftds > 0) ? brInfo.ftds : (brandBdFtds[brand.toLowerCase()] || 0);
                    if (brInfo && brInfo.revenue > 0 && denom > 0) {
                        amount = Number((brInfo.revenue * (ftd / denom)).toFixed(2));
                    }
                }
                eventos.push({ lead_id: leadId, tipo: 'PLAYER', brand, amount });
            }
        }
    }

    if (!eventos.length) {
        console.log(`Sin LEAD_IDs de REG/PLAYER con '_' para ${fechaStr}.`);
        return;
    }

    console.log(`Enviando ${eventos.length} eventos a LEADS_DB (ACTIVE)...`);
    const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'follow',
        body: JSON.stringify({ fecha: fechaStr, eventos }),
        signal: AbortSignal.timeout(45000)
    });
    const txt = await res.text();
    console.log(`Respuesta LEADS_DB HTTP ${res.status}: ${txt.slice(0, 500)}`);
}

async function main() {
    const { hoyCol, ayerCol } = obtenerAyerColombia();
    const fechaStr = (process.env.FECHA_MANUAL || '').trim() || ayerCol;
    console.log(`Hoy Colombia: ${hoyCol} | Extrayendo unicamente fecha: ${fechaStr}`);

    const [anioNum, mesNum, diaNum] = fechaStr.split('-').map(Number);
    const dia2 = String(diaNum).padStart(2, '0');
    const fechaCorta = `${MESES_CORTOS[mesNum - 1]}-${diaNum}`;
    const codeToBrand = cargarMapaCodigos(anioNum, mesNum);
    const allowedSegments = cargarSegmentsNames();

    const webhookUrl = process.env.CLOUDFLARE_WEBHOOK_URL || process.env.GODADDY_WEBHOOK_URL;
    const gd = await obtenerEstadosCloudflare(webhookUrl, fechaStr).catch(e => { console.error('Cloudflare D1:', e.message); return {}; });

    const mljDef = () => ({ porISP: nuevoMapaISPs(), porDominio: {}, porBrand: {}, porCampaign: {}, porCampaignDom: {}, porSource: {} });
    const mlj1Res = (process.env.MJ_KEY_1 && process.env.MJ_SECRET_1)
        ? await procesarMailjet('MLJ1', process.env.MJ_KEY_1, process.env.MJ_SECRET_1, fechaStr, codeToBrand, allowedSegments).catch(e => { console.error('MLJ1:', e.message); return mljDef(); }) : mljDef();
    const mlj2Res = (process.env.MJ_KEY_2 && process.env.MJ_SECRET_2)
        ? await procesarMailjet('MLJ2', process.env.MJ_KEY_2, process.env.MJ_SECRET_2, fechaStr, codeToBrand, allowedSegments).catch(e => { console.error('MLJ2:', e.message); return mljDef(); }) : mljDef();
    const mlj3Res = (process.env.MJ_KEY_3 && process.env.MJ_SECRET_3)
        ? await procesarMailjet('MLJ_SH', process.env.MJ_KEY_3, process.env.MJ_SECRET_3, fechaStr, codeToBrand, allowedSegments).catch(e => { console.error('MLJ_SH:', e.message); return mljDef(); }) : mljDef();

    const seg1 = process.env.SG_KEY_1 ? await procesarSendgrid(process.env.SG_KEY_1, fechaStr).catch(e => { console.error('SEG1:', e.message); return { porISP: nuevoMapaISPs(), estados: {} }; }) : { porISP: nuevoMapaISPs(), estados: {} };
    const seg2 = process.env.SG_KEY_2 ? await procesarSendgrid(process.env.SG_KEY_2, fechaStr).catch(e => { console.error('SEG2:', e.message); return { porISP: nuevoMapaISPs(), estados: {} }; }) : { porISP: nuevoMapaISPs(), estados: {} };

    const lineas = [',,,,,,,,,,,,,,,,', `,,,,,,,,,,,,,,,Date From:,${fechaCorta}`, `,,,,,,,,,,,,,,,Date To:,${fechaCorta}`, ',,,,,,,,,,,,,,,← Change dates to refresh the report,', 'ESP,Domain,Delivered,Soft Bounce,Hard Bounce,Open,Open Rate,Click,Click-to-open Rate,Click Rate,Complaint,Unsubscribe/Blocked,Registration,Players,Throttling (emails per domain per hour),US States,'];
    const grandTotal = { Delivered: 0, SoftBounce: 0, HardBounce: 0, Open: 0, Click: 0, Complaint: 0, UnsubBlocked: 0 }, grandStates = {};

    function agregarBloque(tituloESP, subBloques, ordenISPs) {
        lineas.push(`${tituloESP},,,,,,,,,,,,,,,,`);
        for (const b of subBloques) {
            lineas.push(`${b.label},,,,,,,,,,,,,,,,`);
            for (const isp of ordenISPs) lineas.push(filaCSV('', isp, b.porISP[isp]));
            const tot = sumarBloque(b.porISP);
            for (const k of Object.keys(grandTotal)) grandTotal[k] += tot[k];
            for (const [st, cnt] of Object.entries(b.estados || {})) grandStates[st] = (grandStates[st] || 0) + cnt;
            lineas.push(filaCSV('', 'TOTAL', tot, formatEstados(b.estados)));
        }
        lineas.push(',,,,,,,,,,,,,,,,');
    }

    agregarBloque('MLJ (Mailjet)', [
        { label: 'IP 1', porISP: mlj1Res.porISP, estados: gd.MLJ1 || {} },
        { label: 'IP 2', porISP: mlj2Res.porISP, estados: gd.MLJ2 || {} },
        { label: 'IP 3 / SH', porISP: mlj3Res.porISP, estados: gd.MLJ_SH || {} },
    ], ISPS_MLJ);
    agregarBloque('SEG (Sendgrid)', [
        { label: 'IP 1', porISP: seg1.porISP, estados: seg1.estados },
        { label: 'IP 2 / SH', porISP: seg2.porISP, estados: seg2.estados },
    ], ISPS_SEG);
    lineas.push(filaCSV('GRAND TOTAL', '', grandTotal, formatEstados(grandStates)));

    const carpetaDestino = path.join(String(anioNum), 'maildata', `maildata_${MESES_CARPETA[mesNum - 1]}`);
    fs.mkdirSync(carpetaDestino, { recursive: true });
    const rutaArchivo = path.join(carpetaDestino, `${diaNum}.csv`);
    fs.writeFileSync(rutaArchivo, '\uFEFF' + lineas.join('\r\n'), 'utf8');
    console.log(`CSV de AYER guardado en: ${rutaArchivo}`);

    const seg1Soft = sumarBloque(seg1.porISP).SoftBounce, seg2Soft = sumarBloque(seg2.porISP).SoftBounce;
    const sgDomDef = () => ({ porDominio: {}, porSource: {} }), sgBCDef = () => ({ porBrand: {}, porCampaign: {}, porCampaignDom: {} });

    const [segDom1, segDom2, segBC1, segBC2] = await Promise.all([
        process.env.SG_KEY_1 ? procesarSendgridDominios('SEG1', process.env.SG_KEY_1, fechaStr, allowedSegments).catch(e => { console.error('SEG1 Dominios:', e.message); return sgDomDef(); }) : Promise.resolve(sgDomDef()),
        process.env.SG_KEY_2 ? procesarSendgridDominios('SEG2', process.env.SG_KEY_2, fechaStr, allowedSegments).catch(e => { console.error('SEG2 Dominios:', e.message); return sgDomDef(); }) : Promise.resolve(sgDomDef()),
        process.env.SG_KEY_1 ? procesarSendgridBrandsYCampaigns('SEG1', process.env.SG_KEY_1, fechaStr, codeToBrand, seg1Soft).catch(e => { console.error('SEG1 Brands/Camps:', e.message); return sgBCDef(); }) : Promise.resolve(sgBCDef()),
        process.env.SG_KEY_2 ? procesarSendgridBrandsYCampaigns('SEG2', process.env.SG_KEY_2, fechaStr, codeToBrand, seg2Soft).catch(e => { console.error('SEG2 Brands/Camps:', e.message); return sgBCDef(); }) : Promise.resolve(sgBCDef())
    ]);

    const rutaBreakdownDom = path.join(String(anioNum), 'ESP - IP Breakdown', MESES_CARPETA_CAP[mesNum - 1], `${diaNum}.csv`);
    guardarBreakdownCSV(rutaBreakdownDom, 'ESP/Domain,VOLUME,Delivered,Soft Bounce,Hard Bounce,Opened,Clicks', [
        { nombre: 'MLJ (Mailjet) IP 1', mapa: mlj1Res.porDominio },
        { nombre: 'MLJ (Mailjet) IP 2', mapa: mlj2Res.porDominio },
        { nombre: 'MLJ (Mailjet) IP 3 / SH', mapa: mlj3Res.porDominio },
        { nombre: 'SEG (Sendgrid) IP 1', mapa: segDom1.porDominio },
        { nombre: 'SEG (Sendgrid) IP 2 / SH', mapa: segDom2.porDominio }
    ]);
    console.log(`CSV Breakdown por dominio guardado en: ${rutaBreakdownDom}`);

    const rutaBreakdownBrand = path.join(String(anioNum), 'ESP-Brand', MESES_CARPETA_CAP[mesNum - 1], `${dia2}.csv`);
    guardarBreakdownCSV(rutaBreakdownBrand, 'ESP/Brand,VOLUME,Delivered,Soft Bounce,Hard Bounce,Opened,Clicks', [
        { nombre: 'MLJ (Mailjet) IP 1', mapa: mlj1Res.porBrand },
        { nombre: 'MLJ (Mailjet) IP 2', mapa: mlj2Res.porBrand },
        { nombre: 'MLJ (Mailjet) IP 3 / SH', mapa: mlj3Res.porBrand },
        { nombre: 'SEG (Sendgrid) IP 1', mapa: segBC1.porBrand },
        { nombre: 'SEG (Sendgrid) IP 2 / SH', mapa: segBC2.porBrand }
    ]);
    console.log(`CSV Breakdown por Brand guardado en: ${rutaBreakdownBrand}`);

    const rutaBreakdownCampaign = path.join(String(anioNum), 'ESP - Campaign', MESES_CARPETA_CAP[mesNum - 1], `${dia2}.csv`);
    guardarBreakdownCSV(rutaBreakdownCampaign, 'ESP/Campaign,VOLUME,Delivered,Soft Bounce,Hard Bounce,Opened,Clicks,Domain', [
        { nombre: 'MLJ (Mailjet) IP 1', mapa: mlj1Res.porCampaign, doms: mlj1Res.porCampaignDom },
        { nombre: 'MLJ (Mailjet) IP 2', mapa: mlj2Res.porCampaign, doms: mlj2Res.porCampaignDom },
        { nombre: 'MLJ (Mailjet) IP 3 / SH', mapa: mlj3Res.porCampaign, doms: mlj3Res.porCampaignDom },
        { nombre: 'SEG (Sendgrid) IP 1', mapa: segBC1.porCampaign, doms: segBC1.porCampaignDom },
        { nombre: 'SEG (Sendgrid) IP 2 / SH', mapa: segBC2.porCampaign, doms: segBC2.porCampaignDom }
    ], true);
    console.log(`CSV Breakdown por Campaign C_ID + Domain guardado en: ${rutaBreakdownCampaign}`);

    const rutaSegment = path.join(String(anioNum), 'ESP - Segment', MESES_CARPETA_CAP[mesNum - 1], `${diaNum}.csv`);
    guardarSegmentCSV(rutaSegment, [
        { nombre: 'MLJ (Mailjet) IP 1', mapa: mlj1Res.porSource },
        { nombre: 'MLJ (Mailjet) IP 2', mapa: mlj2Res.porSource },
        { nombre: 'MLJ (Mailjet) IP 3 / SH', mapa: mlj3Res.porSource },
        { nombre: 'SEG (Sendgrid) IP 1', mapa: segDom1.porSource },
        { nombre: 'SEG (Sendgrid) IP 2 / SH', mapa: segDom2.porSource }
    ]);
    console.log(`CSV Segments (Source) guardado en: ${rutaSegment}`);

    await enviarLeadsAGoogleSheets(process.env.GSHEETS_WEBHOOK_URL, fechaStr, anioNum, mesNum)
        .catch(e => console.error('LEADS_DB Webhook:', e.message));
}

main();
