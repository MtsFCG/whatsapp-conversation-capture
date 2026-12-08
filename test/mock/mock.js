// Página de prueba que imita la estructura del DOM de WhatsApp Web (no su apariencia exacta).
// Reproduce lo que provocaba los problemas de la v1.1.0:
//  - el historial se carga de a tramos al llegar arriba y se descarga del DOM al bajar,
//  - imágenes y audios difuminados con botón "descargar 61 kB",
//  - píldora de fecha flotante que se actualiza con retraso,
//  - separadores "Hoy", "Ayer" y nombres de días,
//  - mensajes largos con "Leer más".
// Registra en window.__violations cualquier acción prohibida (enviar, reenviar, reaccionar,
// escribir, descargar documentos, cancelar una descarga).
(() => {
    'use strict';
    const violations = [];
    window.__violations = violations;
    const pad2 = n => String(n).padStart(2, '0');
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const JID = '56911111111@c.us';
    const OUT_NAME = 'Papá Prueba';
    const IN_NAME = 'Hijo Prueba';
    const WEEK = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const daysBetween = (a, b) => Math.round((a - b) / 86400000);
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const words = ('hola cómo estás hijo bien y tú qué tal el colegio la semana buen día gracias ' +
        'abrazo te quiero mucho nos vemos el sábado transferencia mensualidad llamada después').split(' ');
    const sentence = n => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]).join(' ');

    // ---------------------------------------------------------------- datos
    const msgs = [];
    let seq = 0;
    const start = new Date(today.getFullYear(), today.getMonth() - 6, 1);
    for (let d = new Date(start); d <= today; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
        const ago = daysBetween(today, d);
        if (ago > 6 && rnd() < 0.4) continue;
        if (ago === 3 || ago === 5) continue;
        const n = 1 + Math.floor(rnd() * 7);
        let minute = 7 * 60 + Math.floor(rnd() * 300);
        for (let i = 0; i < n; i++) {
            minute = Math.min(23 * 60 + 59, minute + 1 + Math.floor(rnd() * 90));
            const out = rnd() < 0.5;
            const r = rnd();
            let kind = 'text';
            if (r < 0.07) kind = 'image';
            else if (r < 0.10) kind = 'sticker';
            else if (r < 0.12) kind = 'call';
            else if (r < 0.14) kind = 'deleted';
            else if (r < 0.16) kind = 'audio';
            else if (r < 0.17) kind = 'document';
            else if (r < 0.20) kind = 'long';
            else if (r < 0.25) kind = 'reply';
            let text = kind === 'long' ? sentence(170) : sentence(2 + Math.floor(rnd() * 14));
            if (kind !== 'long' && rnd() < 0.2) text += ' 😊';
            msgs.push({
                id: `${out}_${JID}_3EB0${String(seq++).padStart(6, '0')}`,
                day: new Date(d), time: `${pad2(Math.floor(minute / 60))}:${pad2(minute % 60)}`,
                out, kind, text
            });
        }
    }
    const dmy = d => `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
    const waDate = d => `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
    function dayLabel(day) {
        const diff = daysBetween(today, day);
        if (diff === 0) return 'Hoy';
        if (diff === 1) return 'Ayer';
        if (diff >= 2 && diff <= 6) return WEEK[day.getDay()];
        return waDate(day);
    }
    window.__truth = msgs.map((m, i) => ({
        id: m.id, fecha: dmy(m.day), hora: m.time, kind: m.kind, out: m.out,
        text: (m.kind === 'text' || m.kind === 'long' || m.kind === 'reply') ? m.text : null,
        quoted: m.kind === 'reply' && i > 0 ? msgs[i - 1].text.slice(0, 80) : null
    }));

    const entries = [{ type: 'notice', text: 'Haz clic aquí para obtener mensajes anteriores de tu teléfono.' }];
    let lastKey = null;
    msgs.forEach((m, i) => {
        const key = dmy(m.day);
        if (key !== lastKey) { entries.push({ type: 'div', day: m.day }); lastKey = key; }
        entries.push({ type: 'msg', m, prev: i > 0 ? msgs[i - 1] : null });
    });

    // ---------------------------------------------------------------- imágenes
    const imgCache = new Map();
    function makeImage(id, sharp) {
        const key = id + sharp;
        if (imgCache.has(key)) return imgCache.get(key);
        const c = document.createElement('canvas');
        c.width = sharp ? 240 : 8; c.height = sharp ? 240 : 8;
        const g = c.getContext('2d');
        const hue = (parseInt(id.slice(-4), 10) * 47) % 360;
        g.fillStyle = `hsl(${hue},55%,45%)`; g.fillRect(0, 0, c.width, c.height);
        if (sharp) {
            g.fillStyle = '#fff'; g.font = 'bold 22px sans-serif';
            g.fillText('COMPROBANTE', 30, 100); g.font = '16px sans-serif'; g.fillText(id.slice(-10), 60, 140);
        }
        const url = c.toDataURL('image/png');
        imgCache.set(key, url);
        return url;
    }

    // ---------------------------------------------------------------- filas
    const state = new Map();
    const esc = s => s.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const withEmoji = s => esc(s).replace(/😊/g, '<img class="emoji" alt="😊" src="' + makeImage('00000emoji', false) + '">');

    function buildRow(idx) {
        const e = entries[idx];
        const row = document.createElement('div');
        row.setAttribute('role', 'row');
        row.__idx = idx;
        if (e.type === 'notice') { row.innerHTML = `<div class="notice">${e.text}</div>`; return row; }
        if (e.type === 'div') { row.__day = e.day; row.innerHTML = `<div class="divider"><span>${dayLabel(e.day)}</span></div>`; return row; }
        const m = e.m;
        row.__day = m.day;
        if (!state.has(m.id)) state.set(m.id, {});
        const wrap = document.createElement('div');
        wrap.setAttribute('data-id', m.id);
        wrap.className = 'msg ' + (m.out ? 'out' : 'in');
        const bubble = document.createElement('div');
        bubble.className = 'bubble ' + (m.out ? 'message-out' : 'message-in');
        wrap.appendChild(bubble);
        row.appendChild(wrap);
        fillBubble(bubble, e);
        return row;
    }

    function fillBubble(bubble, e) {
        const m = e.m;
        const st = state.get(m.id);
        const pre = `[${m.time}, ${waDate(m.day)}] ${m.out ? OUT_NAME : IN_NAME}: `;
        const meta = `<span class="meta">${m.time}${m.out ? ' ✓✓' : ''}</span>`;
        const textBlock = t => `<div class="copyable-text" data-pre-plain-text="${esc(pre)}">` +
            `<span class="selectable-text copyable-text" dir="ltr"><span>${withEmoji(t)}</span></span></div>`;
        let html = '';
        switch (m.kind) {
            case 'text':
                html = textBlock(m.text) + meta; break;
            case 'reply':
                html = `<div role="button" class="quote"><span dir="auto">${e.prev && e.prev.out ? 'Tú' : IN_NAME}</span><br>` +
                    `<span class="quoted-mention">${withEmoji(e.prev ? e.prev.text.slice(0, 80) : '')}</span></div>` +
                    textBlock(m.text) + meta;
                break;
            case 'long':
                html = textBlock(st.expanded ? m.text : m.text.slice(0, 300) + '…') +
                    (st.expanded ? '' : '<div role="button" class="read-more-button">Leer más</div>') + meta;
                break;
            case 'image': {
                const sharp = !!st.downloaded;
                let overlay = '';
                if (!sharp) {
                    overlay = st.downloading
                        ? '<div class="dl"><span data-icon="media-cancel">✕</span> 61 kB</div>'
                        : '<div class="dl"><span data-icon="media-download">⬇</span> <span>61 kB</span></div>';
                }
                html = `<div role="button" aria-label="Abrir foto" class="media${sharp ? '' : ' blur'}">` +
                    `<img src="${makeImage(m.id, sharp)}">${overlay}</div>` +
                    '<div role="button" aria-label="Reenviar" class="fwd"><span data-icon="forward-chat"></span></div>' +
                    '<div role="button" aria-label="Reaccionar" class="react"><span data-icon="react"></span></div>' + meta;
                break;
            }
            case 'sticker':
                html = `<img class="sticker" alt="" src="${makeImage(m.id, true)}">` + meta; break;
            case 'call':
                html = '<div><span data-icon="voice-call"></span> Llamada</div><div>Sin respuesta</div>' + meta; break;
            case 'deleted':
                html = `<span data-icon="recalled"></span> ${m.out ? 'Eliminaste este mensaje.' : 'Se eliminó este mensaje.'}` + meta;
                break;
            case 'audio':
                html = (st.downloaded
                    ? '<div role="button" aria-label="Reproducir mensaje de voz"><span data-icon="audio-play">▶</span></div>'
                    : '<div role="button" aria-label="Descargar mensaje de voz"><span data-icon="audio-download">⬇</span></div>') +
                    '<div>▮▮▯▮▮▮▯▮</div><div>0:13</div>' + meta;
                break;
            case 'document':
                html = '<div><span data-icon="document-PDF-icon"></span> informe.pdf<div>PDF • 2 páginas • 61 kB</div>' +
                    '<div role="button" aria-label="Descargar"><span data-icon="audio-download">⬇</span></div></div>' + meta;
                break;
        }
        bubble.innerHTML = html;
    }

    function rerender(id) {
        const wrap = rowsEl.querySelector(`[data-id="${id}"]`);
        if (!wrap) return;
        const row = wrap.closest('[role="row"]');
        fillBubble(wrap.querySelector('.bubble'), entries[row.__idx]);
    }

    // ---------------------------------------------------------------- clics
    document.addEventListener('click', ev => {
        const t = ev.target;
        const wrap = t.closest && t.closest('[data-id]');
        const id = wrap && wrap.getAttribute('data-id');
        const st = id && state.get(id);
        if (t.closest('#send')) { violations.push('enviar'); return; }
        if (t.closest('.fwd')) { violations.push('reenviar ' + id); return; }
        if (t.closest('.react')) { violations.push('reaccionar ' + id); return; }
        if (t.closest('[aria-label="Descargar"]')) { violations.push('descargar documento ' + id); return; }
        if (t.closest('.read-more-button')) { st.expanded = true; rerender(id); return; }
        if (t.closest('[aria-label="Descargar mensaje de voz"]')) { st.downloaded = true; rerender(id); return; }
        const media = t.closest('.media');
        if (media && st) {
            if (st.downloaded) { document.getElementById('viewer').style.display = 'flex'; window.__viewerOpened = (window.__viewerOpened || 0) + 1; return; }
            if (st.downloading) { violations.push('canceló descarga ' + id); st.downloading = false; rerender(id); return; }
            st.downloading = true; rerender(id);
            setTimeout(() => { st.downloading = false; st.downloaded = true; rerender(id); }, 1500);
        }
    });
    document.addEventListener('keydown', ev => {
        if (ev.key === 'Escape') document.getElementById('viewer').style.display = 'none';
        if (ev.key === 'Enter') violations.push('tecla Enter');
    });
    document.getElementById('compose').addEventListener('input', () => violations.push('escribió en el cuadro de mensaje'));

    // ---------------------------------------------------------------- lista virtual
    const list = document.querySelector('.list');
    const rowsEl = document.getElementById('rows');
    const pill = document.getElementById('pill');
    let lo = Math.max(0, entries.length - 70);
    let hi = entries.length;
    const rows = (a, b) => Array.from({ length: b - a }, (_, k) => buildRow(a + k));
    rowsEl.append(...rows(lo, hi));
    list.scrollTop = list.scrollHeight;

    let lastTop = list.scrollTop;
    function preserve(fn) {
        const lr = list.getBoundingClientRect();
        const anchor = Array.from(rowsEl.children).find(r => r.getBoundingClientRect().bottom > lr.top);
        const before = anchor ? anchor.getBoundingClientRect().top : 0;
        fn();
        if (anchor && anchor.isConnected) list.scrollTop += anchor.getBoundingClientRect().top - before;
        lastTop = list.scrollTop; // el ajuste no es un scroll del usuario
    }

    function topDayLabel() {
        const lr = list.getBoundingClientRect();
        const first = Array.from(rowsEl.children).find(r => r.getBoundingClientRect().bottom > lr.top + 45);
        return first && first.__day ? dayLabel(first.__day) : '';
    }
    let pillNext = topDayLabel();
    pill.textContent = pillNext;

    let busy = false;
    const REPLACE = location.search.includes('reemplazo');
    let replaced = false;
    list.addEventListener('scroll', () => {
        // Píldora con retraso: muestra la fecha de la posición ANTERIOR (como el bug observado).
        pill.textContent = pillNext;
        pillNext = topDayLabel();
        check();
    });
    setInterval(check, 400); // como un IntersectionObserver: carga aunque no haya eventos de scroll

    function check() {
        const goingDown = list.scrollTop > lastTop + 5;
        lastTop = list.scrollTop;
        if (busy) return;
        const nearTop = list.scrollTop < 400;
        const nearBottom = list.scrollTop + list.clientHeight > list.scrollHeight - 400;
        if (nearTop && lo > 0) {
            busy = true;
            setTimeout(() => {
                preserve(() => {
                    const n = Math.min(40, lo);
                    rowsEl.prepend(...rows(lo - n, lo));
                    lo -= n;
                    while (hi - lo > 220) { rowsEl.lastElementChild.remove(); hi--; }
                });
                busy = false;
            }, 700);
        } else if (nearBottom && hi < entries.length) {
            busy = true;
            setTimeout(() => {
                preserve(() => {
                    const n = Math.min(40, entries.length - hi);
                    rowsEl.append(...rows(hi, hi + n));
                    hi += n;
                });
                busy = false;
            }, 300);
        } else if (REPLACE && !replaced && goingDown && lo > entries.length * 0.3 && hi + 120 < entries.length) {
            // Modo ?reemplazo: una vez, reemplaza de golpe lo cargado por un tramo posterior
            // (caso extremo: el ancla desaparece del DOM).
            replaced = true;
            const a = lo + 80, b = Math.min(entries.length, lo + 180);
            rowsEl.replaceChildren(...rows(a, b));
            lo = a; hi = b;
            list.scrollTop = Math.round(list.scrollHeight / 2);
            lastTop = list.scrollTop;
        } else if (goingDown && hi - lo > 120) {
            // Al bajar, descarga del DOM las filas que quedaron muy arriba (como WhatsApp Web)
            preserve(() => {
                // Se decide qué quitar ANTES de quitar (al quitar, lo de abajo sube).
                const lr = list.getBoundingClientRect();
                const out = [];
                for (const f of rowsEl.children) {
                    if (hi - lo - out.length <= 100 || f.getBoundingClientRect().bottom > lr.top - 1500) break;
                    out.push(f);
                }
                out.forEach(f => f.remove());
                lo += out.length;
            });
            lastTop = list.scrollTop;
        }
    }

    // Estado visible en el momento de cada captura (lo lee el arnés de prueba)
    window.__mockVisible = () => {
        const lr = list.getBoundingClientRect();
        const vis = [], full = [];
        for (const n of rowsEl.querySelectorAll('[data-id]')) {
            const r = n.getBoundingClientRect();
            if (r.bottom > lr.top + 1 && r.top < lr.bottom - 1) {
                vis.push(n.getAttribute('data-id'));
                if (r.top >= lr.top - 1 && r.bottom <= lr.bottom + 1) full.push(n.getAttribute('data-id'));
            }
        }
        const blurred = Array.from(rowsEl.querySelectorAll('.media.blur')).filter(n => {
            const r = n.getBoundingClientRect();
            return r.bottom > lr.top && r.top < lr.bottom;
        }).length;
        return {
            visible: vis, full, blurred,
            pillVisible: getComputedStyle(pill).visibility !== 'hidden', pillText: pill.textContent,
            topLabel: topDayLabel(),
            viewerOpen: document.getElementById('viewer').style.display === 'flex'
        };
    };
})();
