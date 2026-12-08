#!/usr/bin/env node
// Prueba de punta a punta: carga la extensión en Brave sin ventana, abre una página
// que imita el DOM de WhatsApp Web (test/mock) servida como https://web.whatsapp.com:8443,
// ejecuta la captura y revisa el ZIP resultante.
//
// Uso:  node test/run-e2e.mjs            (versión actual de la carpeta)
//       node test/run-e2e.mjs --rev=HEAD (otra versión desde git, para comparar)
// Requiere: brave (o CHROME=<navegador>), openssl, unzip, sha256sum. Usa un perfil temporal: no toca
// tu perfil de Brave ni WhatsApp real.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import os from 'node:os';
import crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const revArg = process.argv.find(a => a.startsWith('--rev='));
const REV = revArg ? revArg.slice(6) : null;
const CHROME = process.env.CHROME || 'brave';
const work = fs.mkdtempSync(path.join(process.env.E2E_DIR || os.tmpdir(), 'wa-e2e-'));
const log = (...a) => console.log('[e2e]', ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- copia de prueba de la extensión
const ext = path.join(work, 'ext');
fs.mkdirSync(ext);
for (const f of ['manifest.json', 'background.js', 'content.js', 'popup.html', 'popup.js', 'jszip.min.js']) {
    const data = REV ? execFileSync('git', ['-C', ROOT, 'show', `${REV}:${f}`]) : fs.readFileSync(path.join(ROOT, f));
    fs.writeFileSync(path.join(ext, f), data);
}
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
delete manifest.icons;
if (manifest.action) delete manifest.action.default_icon;
// Solo en la prueba: permiso de host para leer el estado de la página en cada captura.
manifest.host_permissions = ['<all_urls>'];
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest, null, 2));
const hook = `
globalThis.__captureLog = [];
{
  const orig = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
  chrome.tabs.captureVisibleTab = (windowId, opts, cb) => {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }, async (tabs) => {
      let st = null;
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: tabs[0].id }, world: 'MAIN',
          func: () => window.__mockVisible && window.__mockVisible() });
        st = r.result;
      } catch (e) { st = { error: e.message }; }
      orig(windowId, opts, (dataUrl) => { globalThis.__captureLog.push(st); cb(dataUrl); });
    });
  };
}
`;
fs.writeFileSync(path.join(ext, 'background.js'), hook + fs.readFileSync(path.join(ext, 'background.js'), 'utf8'));

// ---------------------------------------------------------------- servidor https
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(work, 'key.pem'),
    '-out', path.join(work, 'cert.pem'), '-days', '2', '-subj', '/CN=web.whatsapp.com',
    '-addext', 'subjectAltName=DNS:web.whatsapp.com'], { stdio: 'ignore' });
const mockDir = path.join(ROOT, 'test', 'mock');
const server = https.createServer({
    key: fs.readFileSync(path.join(work, 'key.pem')), cert: fs.readFileSync(path.join(work, 'cert.pem'))
}, (req, res) => {
    const p = path.basename(req.url.split('?')[0]) || 'index.html';
    const f = path.join(mockDir, p);
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': p.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(f));
});
await new Promise(r => server.listen(8443, '127.0.0.1', r));

