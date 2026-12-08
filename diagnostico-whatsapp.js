// Diagnóstico de la estructura de WhatsApp Web (solo lectura).
// Se pega en la consola de WhatsApp Web con un chat abierto. No envía, no hace clic,
// no cambia nada. No copia el texto de los mensajes: solo etiquetas, atributos y largos.
// El resultado queda en el portapapeles para pegarlo en Claude.
(() => {
    const R = { version: 1 };
    const main = document.querySelector('#main');
    R.hay_main = !!main;
    const scope = main || document.body;

    // Cuenta cuántas veces aparece cada valor, para no mostrar valores únicos (posibles nombres).
    const freq = new Map();
    for (const el of scope.querySelectorAll('[aria-label],[title]')) {
        for (const v of [el.getAttribute('aria-label'), el.getAttribute('title')]) if (v) freq.set(v, (freq.get(v) || 0) + 1);
    }
    const safe = v => (v && !/\d/.test(v) && (freq.get(v) || 0) >= 3 ? v.slice(0, 50) : `<${(v || '').length}>`);
    const attrs = el => [...el.attributes].map(a => {
        const n = a.name, v = a.value;
        if (n === 'class') return `class(${el.classList.length})`;
        if (n === 'data-id') return `data-id=${v.replace(/\d/g, 'N').slice(0, 60)}`;
        if (n === 'data-pre-plain-text') return `data-pre-plain-text=${v.replace(/\]\s*.*$/, '] AUTOR: ')}`;
        if (n === 'aria-label' || n === 'title') return `${n}=${safe(v)}`;
        if (n === 'data-icon' || n === 'role' || n === 'dir' || n === 'tabindex' || n.startsWith('data-')) return `${n}=${v.slice(0, 40)}`;
        if (n === 'src') return `src=${v.slice(0, 5)}…`;
        return n;
    }).join(' ');
    const skel = (el, d = 0) => {
        if (d > 9) return '…';
        const txt = [...el.childNodes].filter(n => n.nodeType === 3 && n.data.trim()).map(n => n.data.trim().length);
        const kids = [...el.children].slice(0, 6).map(k => skel(k, d + 1));
        const o = { t: el.tagName.toLowerCase(), a: attrs(el) };
        if (txt.length) o.largo_texto = txt;
        if (el.children.length > 6) o.hijos_omitidos = el.children.length - 6;
        if (kids.length) o.c = kids;
        return o;
    };

    // Contenedor con scroll (misma regla que la extensión)
    let C = null, area = 0;
    for (const div of scope.querySelectorAll('div')) {
        const r = div.getBoundingClientRect();
        if (r.width < 300 || r.height < 300) continue;
        const oy = getComputedStyle(div).overflowY;
        if ((oy !== 'auto' && oy !== 'scroll') || div.scrollHeight <= div.clientHeight + 50) continue;
        if (r.width * r.height > area) { C = div; area = r.width * r.height; }
    }
    R.contenedor = C ? { attrs: attrs(C), scrollHeight: C.scrollHeight, clientHeight: C.clientHeight, hijos: C.children.length } : null;
    if (!C) { copy(JSON.stringify(R)); console.log('Sin contenedor. Resultado copiado.'); return; }
    const chain = el => {
        const out = [];
        for (let a = el; a && a !== C.parentElement; a = a.parentElement) {
            out.push(`${a.tagName.toLowerCase()} [${attrs(a)}] hijos=${a.children.length}`);
        }
        return out.reverse();
    };

    // Conteos
    const count = sel => C.querySelectorAll(sel).length;
    R.conteos = {
        'data-id': count('[data-id]'),
        'data-id true_/false_': count('[data-id^="true_"],[data-id^="false_"]'),
        'data-pre-plain-text': count('[data-pre-plain-text]'),
        'role=row': count('[role="row"]'),
        'role=application': count('[role="application"]'),
        'role=listitem': count('[role="listitem"]'),
        '.message-in': count('.message-in'), '.message-out': count('.message-out'),
        '.copyable-text': count('.copyable-text'), '.selectable-text': count('.selectable-text'),
        '.quoted-mention': count('.quoted-mention'), '.read-more-button': count('.read-more-button'),
        'img': count('img')
    };
    R.ejemplos_data_id = [...C.querySelectorAll('[data-id]')].slice(0, 6).map(e => e.getAttribute('data-id').replace(/\d/g, 'N').slice(0, 70));
    R.ejemplos_pre_plain = [...C.querySelectorAll('[data-pre-plain-text]')].slice(0, 4)
        .map(e => e.getAttribute('data-pre-plain-text').replace(/\]\s*.*$/, '] AUTOR: '));
    const roles = {}; C.querySelectorAll('[role]').forEach(e => { const r = e.getAttribute('role'); roles[r] = (roles[r] || 0) + 1; });
    R.roles = roles;
    const icons = {}; scope.querySelectorAll('[data-icon]').forEach(e => { const i = e.getAttribute('data-icon'); icons[i] = (icons[i] || 0) + 1; });
    R.data_icons = icons;
    const labels = {}; C.querySelectorAll('[aria-label]').forEach(e => { const l = safe(e.getAttribute('aria-label')); labels[l] = (labels[l] || 0) + 1; });
    R.aria_labels = labels;
    const dataAttrs = {}; C.querySelectorAll('*').forEach(e => { for (const a of e.attributes) if (a.name.startsWith('data-')) dataAttrs[a.name] = (dataAttrs[a.name] || 0) + 1; });
    R.atributos_data = dataAttrs;

    // Estructura de un mensaje con texto y de los hijos directos del contenedor
    const pre = C.querySelector('[data-pre-plain-text]') || C.querySelector('.copyable-text') || C.querySelector('.selectable-text');
    if (pre) {
        R.cadena_mensaje = chain(pre);
        let up = pre; for (let i = 0; i < 7 && up.parentElement && up.parentElement !== C; i++) up = up.parentElement;
        R.esqueleto_mensaje = skel(up);
    }
    R.esqueleto_contenedor = skel(C, 6);

    // Separadores de fecha y píldora flotante
    const DATE = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|hoy|ayer|today|yesterday|lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo)$/i;
    const dates = [];
    const tw = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = tw.nextNode()) && dates.length < 6) {
        const t = n.data.trim();
        if (!DATE.test(t)) continue;
        const el = n.parentElement;
        const r = el.getBoundingClientRect(), cr = C.getBoundingClientRect();
        dates.push({
            texto: t, dentro_del_contenedor: C.contains(el), top_relativo: Math.round(r.top - cr.top),
            position: getComputedStyle(el).position, cadena: C.contains(el) ? chain(el) : null
        });
    }
    R.fechas = dates;

    // Botón de descarga de una imagen difuminada (si hay alguna en pantalla)
    const dl = C.querySelector('[data-icon*="download" i]') ||
        [...C.querySelectorAll('[role="button"],button')].find(b => /^\d+([.,]\d+)?\s?(kB|KB|MB)$/.test(b.textContent.trim()));
    if (dl) {
        R.cadena_descarga = chain(dl);
        let up = dl; for (let i = 0; i < 6 && up.parentElement && up.parentElement !== C; i++) up = up.parentElement;
        R.esqueleto_descarga = skel(up);
    }

    const out = JSON.stringify(R);
    copy(out);
    console.log(`Listo: diagnóstico copiado al portapapeles (${out.length} caracteres). Pégalo en Claude.`);
})();
