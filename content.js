// Content script - WhatsApp Web capture
//
// Recorre la conversación abierta en WhatsApp Web, toma capturas PNG del panel
// de mensajes y entrega un ZIP con las imágenes, el texto de los mensajes leído
// del DOM y un manifiesto de integridad con el SHA-256 de cada archivo.
//
// SEGURIDAD: este script nunca escribe en el cuadro de texto ni envía teclas,
// salvo Escape para cerrar un visor o menú que tape el chat. Solo hace clic en
// botones de descarga de imágenes, videos o audios y en "Leer más", siempre dentro
// de una burbuja de mensaje. Nunca toca controles cuyo nombre o ícono diga enviar,
// reenviar, responder, reaccionar, eliminar, editar, etc. (ver isSafeTarget).
(function () {
    'use strict';
    // Si la pestaña ya tiene esta misma versión cargada, no se duplica. Si tiene otra (la
    // extensión se actualizó sin recargar WhatsApp), la nueva toma el control.
    const LOADED_VERSION = (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '?';
    if (window.__whatsappCaptureLoaded === LOADED_VERSION) return;
    window.__whatsappCaptureLoaded = LOADED_VERSION;

    const TOOL = {
        nombre: 'WhatsApp Conversation Capture',
        version: (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '?'
    };

    const CFG = {
        topMarginPx: 48,        // el mensaje ancla queda a esta distancia del borde superior
        overlapMinPx: 120,      // solapamiento mínimo entre capturas consecutivas
        overlapFrac: 0.15,      // ...o este porcentaje del alto visible, lo que sea mayor
        minStepPx: 60,
        settleMs: 700,
        alignTries: 4,
        mediaTimeoutMs: 30000,
        mediaPollMs: 800,
        mediaReclickMs: 8000,
        mediaMaxClicks: 3,
        maxCaptures: 1000,
        bottomRechecks: 2,
        captureRetries: 6,
        pauseLimitMs: 5 * 60 * 1000,
        zipFolder: 'whatsapp_captures'
    };

    // WhatsApp Web (dic. 2026): cada mensaje es [role="row"] > div[data-testid="conv-msg-<ID>"][data-id="<ID>"];
    // versiones antiguas usaban data-id="true_<chat>_<ID>" / "false_…". Se aceptan ambas.
    const MSG_SEL = '[data-testid^="conv-msg-"], [role="row"] > [data-id], [data-id^="true_"], [data-id^="false_"]';
    const OUT_LABEL_RE = /^(t[uú]|you):?$/i;
    const TIME_RE = /(\d{1,2}):(\d{2})(?:\s*([ap])\.?\s*m\.?)?/i;
    const NUMERIC_DATE_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/;
    const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
    const TEXT_DATE_RE = /^(?:[a-záéíóúñ]+,?\s+)?(\d{1,2})\s+de\s+([a-záéíóúñ]+)(?:\s+de\s+(\d{4}))?$/i;
    const EN_TEXT_DATE_RE = /^(?:[a-z]+,\s+)?([a-z]+)\s+(\d{1,2}),\s*(\d{4})$/i;
    const SIZE_RE = /^\d+(?:[.,]\d+)?\s?(?:B|KB|kB|MB|GB)$/i;
    const READ_MORE_RE = /^(leer más|leer mas|read more)$/i;
    const VIEW_ONCE_RE = /visualizaci[oó]n [uú]nica|ver una vez|view once/i;
    const FORBIDDEN_RE = /\b(eliminar|borrar|vaciar|delete|enviar|send|reenviar|forward|responder|reply|reaccionar|reacci[oó]n|react|reaction|emoji|bloquear|block|denunciar|report|archivar|archive|editar|edit|cancelar|cancel|fijar|pin|destacar|star|copiar|copy|men[uú]|menu)\b/i;
    const OLDER_ON_PHONE_RE = /mensajes anteriores de tu tel[eé]fono|obtener mensajes anteriores|older messages from your phone/i;

    const WEEKDAYS = new Map([
        ['domingo', 0], ['lunes', 1], ['martes', 2], ['miércoles', 3], ['miercoles', 3],
        ['jueves', 4], ['viernes', 5], ['sábado', 6], ['sabado', 6],
        ['sunday', 0], ['monday', 1], ['tuesday', 2], ['wednesday', 3],
        ['thursday', 4], ['friday', 5], ['saturday', 6]
    ]);
    const MONTHS = new Map([
        ['enero', 1], ['febrero', 2], ['marzo', 3], ['abril', 4], ['mayo', 5], ['junio', 6],
        ['julio', 7], ['agosto', 8], ['septiembre', 9], ['setiembre', 9], ['octubre', 10],
        ['noviembre', 11], ['diciembre', 12],
        ['january', 1], ['february', 2], ['march', 3], ['april', 4], ['may', 5], ['june', 6],
        ['july', 7], ['august', 8], ['september', 9], ['october', 10], ['november', 11], ['december', 12]
    ]);

    let isCapturing = false;
    let cancelRequested = false;

    class CancelledError extends Error {}

    // ================================================================ utilidades
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const pad2 = n => String(n).padStart(2, '0');
    const pad3 = n => String(n).padStart(3, '0');

    function checkCancel() {
        if (cancelRequested) throw new CancelledError('Captura detenida por el usuario.');
    }

    function nextFrames(n = 2) {
        return new Promise(resolve => {
            let left = n;
            const fallback = setTimeout(resolve, 150 * n); // rAF no corre si la pestaña está oculta
            const tick = () => {
                if (--left <= 0) { clearTimeout(fallback); resolve(); } else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        });
    }

    function normLabel(s) {
        return (s || '').replace(/[‎‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();
    }

    function offsetLabel(d) {
        const off = -d.getTimezoneOffset();
        const a = Math.abs(off);
        return (off >= 0 ? '+' : '-') + pad2(Math.floor(a / 60)) + ':' + pad2(a % 60);
    }
    function fileStamp(d) {
        return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_` +
            `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
    }
    function isoLocal(d) {
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T` +
            `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${offsetLabel(d)}`;
    }
    function humanLocal(d) {
        return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ` +
            `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    }
    function timeZoneName() {
        try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
    }

    // ---- días calendario {y, m, d}
    function dayFromDate(dt) { return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() }; }
    function addDays(day, n) { return dayFromDate(new Date(day.y, day.m - 1, day.d + n, 12)); }
    function weekdayOf(day) { return new Date(day.y, day.m - 1, day.d, 12).getDay(); }
    function validDay(day) {
        if (!day || !(day.y > 1900) || day.m < 1 || day.m > 12 || day.d < 1 || day.d > 31) return null;
        const dt = new Date(day.y, day.m - 1, day.d, 12);
        return (dt.getMonth() === day.m - 1 && dt.getDate() === day.d) ? day : null;
    }
    const dmyStr = day => day ? `${pad2(day.d)}/${pad2(day.m)}/${day.y}` : null;
    const isoDay = day => day ? `${day.y}-${pad2(day.m)}-${pad2(day.d)}` : null;
    const fullYear = y => (y < 100 ? 2000 + y : y);

    function normTime(text) {
        const m = TIME_RE.exec(text || '');
        if (!m) return null;
        let h = +m[1];
        const ap = m[3] && m[3].toLowerCase();
        if (ap === 'p' && h < 12) h += 12;
        if (ap === 'a' && h === 12) h = 0;
        return pad2(h) + ':' + m[2];
    }

    // ================================================================ fechas
    function classifyDateLabel(raw) {
        const t = normLabel(raw).toLowerCase();
        if (!t || t.length > 40) return null;
        let m;
        if ((m = NUMERIC_DATE_RE.exec(t))) return { kind: 'numeric', a: +m[1], b: +m[2], y: fullYear(+m[3]) };
        if ((m = ISO_DATE_RE.exec(t))) return { kind: 'ymd', y: +m[1], m: +m[2], d: +m[3] };
        if (t === 'hoy' || t === 'today') return { kind: 'today' };
        if (t === 'ayer' || t === 'yesterday') return { kind: 'yesterday' };
        if (WEEKDAYS.has(t)) return { kind: 'weekday', wd: WEEKDAYS.get(t) };
        if ((m = TEXT_DATE_RE.exec(t)) && MONTHS.has(m[2])) {
            return { kind: 'text', d: +m[1], m: MONTHS.get(m[2]), y: m[3] ? +m[3] : null };
        }
        if ((m = EN_TEXT_DATE_RE.exec(t)) && MONTHS.has(m[1])) {
            return { kind: 'text', d: +m[2], m: MONTHS.get(m[1]), y: +m[3] };
        }
        return null;
    }

    function isRelativeLabel(label) {
        const c = classifyDateLabel(label);
        return !!c && (c.kind === 'today' || c.kind === 'yesterday' || c.kind === 'weekday' ||
            (c.kind === 'text' && !c.y));
    }

    function numericToDay(a, b, y, order) {
        return validDay(order === 'MDY' ? { y, m: a, d: b } : { y, m: b, d: a });
    }

    function resolveLabel(cls, today, order) {
        if (!cls) return null;
        switch (cls.kind) {
            case 'numeric': return numericToDay(cls.a, cls.b, cls.y, order);
            case 'ymd': return validDay({ y: cls.y, m: cls.m, d: cls.d });
            case 'today': return today;
            case 'yesterday': return addDays(today, -1);
            case 'weekday':
                // WhatsApp usa el nombre del día para la última semana (sin contar hoy ni ayer)
                for (let k = 2; k <= 7; k++) {
                    const c = addDays(today, -k);
                    if (weekdayOf(c) === cls.wd) return c;
                }
                return null;
            case 'text': {
                let y = cls.y;
                if (!y) {
                    y = today.y;
                    if (cls.m > today.m || (cls.m === today.m && cls.d > today.d)) y--;
                }
                return validDay({ y, m: cls.m, d: cls.d });
            }
        }
        return null;
    }

    // "[18:45, 24/7/2026] Ana Pérez: " -> { time, date: {kind, a, b, y}, author }
    function parsePrePlain(s) {
        const m = /^\s*\[([^\]]+)\]\s*([\s\S]*?)\s*:\s*$/.exec(s || '');
        if (!m) return null;
        let time = null, date = null;
        for (const part of m[1].split(',').map(x => x.trim())) {
            let dm;
            if ((dm = NUMERIC_DATE_RE.exec(part))) date = { kind: 'numeric', a: +dm[1], b: +dm[2], y: fullYear(+dm[3]) };
            else if ((dm = ISO_DATE_RE.exec(part))) date = { kind: 'ymd', y: +dm[1], m: +dm[2], d: +dm[3] };
            else if (TIME_RE.test(part)) time = normTime(part);
        }
        return { time, date, author: normLabel(m[2]) || null };
    }

    // ================================================================ DOM de WhatsApp
    function msgIdOf(el) {
        const id = el.getAttribute('data-id');
        if (id) return id;
        const t = el.getAttribute('data-testid') || '';
        return t.startsWith('conv-msg-') ? t.slice(9) : null;
    }

    // WhatsApp solo dibuja el contenido de los mensajes cercanos a la vista: el resto queda como
    // un bloque vacío con data-virtualized="true" (mismo alto, sin texto).
    function isVirtualized(msgEl) {
        return !!msgEl.querySelector('[data-virtualized="true"]');
    }

    // Íconos: antes <span data-icon="x">, ahora <svg><title>ic-x</title></svg>.
    function iconNames(el) {
        const out = [];
        el.querySelectorAll('[data-icon]').forEach(n => out.push(n.getAttribute('data-icon')));
        el.querySelectorAll('svg > title').forEach(n => out.push(n.textContent || ''));
        return out.join(' ').toLowerCase();
    }
    function hasIcon(el, re) { return re.test(iconNames(el)); }

    function isOutgoing(msgEl) {
        const id = msgEl.getAttribute('data-id') || '';
        if (id.startsWith('true_')) return true;
        if (id.startsWith('false_')) return false;
        if (msgEl.querySelector('.message-out')) return true;
        if (msgEl.querySelector('.message-in')) return false;
        for (const s of msgEl.querySelectorAll('span[aria-label]')) {
            const l = normLabel(s.getAttribute('aria-label'));
            if (!/:$/.test(l)) continue;
            if (s.closest('[data-testid="quoted-message"], .quoted-mention')) continue;
            return OUT_LABEL_RE.test(l);
        }
        const names = iconNames(msgEl);
        if (/tail-out|msg-dblcheck|msg-check|wds-ic-read|ic-done/.test(names)) return true;
        if (/tail-in/.test(names)) return false;
        // Último recurso: las burbujas propias van a la derecha.
        const b = msgEl.querySelector('[data-testid="msg-container"]') || msgEl;
        const list = msgEl.closest('[data-testid="conversation-panel-messages"]') || msgEl.parentElement;
        const br = b.getBoundingClientRect(), lr = list.getBoundingClientRect();
        return (br.left + br.right) / 2 > (lr.left + lr.right) / 2;
    }

    // Autor visible ("Ana Pérez:") en la etiqueta accesible de la burbuja.
    function labelAuthor(msgEl) {
        for (const s of msgEl.querySelectorAll('span[aria-label]')) {
            if (s.closest('[data-testid="quoted-message"], .quoted-mention')) continue;
            const l = normLabel(s.getAttribute('aria-label'));
            if (/:$/.test(l) && l.length < 80) return l.slice(0, -1).trim() || null;
        }
        return null;
    }

    function findChatArea() {
        const known = document.querySelector('#main [data-testid="conversation-panel-messages"]');
        if (known && known.scrollHeight > known.clientHeight + 50) return known;
        const scope = document.querySelector('#main') || document.body;
        let best = null;
        let bestArea = 0;
        for (const div of scope.querySelectorAll('div')) {
            const rect = div.getBoundingClientRect();
            if (rect.width < 300 || rect.height < 300) continue;
            if (scope === document.body && rect.x <= 200) continue;
            const oy = window.getComputedStyle(div).overflowY;
            if ((oy !== 'auto' && oy !== 'scroll') || div.scrollHeight <= div.clientHeight + 50) continue;
            const area = rect.width * rect.height;
            if (area > bestArea) { best = div; bestArea = area; }
        }
        return best;
    }

    function getPanel(container) {
        return container.closest('#main') ||
            (container.parentElement && container.parentElement.parentElement &&
                container.parentElement.parentElement.parentElement) || document.body;
    }

    function getChatInfo(container, panel) {
        let nombre = null;
        const NOT_NAME_RE = /^(informaci[oó]n (de contacto|del contacto|del grupo)|info\.? del grupo|contact info|group info|datos del contacto)$/i;
        const title = document.querySelector('#main [data-testid="conversation-info-header-chat-title"]') ||
            document.querySelector('#main [data-testid="conversation-info-header-chat-title-name"]');
        if (title) {
            const t = normLabel(title.getAttribute('title') || title.textContent);
            if (t && t.length < 120 && !NOT_NAME_RE.test(t)) nombre = t;
        }
        const header = nombre ? null : (document.querySelector('#main header') || panel.querySelector('header'));
        if (header) {
            const cands = header.querySelectorAll(
                '[data-testid="conversation-info-header-chat-title"], span[dir="auto"][title], span[dir="auto"], [title]');
            for (const c of cands) {
                const t = normLabel(c.getAttribute('title') || c.textContent);
                if (t && t.length < 120 && !NOT_NAME_RE.test(t) &&
                    !/^(en l[ií]nea|online|escribiendo|typing|grabando|recording|últ\.? vez|last seen|haz clic|click here|toca aqu[ií])/i.test(t)) {
                    nombre = t;
                    break;
                }
            }
        }
        let id = null;
        const first = container.querySelector(MSG_SEL);
        if (first && /^(true|false)_/.test(first.getAttribute('data-id') || '')) {
            const parts = first.getAttribute('data-id').split('_');
            if (parts.length >= 3) id = parts[1];
        }
        const telefono = id && /^\d{6,15}@c\.us$/.test(id) ? '+' + id.split('@')[0] : null;
        return { nombre, id, telefono, grupo: !!(id && id.endsWith('@g.us')) };
    }

    // Lista ordenada (orden del DOM = orden visual) de mensajes, separadores de fecha y otras filas.
    function collectItems(container) {
        const rows = Array.from(container.querySelectorAll('[role="row"]'))
            .filter(r => !(r.parentElement && r.parentElement.closest('[role="row"]')));
        const items = [];
        if (rows.length) {
            for (const row of rows) {
                const msgEl = row.querySelector(MSG_SEL);
                if (msgEl && msgIdOf(msgEl)) {
                    items.push({ type: 'msg', el: row, msgEl, id: msgIdOf(msgEl), virt: isVirtualized(msgEl) });
                    continue;
                }
                const text = normLabel(row.innerText || row.textContent);
                if (text.length <= 40 && classifyDateLabel(text)) items.push({ type: 'div', el: row, text });
                else items.push({ type: 'other', el: row, text: text.slice(0, 200) });
            }
        } else {
            // Respaldo si WhatsApp deja de usar role="row"
            for (const el of container.querySelectorAll(MSG_SEL)) {
                const parent = el.parentElement && el.parentElement.closest(MSG_SEL);
                if (parent && container.contains(parent)) continue;
                if (!msgIdOf(el)) continue;
                items.push({ type: 'msg', el, msgEl: el, id: msgIdOf(el), virt: isVirtualized(el) });
            }
        }
        // Separadores de fecha: en WhatsApp actual NO son filas role="row", sino divs sueltos de la lista.
        const tw = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = tw.nextNode())) {
            const t = normLabel(n.data);
            if (!t || t.length > 40 || !classifyDateLabel(t)) continue;
            let el = n.parentElement;
            if (!el || el.closest(MSG_SEL) || el.closest('[role="row"]')) continue;
            if (window.getComputedStyle(el).position === 'fixed') continue;
            while (el.parentElement && el.parentElement !== container &&
                normLabel(el.parentElement.textContent) === t) el = el.parentElement;
            if (!items.some(it => it.el === el)) items.push({ type: 'div', el, text: t });
        }
        items.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
        return items;
    }

    function rowFor(container, id) {
        const m = container.querySelector(`[data-id="${CSS.escape(id)}"], [data-testid="conv-msg-${CSS.escape(id)}"]`);
        return m ? (m.closest('[role="row"]') || m) : null;
    }

    function visibleBounds(container) {
        const cr = container.getBoundingClientRect();
        return { top: cr.top, bottom: cr.top + container.clientHeight, left: cr.left, right: cr.right };
    }

    function visibleSnapshot(container, items) {
        const vb = visibleBounds(container);
        const ids = [], full = [], dividers = [], virt = [];
        for (const it of items) {
            const r = it.el.getBoundingClientRect();
            if (r.height <= 0 || r.bottom <= vb.top + 1 || r.top >= vb.bottom - 1) continue;
            if (it.type === 'msg') {
                if (it.virt) { virt.push(it.id); continue; }
                ids.push(it.id);
                if (r.top >= vb.top - 1 && r.bottom <= vb.bottom + 1) full.push(it.id);
            } else if (it.type === 'div') {
                dividers.push(it.text);
            }
        }
        return { ids, full, dividers, virt };
    }

    async function waitRendered(container, timeoutMs = 4000) {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
            if (!visibleSnapshot(container, collectItems(container)).virt.length) return true;
            await sleep(150);
        }
        return false;
    }

    // Texto de un nodo incluyendo emojis (WhatsApp los dibuja como <img alt="😊">)
    function extractText(node) {
        let out = '';
        const walk = n => {
            if (n.nodeType === Node.TEXT_NODE) { out += n.data; return; }
            if (n.nodeType !== Node.ELEMENT_NODE) return;
            if (n.tagName === 'IMG') { out += n.getAttribute('alt') || ''; return; }
            if (n.tagName === 'BR') { out += '\n'; return; }
            for (const c of n.childNodes) walk(c);
        };
        walk(node);
        return out.replace(/[‎‏]/g, '');
    }

    function mediaKind(msgEl) {
        const text = normLabel(msgEl.innerText || '');
        const icons = iconNames(msgEl);
        if (/view-?once/.test(icons) || VIEW_ONCE_RE.test(text)) {
            return 'ver-una-vez';
        }
        if (/document|(^|\s)doc-|-doc\b/.test(icons) || msgEl.querySelector('[data-testid*="document" i]') ||
            /\b[A-Z0-9]{2,5}\s*[•·]\s*\d/.test(text)) {
            return 'documento';
        }
        if (/ptt|audio|keyboard-voice/.test(icons) || msgEl.querySelector('audio, [data-testid*="audio" i], [data-testid^="ptt"]')) return 'audio';
        if (/video/.test(icons) || msgEl.querySelector('video, [data-testid*="video" i]')) return 'video';
        return 'imagen';
    }

    function classifyMessage(msgEl, text, lines) {
        const has = sel => !!msgEl.querySelector(sel);
        const joined = lines.join(' ');
        const icons = iconNames(msgEl);
        if (/recalled/.test(icons) ||
            /eliminaste este mensaje|se elimin[oó] este mensaje|this message was deleted|you deleted this message/i.test(joined)) {
            return 'eliminado';
        }
        if (/^(llamada|videollamada|voice call|video call|missed voice call|missed video call)\b/i.test(lines[0] || '') ||
            has('[data-testid="call-log-system-message"], [data-testid*="call_" i]') || /phone-call|missed-call|video-call|(^|\s)call/.test(icons)) {
            return 'llamada';
        }
        const kind = mediaKind(msgEl);
        if (kind === 'ver-una-vez') return 'ver una vez';
        if (kind === 'documento') return 'documento';
        if (kind === 'audio') return 'audio';
        if (kind === 'video' && !text) return 'video';
        const bigImg = Array.from(msgEl.querySelectorAll('img')).some(img => {
            const r = img.getBoundingClientRect();
            return r.width >= 60 && r.height >= 60;
        });
        if (text) {
            if (msgEl.querySelector('a[href]')) return 'texto con enlace';
            return bigImg ? 'imagen con texto' : 'texto';
        }
        if (bigImg) return 'imagen o sticker';
        return 'otro';
    }

    // Línea que solo tiene hora, tamaño de archivo, "Editado" o símbolos (✓✓, ⬇).
    function isMetaLine(l) {
        const core = l.replace(/\d{1,2}:\d{2}(?:\s*[ap]\.?\s*m\.?)?/gi, '')
            .replace(/\b(editado|edited)\b/gi, '')
            .replace(/\d+(?:[.,]\d+)?\s?(?:B|KB|kB|MB|GB)\b/g, '')
            .replace(/[^\p{L}\p{N}]+/gu, '');
        return core === '';
    }

    function parseMessage(msgEl, chat) {
        const id = msgIdOf(msgEl);
        const saliente = isOutgoing(msgEl);
        const rec = {
            id, saliente, autor: null, hora: null, pre: null, tipo: 'otro', texto: '',
            respondeA: null, editado: false, reenviado: false, divider: null, capturas: []
        };
        const preEl = msgEl.querySelector('[data-pre-plain-text]');
        if (preEl) {
            const p = parsePrePlain(preEl.getAttribute('data-pre-plain-text'));
            if (p) { rec.autor = p.author; rec.hora = p.time; rec.pre = p.date; }
        }

        const quoteNew = msgEl.querySelector('[data-testid="quoted-message"]');
        const quoteEl = quoteNew || msgEl.querySelector('.quoted-mention');
        const quoteBox = quoteNew ? (quoteNew.closest('[role="button"]') || quoteNew) :
            (quoteEl ? (quoteEl.closest('[role="button"]') || quoteEl.parentElement) : null);
        if (quoteEl) rec.respondeA = normLabel(extractText(quoteEl)).slice(0, 300) || null;

        let spans = Array.from(msgEl.querySelectorAll('span.selectable-text, [data-testid="selectable-text"]'))
            .filter(s => !(quoteBox && quoteBox.contains(s)));
        spans = spans.filter(s => !spans.some(o => o !== s && o.contains(s)));
        let text = spans.map(s => extractText(s).trim()).filter(Boolean).join('\n');

        const lines = (msgEl.innerText || '').split('\n').map(l => normLabel(l)).filter(Boolean);
        if (!rec.hora) {
            // La hora es la última que aparece en la última línea que tenga una (línea de metadatos).
            for (let i = lines.length - 1; i >= 0 && !rec.hora; i--) {
                const all = lines[i].match(/\d{1,2}:\d{2}(?:\s*[ap]\.?\s*m\.?)?/gi);
                if (all) rec.hora = normTime(all[all.length - 1]);
            }
        }
        rec.editado = lines.slice(-3).some(l => /^(editado|edited)\b/i.test(l));
        rec.reenviado = lines.slice(0, 2).some(l => /^(reenviado|forwarded)/i.test(l));
        rec.tipo = classifyMessage(msgEl, text, lines);
        if (!text && rec.tipo !== 'texto') {
            const rest = lines.filter(l =>
                !isMetaLine(l) && !READ_MORE_RE.test(l) && !/^(reenviado|forwarded)/i.test(l) &&
                !(rec.respondeA && rec.respondeA.includes(l)));
            text = rest.join(' · ');
        }
        rec.texto = text;
        if (!rec.autor) {
            const la = labelAuthor(msgEl);
            if (la && !OUT_LABEL_RE.test(la)) rec.autor = la;
        }
        if (!rec.autor) rec.autor = saliente ? 'Tú' : (chat.grupo ? null : chat.nombre);
        return rec;
    }

    // ================================================================ clics seguros
    function isSafeTarget(target, container) {
        if (!target || !container.contains(target)) return false;
        if (!target.closest(MSG_SEL)) return false;
        if (target.isContentEditable || target.closest('[contenteditable="true"], footer, input, textarea')) return false;
        const nodes = [target, ...target.querySelectorAll('[aria-label], [title], [data-icon]')];
        for (const n of nodes) {
            const label = [n.getAttribute('aria-label'), n.getAttribute('title'), n.getAttribute('data-icon')]
                .filter(Boolean).join(' ').replace(/[-_]/g, ' ');
            if (FORBIDDEN_RE.test(label)) return false;
        }
        return true;
    }

    // Intentos impares: click(); pares: secuencia pointer/mouse sin "click" (nunca ambos a la vez,
    // para no disparar dos veces la misma acción).
    function safeClick(el, attempt) {
        if (attempt % 2 === 1) { el.click(); return; }
        const r = el.getBoundingClientRect();
        const opts = {
            bubbles: true, cancelable: true, composed: true, view: window,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0
        };
        el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mouseup', opts));
    }

    // ================================================================ medios
    function findPendingMedia(container, extendBelowPx) {
        const vb = visibleBounds(container);
        const limit = vb.bottom + extendBelowPx;
        const cands = new Map(); // elemento -> viaIcon
        container.querySelectorAll('[data-icon*="download" i]').forEach(el => cands.set(el, true));
        // WhatsApp actual: <div data-testid="media-state-download"><button>⬇ 65 kB</button></div>
        container.querySelectorAll('[data-testid^="media-state-download"] button, [data-testid^="media-state-download"] [role="button"]')
            .forEach(el => cands.set(el, true));
        container.querySelectorAll('svg > title').forEach(t => {
            if (/(^|-)download$/i.test(t.textContent || '')) {
                const b = t.closest('button, [role="button"]');
                if (b) cands.set(b, true);
            }
        });
        container.querySelectorAll('[aria-label]').forEach(el => {
            if (/^(descargar|download)\b/i.test(el.getAttribute('aria-label'))) cands.set(el, true);
        });
        container.querySelectorAll('button, [role="button"]').forEach(el => {
            const t = normLabel(el.textContent);
            if (t.length <= 12 && SIZE_RE.test(t) && !cands.has(el)) cands.set(el, false);
        });
        const found = new Map();
        for (const [c, viaIcon] of cands) {
            const msg = c.closest(MSG_SEL);
            if (!msg || !container.contains(msg)) continue;
            let target = c.closest('button, [role="button"]') || c;
            if (!msg.contains(target) || target === msg || target.contains(msg)) target = c;
            const r = target.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || r.bottom < vb.top || r.top > limit) continue;
            const kind = mediaKind(msg);
            if (kind === 'documento' || kind === 'ver-una-vez') continue;
            if (!isSafeTarget(target, container)) {
                if (target !== c && isSafeTarget(c, container)) target = c;
                else continue;
            }
            const id = msgIdOf(msg);
            const idx = Array.from(msg.querySelectorAll('[data-icon*="download" i], button, [role="button"]')).indexOf(c);
            const prev = found.get(target);
            found.set(target, {
                target, msgId: id, key: id + '#' + idx, kind,
                viaIcon: viaIcon || (prev && prev.viaIcon) || false,
                visible: r.top < vb.bottom
            });
        }
        return Array.from(found.values());
    }

    function countLoadingMedia(container, skipIds) {
        const vb = visibleBounds(container);
        const skip = el => { const m = el.closest(MSG_SEL); return !!(skipIds && m && skipIds.has(msgIdOf(m))); };
        let n = 0;
        const inView = el => {
            const r = el.getBoundingClientRect();
            return r.height > 0 && r.bottom > vb.top && r.top < vb.bottom;
        };
        for (const img of container.querySelectorAll(`${MSG_SEL.split(',').map(s => s.trim() + ' img').join(',')}`)) {
            if (img.getAttribute('src') && !img.complete && inView(img) && !skip(img)) n++;
        }
        for (const el of container.querySelectorAll('[role="progressbar"], [data-icon*="media-cancel" i], [data-icon*="spinner" i], [data-testid^="media-state-pending"]')) {
            const msg = el.closest(MSG_SEL);
            if (msg && inView(msg) && !skip(msg)) n++; // la burbuja, no el ícono: puede verse solo una parte de la foto
        }
        return n;
    }

    async function loadVisibleMedia(container, mediaClicks, stats) {
        // Medios que ya agotaron su espera en una pantalla anterior (p. ej. el teléfono no los entrega):
        // no se vuelve a esperar por ellos, pero siguen informándose como pendientes.
        const stuck = mediaClicks.stuck || (mediaClicks.stuck = new Set());
        const stuckVisible = () => {
            const ids = new Set(findPendingMedia(container, 0).filter(p => p.visible && stuck.has(p.msgId)).map(p => p.msgId));
            const vb = visibleBounds(container);
            for (const id of stuck) {
                const row = rowFor(container, id);
                if (!row) continue;
                const r = row.getBoundingClientRect();
                if (r.height > 0 && r.bottom > vb.top && r.top < vb.bottom &&
                    row.querySelector('[data-testid^="media-state-pending"], [data-testid^="media-state-download"], [role="progressbar"]')) ids.add(id);
            }
            return Array.from(ids);
        };
        const t0 = Date.now();
        let clickedNow = 0;
        while (Date.now() - t0 < CFG.mediaTimeoutMs) {
            checkCancel();
            const pending = findPendingMedia(container, container.clientHeight * 0.5).filter(p => !stuck.has(p.msgId));
            const loading = countLoadingMedia(container, stuck);
            if (!pending.some(p => p.visible) && loading === 0) {
                const ids = stuckVisible();
                return { pendientes: ids.length, ids, clickedNow };
            }
            for (const p of pending) {
                const prev = mediaClicks.get(p.key);
                if (prev) {
                    // Solo se reintenta si sigue el ícono de descarga (no el de "cancelar")
                    if (!p.viaIcon || prev.n >= CFG.mediaMaxClicks || Date.now() - prev.t < CFG.mediaReclickMs) continue;
                }
                const n = prev ? prev.n + 1 : 1;
                safeClick(p.target, n);
                mediaClicks.set(p.key, { t: Date.now(), n });
                stats.clicsDescarga++;
                clickedNow++;
            }
            await sleep(CFG.mediaPollMs);
        }
        const vb = visibleBounds(container);
        for (const p of findPendingMedia(container, 0)) if (p.visible) stuck.add(p.msgId);
        for (const el of container.querySelectorAll('[role="progressbar"], [data-icon*="media-cancel" i], [data-icon*="spinner" i], [data-testid^="media-state-pending"]')) {
            const m = el.closest(MSG_SEL);
            if (!m) continue;
            const r = m.getBoundingClientRect();
            if (r.height > 0 && r.bottom > vb.top && r.top < vb.bottom) stuck.add(msgIdOf(m));
        }
        const ids = stuckVisible();
        return { pendientes: ids.length, ids, clickedNow };
    }

    async function expandReadMore(container, stats) {
        const vb = visibleBounds(container);
        let n = 0;
        for (const el of container.querySelectorAll('.read-more-button, [role="button"], span, div')) {
            if (el.childElementCount > 1) continue;
            if (!READ_MORE_RE.test(normLabel(el.textContent))) continue;
            const r = el.getBoundingClientRect();
            if (r.height === 0 || r.bottom < vb.top || r.top > vb.bottom + container.clientHeight) continue;
            if (!isSafeTarget(el, container)) continue;
            el.click();
            n++;
        }
        if (n) { stats.clicsLeerMas += n; await sleep(400); }
        return n;
    }

    // ================================================================ encabezado de fecha flotante
    // WhatsApp muestra arriba una "píldora" con la fecha que se actualiza con retraso tras un
    // scroll programático. Se detecta porque no se mueve al desplazar la lista y se oculta solo
    // durante la captura (la fecha real queda en la banda superior y en el manifiesto).
    async function hideFloatingDate(container, panel) {
        const vb = visibleBounds(container);
        const cands = [];
        const tw = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = tw.nextNode())) {
            const t = normLabel(n.data);
            if (!t || t.length > 40 || !classifyDateLabel(t)) continue;
            let el = n.parentElement;
            if (!el || el.closest(MSG_SEL) || el.closest('header, footer')) continue;
            const r = el.getBoundingClientRect();
            if (r.height === 0 || r.width === 0 || r.top < vb.top - 6 || r.top > vb.top + 110) continue;
            if (r.width > (vb.right - vb.left) * 0.6) continue;
            cands.push({ el, top: r.top });
        }
        if (!cands.length) return [];

        // Fuera de la lista desplazable no hay separadores de la conversación: lo que esté ahí flota.
        let floating = cands.filter(c => !container.contains(c.el));
        const inside = cands.filter(c => container.contains(c.el));
        const st = container.scrollTop;
        const maxTop = container.scrollHeight - container.clientHeight;
        const d = !inside.length ? 0 : (st + 30 <= maxTop ? 30 : (st >= 30 ? -30 : 0));
        if (!inside.length) {
            // nada más que revisar
        } else if (d !== 0) {
            // Prueba de movimiento: lo que no se mueve al desplazar la lista está flotando.
            const ref = collectItems(container).find(it => {
                const r = it.el.getBoundingClientRect();
                return r.height > 0 && r.top >= vb.top && r.top < vb.bottom;
            });
            const refTop = ref ? ref.el.getBoundingClientRect().top : null;
            container.scrollTop = st + d;
            await nextFrames(2);
            floating = floating.concat(inside.filter(c =>
                c.el.isConnected && Math.abs(c.el.getBoundingClientRect().top - c.top) < 2));
            container.scrollTop = st;
            await nextFrames(2);
            if (ref && ref.el.isConnected) {
                const drift = ref.el.getBoundingClientRect().top - refTop;
                if (Math.abs(drift) > 1) { container.scrollTop += drift; await nextFrames(2); }
            }
        } else {
            // No se puede desplazar (chat corto): se usa el CSS.
            floating = floating.concat(inside.filter(c => {
                for (let a = c.el; a && a !== container; a = a.parentElement) {
                    const pos = getComputedStyle(a).position;
                    if (pos === 'sticky' || pos === 'fixed') return true;
                }
                return false;
            }));
        }
        const hidden = [];
        const width = vb.right - vb.left;
        for (const c of floating) {
            let h = c.el;
            while (h.parentElement && h.parentElement !== panel && !h.parentElement.contains(container)) {
                const pr = h.parentElement.getBoundingClientRect();
                if (pr.height > 90 || pr.width > width * 0.9) break;
                h = h.parentElement;
            }
            if (hidden.some(x => x.el === h)) continue;
            hidden.push({ el: h, prev: h.style.getPropertyValue('visibility'), prio: h.style.getPropertyPriority('visibility') });
            h.style.setProperty('visibility', 'hidden', 'important');
        }
        if (hidden.length) await nextFrames(2);
        return hidden;
    }

    function restoreHidden(hidden) {
        for (const h of hidden) {
            if (h.prev) h.el.style.setProperty('visibility', h.prev, h.prio);
            else h.el.style.removeProperty('visibility');
        }
    }

    // ================================================================ visor/menú que tape el chat
    function chatIsCovered(container, panel) {
        const vb = visibleBounds(container);
        for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.35], [0.7, 0.65]]) {
            const x = vb.left + (vb.right - vb.left) * fx;
            const y = vb.top + (vb.bottom - vb.top) * fy;
            const hit = document.elementFromPoint(x, y);
            if (!hit || hit.closest('#capture-progress')) continue;
            if (panel === document.body) continue;
            if (panel.contains(hit) || hit.contains(panel)) continue;
            return true;
        }
        return false;
    }

    async function ensureNotCovered(container, panel, stats) {
        for (let i = 0; i < 3 && chatIsCovered(container, panel); i++) {
            const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
            (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', ev));
            document.dispatchEvent(new KeyboardEvent('keydown', ev));
            stats.escapes++;
            await sleep(700);
        }
        if (chatIsCovered(container, panel)) {
            throw new Error('Algo tapa el chat (un visor de imagen, un menú o un diálogo). Ciérralo y vuelve a empezar.');
        }
    }

    // ================================================================ scroll con ancla
    function planNextScroll(container) {
        const vb = visibleBounds(container);
        const h = container.clientHeight;
        const overlap = Math.max(CFG.overlapMinPx, Math.round(h * CFG.overlapFrac));
        const lineY = vb.bottom - overlap;
        const targetTop = vb.top + CFG.topMarginPx;
        const maxStep = h - overlap;
        for (const it of collectItems(container)) {
            const r = it.el.getBoundingClientRect();
            if (r.height <= 0 || r.bottom <= lineY) continue;
            // Primer elemento que cruza (o está bajo) la línea de solapamiento: pasará a quedar arriba.
            const wanted = r.top - targetTop;
            if (wanted < CFG.minStepPx) break; // elemento más alto que la pantalla: paso fijo
            const delta = Math.min(wanted, maxStep);
            return {
                delta, kind: 'ancla', anchorEl: it.el, anchorId: it.type === 'msg' ? it.id : null,
                expectedOffset: r.top - delta - vb.top
            };
        }
        return { delta: maxStep, kind: 'paso fijo', anchorEl: null, anchorId: null, expectedOffset: null };
    }

    async function alignAnchor(container, plan) {
        if (!plan || plan.expectedOffset === null) return plan ? plan.kind : 'inicio';
        for (let i = 0; i < CFG.alignTries; i++) {
            let el = plan.anchorEl;
            if ((!el || !el.isConnected) && plan.anchorId) el = rowFor(container, plan.anchorId);
            if (!el || !el.isConnected) return 'ancla perdida';
            plan.anchorEl = el;
            const err = el.getBoundingClientRect().top - (visibleBounds(container).top + plan.expectedOffset);
            if (Math.abs(err) <= 3) return plan.kind;
            const maxTop = container.scrollHeight - container.clientHeight;
            if ((err > 0 && container.scrollTop >= maxTop - 1) || (err < 0 && container.scrollTop <= 0)) {
                return plan.kind + ' (borde)';
            }
            container.scrollTop = container.scrollTop + err;
            await sleep(400);
        }
        return plan.kind + ' (aprox.)';
    }

    // Garantía final: al menos un mensaje de la captura anterior debe seguir visible. Si WhatsApp
    // reemplazó la parte cargada (se perdió el ancla), se vuelve a buscar el último mensaje de la
    // captura anterior: si está en el DOM se lleva arriba; si no, se sube (o baja) hasta encontrarlo.
    async function ensureOverlap(container, prevIds, store) {
        if (!prevIds || !prevIds.length) return true;
        const prev = new Set(prevIds);
        const lastPrev = prevIds[prevIds.length - 1];
        const orderIdx = new Map(store.order.map((id, i) => [id, i]));
        const lastIdx = orderIdx.has(lastPrev) ? orderIdx.get(lastPrev) : Infinity;
        for (let i = 0; i < 60; i++) {
            checkCancel();
            const snap = visibleSnapshot(container, collectItems(container));
            if (snap.ids.some(id => prev.has(id))) return true;
            const el = rowFor(container, lastPrev);
            if (el) {
                const vb = visibleBounds(container);
                container.scrollTop += el.getBoundingClientRect().top - vb.top - CFG.topMarginPx;
            } else {
                // ¿Lo visible es posterior (o desconocido = posterior) a la captura anterior?
                const newer = !snap.ids.length || snap.ids.some(id => !orderIdx.has(id) || orderIdx.get(id) > lastIdx);
                const step = Math.round(container.clientHeight * (newer ? -0.6 : 0.3));
                if (newer && container.scrollTop <= 1) await sleep(1500); // esperar a que cargue arriba
                container.scrollTop = Math.max(0, container.scrollTop + step);
            }
            await sleep(CFG.settleMs);
        }
        return visibleSnapshot(container, collectItems(container)).ids.some(id => prev.has(id));
    }

    async function reachedBottom(container) {
        const at = () => container.scrollTop + container.clientHeight >= container.scrollHeight - 3;
        if (!at()) return false;
        for (let i = 0; i < CFG.bottomRechecks; i++) {
            await sleep(1200);
            if (!at()) return false;
        }
        return true;
    }

    // ================================================================ captura de pantalla
    function sendMessage(msg) {
        return new Promise(resolve => {
            try {
                chrome.runtime.sendMessage(msg, resp => {
                    if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
                    else resolve(resp || { error: 'sin respuesta' });
                });
            } catch (e) {
                resolve({ error: e.message });
            }
        });
    }

    async function waitUntilVisible() {
        const t0 = Date.now();
        while (document.visibilityState !== 'visible') {
            checkCancel();
            showProgress('En pausa: vuelve a la pestaña de WhatsApp para continuar.');
            if (Date.now() - t0 > CFG.pauseLimitMs) throw new Error('La pestaña de WhatsApp estuvo oculta demasiado tiempo.');
            await sleep(1000);
        }
    }

    async function captureTab() {
        const overlay = document.getElementById('capture-progress');
        let lastErr = '';
        const t0 = Date.now();
        for (let attempt = 0; attempt < CFG.captureRetries;) {
            checkCancel();
            await waitUntilVisible();
            if (overlay) overlay.style.visibility = 'hidden';
            await nextFrames(2);
            const resp = await sendMessage({ action: 'captureVisibleTab' });
            if (overlay) overlay.style.visibility = 'visible';
            if (resp && resp.dataUrl) return resp.dataUrl;
            lastErr = (resp && resp.error) || 'sin respuesta';
            console.warn('[Capture] captureVisibleTab falló:', lastErr);
            if (resp && resp.code === 'TAB_NOT_ACTIVE' && Date.now() - t0 < CFG.pauseLimitMs) {
                showProgress('En pausa: deja la pestaña de WhatsApp activa para continuar.');
                await sleep(1500);
                continue; // no cuenta como intento
            }
            attempt++;
            await sleep(700 * attempt);
        }
        throw new Error('No se pudo tomar la captura de pantalla (' + lastErr +
            '). Se detuvo para no dejar huecos en la secuencia.');
    }

    function dataURLtoBlob(dataUrl) {
        const [head, body] = dataUrl.split(',');
        const mime = (head.match(/:(.*?);/) || [, 'image/png'])[1];
        const bin = atob(body);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return new Blob([u8], { type: mime });
    }

    function canvasToBlob(canvas) {
        return new Promise((resolve, reject) =>
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('No se pudo codificar el PNG'))), 'image/png'));
    }

    // Recorta el viewport (escalado por devicePixelRatio) al rectángulo del panel de mensajes.
    async function cropCapture(dataUrl, cssRect) {
        const full = await createImageBitmap(dataURLtoBlob(dataUrl));
        const scaleX = full.width / window.innerWidth;
        const scaleY = full.height / window.innerHeight;
        const inset = 2;
        const sx = Math.max(0, Math.round((cssRect.left + inset) * scaleX));
        const sy = Math.max(0, Math.round((cssRect.top + inset) * scaleY));
        const sw = Math.min(full.width - sx, Math.round((cssRect.width - inset * 2) * scaleX));
        const sh = Math.min(full.height - sy, Math.round((cssRect.height - inset * 2) * scaleY));
        if (sw <= 0 || sh <= 0) { full.close(); throw new Error('El panel del chat quedó fuera de la ventana.'); }
        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        canvas.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
        full.close();
        return { blob: await canvasToBlob(canvas), width: sw, height: sh, scale: scaleX };
    }

    // ================================================================ banda con fechas
    function wrapText(ctx, text, maxW) {
        const words = text.split(' ');
        const out = [];
        let line = '';
        for (const w of words) {
            const tryLine = line ? line + ' ' + w : w;
            if (ctx.measureText(tryLine).width <= maxW || !line) line = tryLine;
            else { out.push(line); line = w; }
        }
        if (line) out.push(line);
        return out;
    }

    async function composeWithBand(rawBlob, lines, scale) {
        const bmp = await createImageBitmap(rawBlob);
        const s = Math.max(1, scale || 1);
        const fontPx = Math.round(12 * s);
        const lineH = Math.round(fontPx * 1.45);
        const padX = Math.round(10 * s);
        const padY = Math.round(6 * s);
        const font = `${fontPx}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
        const canvas = document.createElement('canvas');
        let ctx = canvas.getContext('2d');
        ctx.font = font;
        const wrapped = [];
        for (const l of lines) wrapped.push(...wrapText(ctx, l, bmp.width - padX * 2));
        const bandH = padY * 2 + wrapped.length * lineH;
        canvas.width = bmp.width;
        canvas.height = bmp.height + bandH;
        ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff8dc';
        ctx.fillRect(0, 0, canvas.width, bandH);
        ctx.fillStyle = '#8a6d00';
        ctx.fillRect(0, bandH - Math.max(1, Math.round(s)), canvas.width, Math.max(1, Math.round(s)));
        ctx.fillStyle = '#111';
        ctx.font = font;
        ctx.textBaseline = 'top';
        wrapped.forEach((l, i) => ctx.fillText(l, padX, padY + i * lineH));
        ctx.drawImage(bmp, 0, bandH);
        bmp.close();
        return { blob: await canvasToBlob(canvas), bandH, width: canvas.width, height: canvas.height };
    }

    // ================================================================ integridad
    async function sha256Hex(data) {
        const buf = data instanceof Blob ? await data.arrayBuffer() : data; // ArrayBuffer o Uint8Array
        const h = await crypto.subtle.digest('SHA-256', buf);
        return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    function decideDateOrder(store) {
        let dmy = 0, mdy = 0;
        const consider = (a, b) => { if (a > 12 && b <= 12) dmy++; else if (b > 12 && a <= 12) mdy++; };
        for (const rec of store.map.values()) if (rec.pre && rec.pre.kind === 'numeric') consider(rec.pre.a, rec.pre.b);
        for (const label of store.dividerLabels) {
            const c = classifyDateLabel(label);
            if (c && c.kind === 'numeric') consider(c.a, c.b);
        }
        if (dmy || mdy) {
            return {
                orden: dmy >= mdy ? 'DMY' : 'MDY',
                base: `fechas con día mayor que 12 (${dmy} como D/M, ${mdy} como M/D)`
            };
        }
        const us = /^en-US/i.test(navigator.language || '');
        return { orden: us ? 'MDY' : 'DMY', base: `idioma del navegador (${navigator.language})` };
    }

    function resolveDates(store, today, order, warnings) {
        let last = null;
        for (const id of store.order) {
            const rec = store.map.get(id);
            if (rec.divider) last = rec.divider; else rec.divider = last;
        }
        const dividerDays = new Map();
        const runs = [];
        let cur = null;
        for (const id of store.order) {
            const rec = store.map.get(id);
            if (!cur || cur.label !== rec.divider) { cur = { label: rec.divider, recs: [] }; runs.push(cur); }
            cur.recs.push(rec);
        }
        const preDay = p => (p.kind === 'ymd' ? validDay({ y: p.y, m: p.m, d: p.d }) : numericToDay(p.a, p.b, p.y, order));
        for (const run of runs) {
            const withPre = run.recs.find(r => r.pre);
            const fromPre = withPre ? preDay(withPre.pre) : null;
            const fromLabel = run.label ? resolveLabel(classifyDateLabel(run.label), today, order) : null;
            if (fromPre && fromLabel && isoDay(fromPre) !== isoDay(fromLabel)) {
                warnings.push(`El separador "${run.label}" se calculó como ${dmyStr(fromLabel)}, pero los ` +
                    `mensajes de ese tramo dicen ${dmyStr(fromPre)}; se usa ${dmyStr(fromPre)}.`);
            }
            const day = fromPre || fromLabel;
            if (run.label && !dividerDays.has(run.label)) {
                dividerDays.set(run.label, {
                    day, fuente: fromPre ? 'fecha de los mensajes (data-pre-plain-text)' : 'cálculo desde la fecha de captura'
                });
            }
            for (const r of run.recs) {
                const own = r.pre ? preDay(r.pre) : null;
                r.dia = own || day;
                r.fuenteFecha = own ? 'mensaje' : (day ? (fromPre ? 'mismo día' : 'separador') : 'desconocida');
            }
        }
        return dividerDays;
    }

    // Mensajes sin data-pre-plain-text (fotos, audios, llamadas): usar el mismo nombre que
    // WhatsApp pone en los mensajes de texto de esa misma persona.
    function normalizeAuthors(store, chat) {
        const most = recs => {
            const c = new Map();
            for (const r of recs) if (r.pre && r.autor) c.set(r.autor, (c.get(r.autor) || 0) + 1);
            return [...c.entries()].sort((a, b) => b[1] - a[1])[0];
        };
        const all = [...store.map.values()];
        const own = most(all.filter(r => r.saliente));
        const other = chat.grupo ? null : most(all.filter(r => !r.saliente));
        for (const r of all) {
            if (r.pre) continue;
            if (r.saliente && own) r.autor = own[0];
            else if (!r.saliente && other) r.autor = other[0];
        }
    }

    function stamp(rec) {
        return rec ? `${dmyStr(rec.dia) || '??/??/????'} ${rec.hora || '--:--'}` : null;
    }

    function csvCell(v) {
        const s = v === null || v === undefined ? '' : String(v);
        return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }

    // ================================================================ flujo principal
    async function captureConversation() {
        if (isCapturing) return { success: false, error: 'Ya hay una captura en curso.' };
        isCapturing = true;
        cancelRequested = false;

        const container = findChatArea();
        if (!container) {
            isCapturing = false;
            return { success: false, error: 'No se encontró el área del chat. Abre una conversación primero.' };
        }
        const panel = getPanel(container);
        const prevPointer = container.style.getPropertyValue('pointer-events');
        // Evita que el mouse (tooltips, menús al pasar) o la rueda del usuario alteren las capturas.
        container.style.setProperty('pointer-events', 'none');

        const startedAt = new Date();
        const today = dayFromDate(startedAt);
        const timestamp = fileStamp(startedAt);
        const warnings = [];
        const stats = { clicsDescarga: 0, clicsLeerMas: 0, escapes: 0 };
        const store = { map: new Map(), order: [], inOrder: new Set(), dividerLabels: new Set() };
        const shots = [];
        const mediaClicks = new Map();

        try {
            const chat = getChatInfo(container, panel);
            console.log('[Capture] Chat:', chat, 'scrollHeight:', container.scrollHeight);

            // ---------------- FASE 1: subir hasta que WhatsApp no cargue más mensajes antiguos
            showProgress('Cargando mensajes antiguos...');
            const upStep = Math.floor(container.clientHeight * 0.8);
            // Hubo carga si creció la lista o si apareció un mensaje más antiguo arriba
            // (WhatsApp puede quitar mensajes de abajo al cargar los de arriba).
            const firstMsgId = () => { const m = container.querySelector(MSG_SEL); return m ? msgIdOf(m) : null; };
            const loaded = (h, id) => container.scrollHeight > h || firstMsgId() !== id;
            // WhatsApp solo pide mensajes antiguos ante un evento de scroll real: estando ya en 0,
            // asignar 0 otra vez no genera evento. Se baja un poco y se vuelve a subir.
            const nudgeTop = async () => {
                container.scrollTop = Math.min(400, Math.max(0, container.scrollHeight - container.clientHeight));
                await sleep(250);
                container.scrollTop = 0;
            };
            // WhatsApp Web mantiene solo ~100 mensajes en la página y trae los anteriores con
            // demoras de varios segundos: se insiste varias veces arriba antes de darlo por terminado.
            let iterations = 0, strikes = 0;
            while (iterations < 1500 && strikes < 6) {
                checkCancel();
                iterations++;
                const before = container.scrollHeight;
                const beforeId = firstMsgId();
                if (container.scrollTop <= 1) {
                    showProgress(`Esperando mensajes antiguos... (${iterations})`);
                    await sleep(2500 + strikes * 1000);
                    if (loaded(before, beforeId)) { strikes = 0; continue; }
                    await nudgeTop();
                    try {
                        container.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true, cancelable: true }));
                    } catch (e) { /* ignorar */ }
                    await sleep(2500);
                    if (loaded(before, beforeId)) { strikes = 0; continue; }
                    strikes++;
                    continue;
                }
                container.scrollTop = Math.max(0, container.scrollTop - upStep);
                await sleep(900);
                if (loaded(before, beforeId)) strikes = 0;
            }
            const topItems = collectItems(container);
            const olderOnPhone = topItems.slice(0, 8).some(it => it.type === 'other' && OLDER_ON_PHONE_RE.test(it.text)) ||
                OLDER_ON_PHONE_RE.test((container.textContent || '').slice(0, 3000));
            if (olderOnPhone) {
                warnings.push('WhatsApp Web muestra "Haz clic aquí para obtener mensajes anteriores de tu teléfono": ' +
                    'hay mensajes más antiguos que no estaban en el navegador y no quedaron en esta captura.');
            }

            // ---------------- FASE 2: bajar capturando, con solapamiento verificado
            // Volver al inicio y esperar a que WhatsApp deje de cargar/intercambiar mensajes: debe
            // quedar en scrollTop 0 con el mismo primer mensaje en 3 comprobaciones seguidas.
            {
                let same = 0, lastId = null;
                const t0 = Date.now();
                while (same < 4 && Date.now() - t0 < 180000) {
                    checkCancel();
                    await nudgeTop();
                    await sleep(2000);
                    const id = firstMsgId();
                    if (container.scrollTop <= 1 && id === lastId) same++;
                    else same = 0;
                    lastId = id;
                }
                if (same < 4) warnings.push('WhatsApp siguió cargando mensajes antiguos al volver al inicio; ' +
                    'la primera imagen podría no ser el comienzo del historial disponible.');
            }
            let firstIdAtStart = firstMsgId();
            await sleep(CFG.settleMs);
            let plan = null;
            let alignKind = 'inicio';
            let prevIds = null;
            let stuck = 0;
            let reachedEnd = false;

            for (let index = 0; index < CFG.maxCaptures; index++) {
                checkCancel();
                showProgress(`Capturando imagen ${index + 1}... (${Math.min(99, Math.round(
                    container.scrollTop / Math.max(1, container.scrollHeight - container.clientHeight) * 100))}%)`);

                let media, overlapOk, hidden;
                for (let attempt = 0; ; attempt++) {
                    // 0. Esperar a que WhatsApp dibuje los mensajes en pantalla (data-virtualized="false")
                    await waitRendered(container);
                    // 1. Medios y "Leer más" de lo que está en pantalla
                    await expandReadMore(container, stats);
                    media = await loadVisibleMedia(container, mediaClicks, stats);
                    if (media.clickedNow && plan) alignKind = await alignAnchor(container, plan);

                    // 2. Continuidad con la captura anterior
                    overlapOk = await ensureOverlap(container, prevIds, store);

                    // 3. Nada debe tapar el chat
                    await ensureNotCovered(container, panel, stats);

                    // 4. Ocultar el encabezado flotante. Si en ese momento WhatsApp cambió lo que se ve
                    //    (cargó o quitó mensajes), se repite la preparación antes de capturar.
                    const viewBefore = visibleSnapshot(container, collectItems(container)).ids.join(',');
                    hidden = await hideFloatingDate(container, panel);
                    const stuck = mediaClicks.stuck || new Set();
                    const stable = visibleSnapshot(container, collectItems(container)).ids.join(',') === viewBefore &&
                        !findPendingMedia(container, 0).some(p => p.visible && !stuck.has(p.msgId)) &&
                        countLoadingMedia(container, stuck) === 0;
                    // La primera imagen debe empezar en el comienzo: si WhatsApp agregó mensajes arriba
                    // o movió la lista mientras se preparaba, se vuelve al inicio y se repite.
                    if (index === 0 && attempt < 6 && (container.scrollTop > 1 || firstMsgId() !== firstIdAtStart)) {
                        restoreHidden(hidden);
                        for (let k = 0; k < 4 && (container.scrollTop > 1 || firstMsgId() !== firstIdAtStart); k++) {
                            firstIdAtStart = firstMsgId();
                            await nudgeTop();
                            await sleep(2000);
                        }
                        firstIdAtStart = firstMsgId();
                        continue;
                    }
                    if (stable || attempt >= 2) break;
                    restoreHidden(hidden);
                }
                if (!overlapOk) {
                    warnings.push(`La imagen ${pad3(index)} no comparte mensajes con la anterior: revisar posible salto.`);
                }

                // 5. Leer el DOM y capturar
                let raw;
                let snap;
                try {
                    const items = collectItems(container);
                    snap = visibleSnapshot(container, items);
                    registerItems(items, store, chat, new Set(snap.ids));
                    const rect = container.getBoundingClientRect();
                    const dataUrl = await captureTab();
                    raw = await cropCapture(dataUrl, rect);
                } finally {
                    restoreHidden(hidden);
                }
                for (const id of snap.ids) { const r = store.map.get(id); if (r) r.capturas.push(index); }
                if (index === 0 && firstIdAtStart && !snap.ids.includes(firstIdAtStart)) {
                    warnings.push('La primera imagen no incluye el primer mensaje cargado: WhatsApp movió la lista al empezar. ' +
                        'Revisar "mensajes sin imagen" y repetir la captura si faltan.');
                }
                shots.push({
                    index, raw: raw.blob, scale: raw.scale, width: raw.width, height: raw.height,
                    ids: snap.ids, full: snap.full, dividers: snap.dividers,
                    mediaPending: media.pendientes, mediaPendingIds: media.ids,
                    floatingHidden: hidden.length, align: alignKind, overlapOk,
                    scrollTop: Math.round(container.scrollTop), scrollHeight: container.scrollHeight,
                    clientHeight: container.clientHeight
                });
                prevIds = snap.ids;

                // 6. ¿Fin de la conversación?
                if (await reachedBottom(container)) { reachedEnd = true; break; }

                // 7. Siguiente posición: relativa, anclada a un mensaje que ya se vio
                // (el avance se mide por contenido: scrollTop puede bajar si WhatsApp quita filas de arriba)
                const viewSig = () => {
                    const v = visibleSnapshot(container, collectItems(container)).ids;
                    return (v.length ? v[0] + '|' + v[v.length - 1] : '') + '@' + Math.round(container.scrollTop);
                };
                const before = viewSig();
                plan = planNextScroll(container);
                container.scrollTop = container.scrollTop + plan.delta;
                await sleep(CFG.settleMs);
                alignKind = await alignAnchor(container, plan);
                if (viewSig() === before) {
                    if (++stuck >= 3) {
                        warnings.push('El scroll dejó de avanzar antes del final de la conversación.');
                        break;
                    }
                } else {
                    stuck = 0;
                }
            }
            if (!reachedEnd && shots.length >= CFG.maxCaptures) {
                warnings.push(`Se alcanzó el máximo de ${CFG.maxCaptures} imágenes: la captura no llegó al final.`);
            }
            if (!shots.length) throw new Error('No se pudo capturar ninguna imagen.');

            // ---------------- FASE 3: fechas, manifiesto y ZIP
            const endedAt = new Date();
            return await buildZip({
                chat, startedAt, endedAt, today, timestamp, warnings, stats, store, shots, olderOnPhone,
                reachedEnd, container
            });
        } catch (e) {
            console.error('[Capture] Error:', e);
            showProgress(e instanceof CancelledError ? 'Captura detenida. No se descargó nada.' : 'Error: ' + e.message,
                { done: true });
            return { success: false, error: e.message, cancelado: e instanceof CancelledError };
        } finally {
            if (prevPointer) container.style.setProperty('pointer-events', prevPointer);
            else container.style.removeProperty('pointer-events');
            isCapturing = false;
        }
    }

    function registerItems(items, store, chat, refreshIds) {
        let lastDivider = null;
        const domIds = [];
        for (const it of items) {
            if (it.type === 'div') { lastDivider = it.text; store.dividerLabels.add(it.text); continue; }
            if (it.type !== 'msg') continue;
            if (it.virt && !store.map.has(it.id)) continue; // sin contenido todavía: se registra al dibujarse
            domIds.push(it.id);
            const rec = store.map.get(it.id);
            if (!rec) {
                const r = parseMessage(it.msgEl, chat);
                r.divider = lastDivider;
                store.map.set(it.id, r);
            } else {
                if (!rec.divider && lastDivider) rec.divider = lastDivider;
                if (!refreshIds.has(it.id) || it.virt) continue;
                const fresh = parseMessage(it.msgEl, chat);
                if (fresh.texto.length > rec.texto.length) rec.texto = fresh.texto; // p. ej. tras "Leer más"
                if (!rec.hora && fresh.hora) rec.hora = fresh.hora;
                if (!rec.pre && fresh.pre) { rec.pre = fresh.pre; rec.autor = fresh.autor; }
                if (rec.tipo === 'otro' && fresh.tipo !== 'otro') rec.tipo = fresh.tipo;
            }
        }
        // Inserta los nuevos respetando el orden del DOM respecto de los ya conocidos.
        for (let i = 0; i < domIds.length; i++) {
            const id = domIds[i];
            if (store.inOrder.has(id)) continue;
            let pos = -1;
            for (let j = i - 1; j >= 0 && pos < 0; j--) {
                if (store.inOrder.has(domIds[j])) pos = store.order.indexOf(domIds[j]) + 1;
            }
            if (pos < 0) {
                for (let j = i + 1; j < domIds.length && pos < 0; j++) {
                    if (store.inOrder.has(domIds[j])) pos = store.order.indexOf(domIds[j]);
                }
            }
            if (pos < 0) pos = store.order.length;
            store.order.splice(pos, 0, id);
            store.inOrder.add(id);
        }
    }

    async function buildZip(ctx) {
        const { chat, startedAt, endedAt, today, timestamp, warnings, stats, store, shots, olderOnPhone, reachedEnd } = ctx;
        showProgress('Calculando fechas...');
        const order = decideDateOrder(store);
        const dividerDays = resolveDates(store, today, order.orden, warnings);
        normalizeAuthors(store, chat);
        const tz = timeZoneName();
        const tzLabel = `${tz ? tz + ', ' : ''}UTC${offsetLabel(startedAt)}`;
        const chatLabel = (chat.nombre || 'chat sin nombre') + (chat.telefono ? ` (${chat.telefono})` : '');
        const total = shots.length;
        const prefix = `whatsapp_${timestamp}`;
        const zip = new JSZip();
        const folder = zip.folder(CFG.zipFolder);
        const fileOpts = { date: startedAt };
        const hashes = [];
        const imagenes = [];

        if (!store.order.length) {
            warnings.push('No se detectaron mensajes en el DOM (atributo data-id): WhatsApp pudo cambiar su ' +
                'estructura. Las imágenes son válidas, pero las fechas y mensajes.txt quedan vacíos.');
        }
        const noVisibles = store.order.filter(id => !store.map.get(id).capturas.length);
        if (noVisibles.length) {
            warnings.push(`${noVisibles.length} mensaje(s) leídos del DOM no aparecen completos en ninguna imagen ` +
                '(ver "capturas" vacío en mensajes.csv).');
        }
        const mediaPendingShots = shots.filter(s => s.mediaPending > 0);
        if (mediaPendingShots.length) {
            warnings.push('Quedaron medios sin cargar en las imágenes ' +
                mediaPendingShots.map(s => pad3(s.index)).join(', ') + '.');
        }

        for (const shot of shots) {
            checkCancel();
            showProgress(`Preparando imagen ${shot.index + 1} de ${total}...`);
            const recs = shot.ids.map(id => store.map.get(id)).filter(Boolean);
            const dated = recs.filter(r => r.dia);
            const first = dated[0] || null;
            const last = dated[dated.length - 1] || null;
            const prev = imagenes[imagenes.length - 1];
            const shared = prev ? shot.ids.filter(id => prev._ids.has(id)).length : null;
            const dividers = shot.dividers.map(t => {
                const dd = dividerDays.get(t);
                return { texto: t, fecha: dd && dd.day ? dmyStr(dd.day) : null, relativo: isRelativeLabel(t) };
            });

            const lines = [`Imagen ${pad3(shot.index)} (${shot.index + 1} de ${total}) · Chat: ${chatLabel}`];
            if (first && last) {
                lines.push(isoDay(first.dia) === isoDay(last.dia)
                    ? `Mensajes en pantalla: ${dmyStr(first.dia)}, de ${first.hora || '--:--'} a ${last.hora || '--:--'}`
                    : `Mensajes en pantalla: del ${stamp(first)} al ${stamp(last)}`);
            } else {
                lines.push('Mensajes en pantalla: sin mensajes con fecha legible');
            }
            const rel = dividers.filter(d => d.relativo && d.fecha);
            if (rel.length) lines.push('En pantalla: ' + rel.map(d => `"${d.texto}" = ${d.fecha}`).join(' · '));
            lines.push(`Capturada el ${humanLocal(startedAt)} (${tzLabel}) con ${TOOL.nombre} ${TOOL.version}. ` +
                'Banda agregada por la extensión; bajo ella, la pantalla sin cambios. Ver manifiesto.json.');

            const composed = await composeWithBand(shot.raw, lines, shot.scale);
            const buf = await composed.blob.arrayBuffer();
            const hash = await sha256Hex(buf);
            const name = `${prefix}_${pad3(shot.index)}.png`;
            folder.file(name, buf, fileOpts);
            hashes.push([hash, name]);
            shot.raw = null;

            const info = r => r ? {
                fecha: dmyStr(r.dia), fecha_iso: isoDay(r.dia), hora: r.hora, autor: r.autor,
                id_mensaje: r.id, extracto: (r.texto || '').slice(0, 80)
            } : null;
            imagenes.push({
                indice: shot.index,
                archivo: name,
                sha256: hash,
                ancho_px: composed.width,
                alto_px: composed.height,
                banda_superior_px: composed.bandH,
                texto_banda: lines,
                desde: info(first),
                hasta: info(last),
                mensajes_visibles: shot.ids.length,
                mensajes_completos: shot.full.length,
                mensajes_compartidos_con_imagen_anterior: shared,
                separadores_en_pantalla: dividers,
                medios_sin_cargar: shot.mediaPending,
                medios_sin_cargar_ids: shot.mediaPendingIds,
                encabezado_flotante_oculto: shot.floatingHidden > 0,
                alineacion: shot.align,
                continuidad_verificada: shot.overlapOk,
                posicion_scroll: { scrollTop: shot.scrollTop, scrollHeight: shot.scrollHeight, alto_visible: shot.clientHeight },
                _ids: new Set(shot.ids)
            });
        }
        imagenes.forEach(im => delete im._ids);

        // ---- mensajes.txt / mensajes.csv
        const allRecs = store.order.map(id => store.map.get(id));
        const dated = allRecs.filter(r => r.dia);
        const firstMsg = dated[0], lastMsg = dated[dated.length - 1];
        const relList = [...dividerDays.entries()].filter(([label]) => isRelativeLabel(label))
            .map(([label, v]) => ({ texto: label, fecha: v.day ? dmyStr(v.day) : null, fuente: v.fuente }));

        const txt = [];
        txt.push(`Conversación: ${chatLabel}`);
        if (chat.id) txt.push(`Identificador de WhatsApp: ${chat.id}`);
        txt.push(`Capturada: ${humanLocal(startedAt)} (${tzLabel})`);
        txt.push(`Herramienta: ${TOOL.nombre} ${TOOL.version}`);
        txt.push('Fuente: texto leído de WhatsApp Web durante la captura. Las imágenes PNG son el registro visual;');
        txt.push('este archivo sirve para buscar y citar. Los medios (fotos, audios, stickers) solo se describen.');
        txt.push(`Mensajes: ${allRecs.length}` + (firstMsg ? `, del ${stamp(firstMsg)} al ${stamp(lastMsg)}` : ''));
        if (relList.length) txt.push('Fechas relativas convertidas: ' + relList.map(r => `"${r.texto}" = ${r.fecha}`).join(', '));
        txt.push('');
        let curDay = null;
        for (const r of allRecs) {
            const dayKey = isoDay(r.dia) || '?';
            if (dayKey !== curDay) {
                curDay = dayKey;
                txt.push('', `──────── ${dmyStr(r.dia) || 'fecha desconocida'} ────────`);
            }
            const tipo = r.tipo === 'texto' || r.tipo === 'texto con enlace' ? '' : `<${r.tipo}> `;
            const flags = [r.reenviado ? 'reenviado' : '', r.editado ? 'editado' : ''].filter(Boolean);
            txt.push(`[${stamp(r)}] ${r.autor || (r.saliente ? 'Tú' : 'desconocido')}: ${tipo}${r.texto || ''}` +
                (flags.length ? ` (${flags.join(', ')})` : ''));
            if (r.respondeA) txt.push(`    ↪ en respuesta a: "${r.respondeA}"`);
            txt.push(`    imágenes: ${r.capturas.length ? r.capturas.map(pad3).join(', ') : 'NINGUNA'}`);
        }
        const txtStr = txt.join('\n') + '\n';

        const csv = [['orden', 'fecha', 'hora', 'autor', 'direccion', 'tipo', 'texto', 'responde_a', 'editado',
            'reenviado', 'fuente_fecha', 'imagenes', 'id_mensaje'].join(';')];
        allRecs.forEach((r, i) => {
            csv.push([i + 1, dmyStr(r.dia), r.hora, r.autor, r.saliente ? 'enviado' : 'recibido', r.tipo, r.texto,
                r.respondeA, r.editado ? 'sí' : '', r.reenviado ? 'sí' : '', r.fuenteFecha,
                r.capturas.map(pad3).join(' '), r.id].map(csvCell).join(';'));
        });
        const csvStr = '﻿' + csv.join('\r\n') + '\r\n';

        const enc = new TextEncoder();
        const extra = [];
        const addText = async (name, str, descripcion) => {
            const bytes = enc.encode(str);
            const hash = await sha256Hex(bytes);
            folder.file(name, bytes, fileOpts);
            hashes.push([hash, name]);
            extra.push({ archivo: name, sha256: hash, descripcion });
        };
        await addText('mensajes.txt', txtStr, 'Mensajes leídos del DOM, en orden, con fecha absoluta');
        await addText('mensajes.csv', csvStr, 'Lo mismo en CSV (separador ;, UTF-8 con BOM)');

        const breaks = imagenes.filter(im => im.continuidad_verificada === false).map(im => im.archivo);
        const manifest = {
            formato: 'manifiesto-captura-whatsapp/1',
            herramienta: TOOL,
            chat: { nombre: chat.nombre, id_whatsapp: chat.id, telefono: chat.telefono, grupo: chat.grupo },
            captura: {
                inicio: isoLocal(startedAt),
                fin: isoLocal(endedAt),
                inicio_utc: startedAt.toISOString(),
                fin_utc: endedAt.toISOString(),
                zona_horaria: tz,
                desfase_utc: offsetLabel(startedAt),
                url: location.origin + location.pathname,
                navegador: navigator.userAgent,
                idioma: navigator.language,
                ventana_css_px: { ancho: window.innerWidth, alto: window.innerHeight },
                escala_dispositivo: window.devicePixelRatio
            },
            fechas: {
                formato_whatsapp: order.orden === 'DMY' ? 'D/M/AAAA' : 'M/D/AAAA',
                determinado_por: order.base,
                fechas_relativas: relList,
                nota: 'Las etiquetas "Hoy", "Ayer" y nombres de días se convierten usando la fecha de ' +
                    'inicio de la captura y, cuando existe, la fecha que WhatsApp guarda en cada mensaje ' +
                    '(atributo data-pre-plain-text).'
            },
            historial: {
                aviso_mensajes_anteriores_en_telefono: olderOnPhone,
                llego_al_final: reachedEnd
            },
            resumen: {
                imagenes: imagenes.length,
                mensajes_leidos: allRecs.length,
                primer_mensaje: firstMsg ? stamp(firstMsg) : null,
                ultimo_mensaje: lastMsg ? stamp(lastMsg) : null,
                mensajes_sin_imagen: noVisibles.length,
                imagenes_sin_continuidad: breaks,
                imagenes_con_medios_sin_cargar: mediaPendingShots.map(s => `${prefix}_${pad3(s.index)}.png`)
            },
            metodo: [
                'Cada imagen es un recorte del panel de mensajes de la pestaña de WhatsApp Web, tomado con ' +
                'chrome.tabs.captureVisibleTab en el orden en que se lee la conversación (de arriba hacia abajo).',
                'Cada imagen comparte al menos un mensaje con la anterior: el desplazamiento se ancla a un mensaje ' +
                'que ya se vio y se verifica antes de capturar.',
                'Las primeras filas de cada PNG (banda_superior_px) son una banda agregada por la extensión con ' +
                'el número de imagen y las fechas absolutas; el resto es la pantalla sin modificar.',
                'Durante cada toma se oculta la píldora de fecha flotante de WhatsApp (si se detecta), porque se ' +
                'actualiza con retraso y puede mostrar una fecha que no corresponde. Los separadores de fecha ' +
                'de la conversación no se tocan.',
                'Antes de capturar, la extensión pulsa el botón de descarga de las imágenes, videos y audios ' +
                'visibles para que WhatsApp Web los muestre nítidos. Esa descarga queda en el navegador; no ' +
                'envía ni borra nada en WhatsApp.',
                'El SHA-256 de cada archivo permite comprobar que no se modificó después de la captura.'
            ],
            imagenes,
            archivos: extra,
            diagnostico: {
                filas_role_row: !!ctx.container.querySelector('[role="row"]'),
                mensajes_con_fecha_de_whatsapp: allRecs.filter(r => r.pre).length,
                clics_descarga: stats.clicsDescarga,
                clics_leer_mas: stats.clicsLeerMas,
                escapes: stats.escapes,
                imagenes_con_encabezado_oculto: shots.filter(s => s.floatingHidden).length
            },
            advertencias: warnings
        };
        const manifestBytes = enc.encode(JSON.stringify(manifest, null, 2) + '\n');
        const mHash = await sha256Hex(manifestBytes);
        folder.file('manifiesto.json', manifestBytes, fileOpts);
        hashes.push([mHash, 'manifiesto.json']);

        // manifiesto.txt: versión legible/imprimible
        const mt = [];
        mt.push('MANIFIESTO DE CAPTURA DE CONVERSACIÓN DE WHATSAPP WEB', '');
        mt.push(`Conversación: ${chatLabel}`);
        if (chat.id) mt.push(`Identificador de WhatsApp: ${chat.id}`);
        mt.push(`Inicio de la captura: ${humanLocal(startedAt)}   Fin: ${humanLocal(endedAt)}   (${tzLabel})`);
        mt.push(`Herramienta: ${TOOL.nombre} ${TOOL.version}, extensión de navegador`);
        mt.push(`Navegador: ${navigator.userAgent}`);
        mt.push(`Mensajes leídos: ${allRecs.length}` + (firstMsg ? `, del ${stamp(firstMsg)} al ${stamp(lastMsg)}` : ''));
        mt.push(`Formato de fecha de WhatsApp: ${manifest.fechas.formato_whatsapp} (según ${order.base})`);
        if (relList.length) mt.push('Fechas relativas: ' + relList.map(r => `"${r.texto}" = ${r.fecha}`).join(', '));
        mt.push('', 'IMÁGENES (orden de lectura, de arriba hacia abajo)', '');
        for (const im of imagenes) {
            const rango = im.desde ? `${im.desde.fecha} ${im.desde.hora || ''} → ${im.hasta.fecha} ${im.hasta.hora || ''}` : 'sin fecha';
            mt.push(`${pad3(im.indice)}  ${im.archivo}`);
            mt.push(`     ${rango}  ·  ${im.mensajes_visibles} mensajes  ·  comparte ${im.mensajes_compartidos_con_imagen_anterior ?? '-'} con la anterior`);
            mt.push(`     SHA-256 ${im.sha256}`);
        }
        mt.push('', 'OTROS ARCHIVOS', '');
        for (const f of extra) mt.push(`${f.archivo}  SHA-256 ${f.sha256}`);
        mt.push(`manifiesto.json  SHA-256 ${mHash}`);
        mt.push('', 'ADVERTENCIAS', '');
        mt.push(...(warnings.length ? warnings.map(w => '- ' + w) : ['- Ninguna.']));
        mt.push('', 'MÉTODO', '');
        mt.push(...manifest.metodo.map(m => '- ' + m));
        mt.push('', 'CÓMO VERIFICAR', '');
        mt.push('Linux/macOS, dentro de esta carpeta:  sha256sum -c SHA256SUMS.txt');
        mt.push('Windows (PowerShell):  Get-FileHash -Algorithm SHA256 <archivo>');
        mt.push('Cada valor debe coincidir con el indicado arriba y en SHA256SUMS.txt.');
        const mtBytes = enc.encode(mt.join('\n') + '\n');
        const mtHash = await sha256Hex(mtBytes);
        folder.file('manifiesto.txt', mtBytes, fileOpts);
        hashes.push([mtHash, 'manifiesto.txt']);

        folder.file('SHA256SUMS.txt', hashes.map(([h, n]) => `${h}  ${n}`).join('\n') + '\n', fileOpts);

        showProgress('Comprimiendo...');
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        const zipHash = await sha256Hex(zipBlob);
        const zipName = `${prefix}.zip`;
        const zipUrl = URL.createObjectURL(zipBlob);
        const sideUrl = URL.createObjectURL(new Blob([`${zipHash}  ${zipName}\n`], { type: 'text/plain' }));
        const r1 = await sendMessage({ action: 'download', url: zipUrl, filename: zipName });
        const r2 = await sendMessage({ action: 'download', url: sideUrl, filename: `${zipName}.sha256` });
        setTimeout(() => { URL.revokeObjectURL(zipUrl); URL.revokeObjectURL(sideUrl); }, 120000);
        if (!r1 || !r1.success) throw new Error('No se pudo descargar el ZIP: ' + ((r1 && r1.error) || 'error desconocido'));
        if (!r2 || !r2.success) warnings.push('No se pudo descargar el archivo .sha256 del ZIP.');

        const summary = `Listo: ${imagenes.length} imágenes, ${allRecs.length} mensajes. ` +
            `${zipName} · SHA-256 ${zipHash.slice(0, 16)}…` +
            (warnings.length ? ` · ${warnings.length} advertencia(s), ver manifiesto.txt` : '');
        showProgress(summary, { done: true });
        console.log('[Capture] Done.', summary);
        return {
            success: true, count: imagenes.length, mensajes: allRecs.length, timestamp, zipFile: zipName,
            zipSha256: zipHash, warnings
        };
    }

    // ================================================================ indicador en pantalla
    function showProgress(msg, opts = {}) {
        let el = document.getElementById('capture-progress');
        if (!el) {
            el = document.createElement('div');
            el.id = 'capture-progress';
            el.style.cssText = 'position:fixed;left:20px;bottom:20px;background:#128c7e;color:#fff;' +
                'padding:12px 16px;border-radius:8px;font:600 14px system-ui,sans-serif;z-index:2147483647;' +
                'box-shadow:0 4px 12px rgba(0,0,0,.25);max-width:380px;display:flex;gap:12px;align-items:center;';
            const txt = document.createElement('span');
            txt.className = 'capture-progress-text';
            txt.style.cssText = 'flex:1;word-break:break-word;';
            const btn = document.createElement('button');
            btn.className = 'capture-progress-btn';
            btn.style.cssText = 'border:0;border-radius:6px;padding:6px 10px;font:600 13px system-ui,sans-serif;' +
                'cursor:pointer;background:#fff;color:#128c7e;';
            btn.addEventListener('click', ev => {
                ev.stopPropagation();
                if (isCapturing) {
                    cancelRequested = true;
                    txt.textContent = 'Deteniendo...';
                } else {
                    hideProgress();
                }
            });
            el.append(txt, btn);
            document.body.appendChild(el);
        }
        el.querySelector('.capture-progress-text').textContent = msg;
        el.querySelector('.capture-progress-btn').textContent = opts.done ? 'Cerrar' : 'Detener';
        el.style.background = opts.done ? '#075e54' : '#128c7e';
    }

    function hideProgress() {
        const el = document.getElementById('capture-progress');
        if (el) el.remove();
    }

    chrome.runtime.onMessage.addListener((req, sender, resp) => {
        if (req.action === 'capture') {
            captureConversation()
                .then(r => resp(r))
                .catch(e => resp({ success: false, error: e.message }));
            return true;
        }
        if (req.action === 'cancel') {
            if (isCapturing) cancelRequested = true;
            resp({ ok: true, capturing: isCapturing });
            return false;
        }
        if (req.action === 'status') {
            resp({ capturing: isCapturing, version: LOADED_VERSION });
            return false;
        }
    });

    // Solo para pruebas automatizadas (página de prueba local); no se usa en WhatsApp.
    if (window.__whatsappCaptureTestHooks) {
        window.__whatsappCaptureTestHooks({ classifyDateLabel, resolveLabel, parsePrePlain, normTime, addDays });
    }
})();