// ---------------------------------------------------------------- Chromium
const downloads = path.join(work, 'downloads');
const profile = path.join(work, 'profile');
fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
fs.mkdirSync(downloads);
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }));
const scale = process.env.SCALE || '1';
const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    '--enable-unsafe-extension-debugging',
    '--host-resolver-rules=MAP web.whatsapp.com 127.0.0.1', '--ignore-certificate-errors',
    '--window-size=1600,1000', `--force-device-scale-factor=${scale}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', 'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    chrome.stderr.on('data', d => {
        buf += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) resolve(m[1]);
    });
    chrome.on('exit', c => reject(new Error('Chromium terminó: ' + c + '\n' + buf)));
    setTimeout(() => reject(new Error('Chromium no respondió\n' + buf)), 20000);
});

class CDP {
    constructor(ws) {
        this.ws = ws; this.id = 0; this.pending = new Map();
        ws.addEventListener('message', ev => {
            const msg = JSON.parse(ev.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
            }
        });
    }
    send(method, params = {}, sessionId) {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params, sessionId }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }
    async eval(sessionId, expression) {
        const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
        return r.result.value;
    }
}
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener('open', r));
const cdp = new CDP(ws);

let result, report = {};
try {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    // Chromium reciente ignora --load-extension; se carga por CDP.
    const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: ext });
    log('Extensión cargada:', extId);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageT = targetInfos.find(t => t.type === 'page');
    const { sessionId: page } = await cdp.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true });
    await cdp.send('Page.enable', {}, page);
    await cdp.send('Page.navigate', { url: 'https://web.whatsapp.com:8443/' + (process.env.MOCK_QUERY || '') }, page);
    await sleep(3000);

    let sw;
    for (let i = 0; i < 20 && !sw; i++) {
        const { targetInfos: ts } = await cdp.send('Target.getTargets');
        sw = ts.find(t => t.type === 'service_worker' && t.url === `chrome-extension://${extId}/background.js`);
        if (!sw) await sleep(500);
    }
    if (!sw) throw new Error('No apareció el service worker de la extensión');
    const { sessionId: bg } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });

    log('Versión:', REV || 'carpeta actual', '· escala', scale, '· página', process.env.MOCK_QUERY || '(normal)', '· trabajo en', work);
    const t0 = Date.now();
    result = await cdp.eval(bg, `new Promise(res => chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }, async t => {
        await chrome.scripting.executeScript({ target: { tabId: t[0].id }, files: ['jszip.min.js', 'content.js'] });
        chrome.tabs.sendMessage(t[0].id, { action: 'capture' }, r => res(r || { error: chrome.runtime.lastError && chrome.runtime.lastError.message }));
    }))`);
    log('Captura terminó en', Math.round((Date.now() - t0) / 1000), 's:', JSON.stringify(result).slice(0, 400));

    const capLog = await cdp.eval(bg, 'globalThis.__captureLog');
    const truth = await cdp.eval(page, 'window.__truth');
    const violations = await cdp.eval(page, 'window.__violations');
    const viewerOpened = await cdp.eval(page, 'window.__viewerOpened || 0');

    // ---- análisis del estado de la página en cada captura
    const seen = new Set(), seenFull = new Set();
    let breaks = 0, pillShown = 0, pillWrong = 0, blurred = 0, viewer = 0;
    const blurIdx = [];
    capLog.forEach((c, i) => {
        c.visible.forEach(id => seen.add(id));
        c.full.forEach(id => seenFull.add(id));
        if (i > 0 && c.visible.length && capLog[i - 1].visible.length &&
            !c.visible.some(id => capLog[i - 1].visible.includes(id))) breaks++;
        if (c.pillVisible) { pillShown++; if (c.pillText !== c.topLabel) pillWrong++; }
        blurred += c.blurred;
        if (c.blurred) blurIdx.push(i);
        if (c.viewerOpen) viewer++;
    });
    const missing = truth.filter(m => !seen.has(m.id));
    const missingFull = truth.filter(m => !seenFull.has(m.id));
    const missingDays = [...new Set(missing.map(m => m.fecha))];
    report.pagina = {
        capturas: capLog.length, mensajes: truth.length,
        no_visibles_en_ninguna: missing.length, dias_afectados: missingDays.slice(0, 15),
        nunca_completos: missingFull.length,
        capturas_sin_solape_con_anterior: breaks,
        capturas_con_pildora_visible: pillShown, pildora_con_fecha_erronea: pillWrong,
        imagenes_difuminadas_en_capturas: blurred, capturas_con_difuminadas: blurIdx, capturas_con_visor_abierto: viewer,
        visor_abierto_veces: viewerOpened, violaciones: violations
    };

    // ---- análisis del ZIP
    // Chromium sin ventana guarda las descargas con nombres GUID: se reconocen por contenido.
    let zipFile, side = null;
    for (let i = 0; i < 40 && !(zipFile && side); i++) {
        await sleep(500);
        for (const f of fs.readdirSync(downloads).filter(f => !f.endsWith('.crdownload'))) {
            const buf = fs.readFileSync(path.join(downloads, f));
            if (buf.subarray(0, 2).toString() === 'PK') zipFile = f;
            else if (/^[0-9a-f]{64}  whatsapp_\d{8}_\d{6}\.zip\n$/.test(buf.toString())) side = buf.toString();
        }
    }
    if (zipFile) {
        const zipPath = path.join(downloads, zipFile);
        const zipHash = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
        const out = path.join(work, 'unzipped');
        execFileSync('unzip', ['-q', '-o', zipPath, '-d', out]);
        const folder = path.join(out, 'whatsapp_captures');
        const files = fs.readdirSync(folder);
        report.zip = {
            archivo: zipFile, archivos: files.length, sidecar: side && side.trim(),
            sidecar_ok: side ? side.startsWith(zipHash) && side.includes(result.zipFile) : false,
            sha256_igual_al_popup: zipHash === result.zipSha256
        };
        if (files.includes('SHA256SUMS.txt')) {
            try {
                execFileSync('sha256sum', ['-c', '--quiet', 'SHA256SUMS.txt'], { cwd: folder });
                report.zip.sha256sums_ok = true;
            } catch (e) { report.zip.sha256sums_ok = false; }
        }
        if (files.includes('manifiesto.json')) {
            const man = JSON.parse(fs.readFileSync(path.join(folder, 'manifiesto.json'), 'utf8'));
            const pngs = files.filter(f => f.endsWith('.png'));
            const hashOk = man.imagenes.every(im =>
                crypto.createHash('sha256').update(fs.readFileSync(path.join(folder, im.archivo))).digest('hex') === im.sha256);
            report.manifiesto = {
                chat: man.chat, imagenes: man.imagenes.length, pngs: pngs.length, hashes_ok: hashOk,
                resumen: man.resumen, fechas: man.fechas, historial: man.historial, diagnostico: man.diagnostico,
                advertencias: man.advertencias,
                ejemplo_imagen: (({ archivo, desde, hasta, texto_banda, separadores_en_pantalla, mensajes_compartidos_con_imagen_anterior }) =>
                    ({ archivo, desde, hasta, texto_banda, separadores_en_pantalla, mensajes_compartidos_con_imagen_anterior }))(
                    man.imagenes.find(im => im.separadores_en_pantalla.some(s => s.relativo)) || man.imagenes[1])
            };
            // mensajes.csv vs verdad
            const csv = fs.readFileSync(path.join(folder, 'mensajes.csv'), 'utf8').replace(/^﻿/, '');
            const rows = parseCsv(csv).slice(1);
            const byId = new Map(rows.map(r => [r[12], r]));
            const orderIds = rows.map(r => r[12]);
            const truthIds = truth.map(m => m.id);
            let wrongDate = 0, wrongTime = 0, wrongText = 0, wrongQuote = 0;
            const samples = [];
            for (const m of truth) {
                const r = byId.get(m.id);
                if (!r) continue;
                if (r[1] !== m.fecha) { wrongDate++; if (samples.length < 5) samples.push({ id: m.id, esperado: m.fecha, obtenido: r[1], kind: m.kind }); }
                if (r[2] !== m.hora) wrongTime++;
                if (m.text !== null && r[6].replace(/…$/, '') !== m.text && !(m.kind === 'long' && m.text.startsWith(r[6].replace(/…$/, '')))) {
                    wrongText++;
                    if (samples.length < 8) samples.push({ id: m.id, kind: m.kind, esperado: m.text.slice(0, 60), obtenido: r[6].slice(0, 60) });
                }
                if (m.quoted && r[7] !== m.quoted.trim()) wrongQuote++;
            }
            const longs = truth.filter(m => m.kind === 'long' && byId.has(m.id));
            const quoteSamples = truth.filter(m => m.quoted && byId.has(m.id) && byId.get(m.id)[7] !== m.quoted.trim())
                .slice(0, 3).map(m => ({ esperado: m.quoted, obtenido: byId.get(m.id)[7] }));
            report.mensajes_csv = {
                filas: rows.length, faltan: truthIds.filter(id => !byId.has(id)).length,
                mismo_orden: JSON.stringify(orderIds) === JSON.stringify(truthIds.filter(id => byId.has(id))),
                fecha_erronea: wrongDate, hora_erronea: wrongTime, texto_erroneo: wrongText, cita_erronea: wrongQuote,
                largos_completos: longs.filter(m => byId.get(m.id) && byId.get(m.id)[6] === m.text).length + '/' + longs.length,
                sin_imagen: rows.filter(r => !r[11]).length,
                tipos: rows.reduce((a, r) => { a[r[5]] = (a[r[5]] || 0) + 1; return a; }, {}),
                muestras: samples, muestras_citas: quoteSamples
            };
        }
    } else {
        report.zip = 'no se descargó ningún ZIP';
    }
} finally {
    console.log(JSON.stringify({ resultado: result, ...report }, null, 2));
    log('Archivos en', work);
    try { await cdp.send('Browser.close'); } catch (e) { /* */ }
    chrome.kill();
    server.close();
}

function parseCsv(s) {
    const rows = [];
    let row = [], cell = '', q = false;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (q) {
            if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
        } else if (ch === '"') q = true;
        else if (ch === ';') { row.push(cell); cell = ''; }
        else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
        else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
}
