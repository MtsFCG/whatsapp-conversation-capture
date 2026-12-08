// Popup logic
document.getElementById('version').textContent = 'versión ' + chrome.runtime.getManifest().version;
const btn = document.getElementById('btnCapture');
const btnStop = document.getElementById('btnStop');
const status = document.getElementById('status');

function showStatus(msg, type = '') {
    status.textContent = msg;
    status.className = 'status ' + type;
    status.style.display = 'block';
}

async function getWhatsAppTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !tab.url.startsWith('https://web.whatsapp.com/')) return null;
    return tab;
}

btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
        const tab = await getWhatsAppTab();
        if (!tab) {
            showStatus('❌ Debes estar en WhatsApp Web para usar esta extensión.', 'error');
            btn.disabled = false;
            return;
        }

        // Inyecta JSZip y el content script (no hace nada si ya estaban cargados)
        await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['jszip.min.js', 'content.js']
        });

        // Verificar que la pestaña ejecuta esta misma versión (y no una copia antigua)
        const VERSION = chrome.runtime.getManifest().version;
        const st = await new Promise(res => chrome.tabs.sendMessage(tab.id, { action: 'status' },
            r => { void chrome.runtime.lastError; res(r); }));
        if (!st || st.version !== VERSION) {
            showStatus(`❌ La pestaña de WhatsApp tiene una versión antigua de la extensión` +
                `${st && st.version ? ' (' + st.version + ')' : ''}. Recarga WhatsApp Web (F5), abre el chat ` +
                `y vuelve a apretar Capturar.`, 'error');
            btn.disabled = false;
            return;
        }

        showStatus('Capturando... puede tardar varios minutos. El avance se ve abajo a la izquierda ' +
            'en WhatsApp; puedes cerrar esta ventanita.', 'loading');
        btnStop.style.display = 'block';

        chrome.tabs.sendMessage(tab.id, { action: 'capture' }, (response) => {
            btn.disabled = false;
            btnStop.style.display = 'none';
            if (chrome.runtime.lastError) {
                showStatus('❌ Error: ' + chrome.runtime.lastError.message, 'error');
                return;
            }
            if (response && response.success) {
                let msg = `✅ Listo: ${response.count} imágenes y ${response.mensajes} mensajes en ` +
                    `${response.zipFile}\nSHA-256 del ZIP:\n${response.zipSha256}`;
                if (response.warnings && response.warnings.length) {
                    msg += `\n\n⚠️ ${response.warnings.length} advertencia(s):\n- ` + response.warnings.join('\n- ');
                }
                showStatus(msg, response.warnings && response.warnings.length ? 'warn' : '');
            } else if (response && response.error) {
                showStatus((response.cancelado ? '⏹ ' : '❌ Error: ') + response.error, 'error');
            }
        });
    } catch (err) {
        btn.disabled = false;
        showStatus('❌ Error: ' + err.message, 'error');
    }
});

btnStop.addEventListener('click', async () => {
    const tab = await getWhatsAppTab();
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { action: 'cancel' }, () => {
        void chrome.runtime.lastError;
        showStatus('Deteniendo...', 'loading');
    });
});

// Si se reabre el popup durante una captura, mostrar el botón Detener
(async () => {
    const tab = await getWhatsAppTab();
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { action: 'status' }, (resp) => {
        if (chrome.runtime.lastError || !resp) return;
        if (resp.capturing) {
            btn.disabled = true;
            btnStop.style.display = 'block';
            showStatus('Hay una captura en curso en esta pestaña.', 'loading');
        }
    });
})();
