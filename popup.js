// Popup logic
const btn = document.getElementById('btnCapture');
const status = document.getElementById('status');

function showStatus(msg, type = '') {
    status.textContent = msg;
    status.className = 'status ' + type;
    status.style.display = 'block';
}

function hideStatus() {
    status.style.display = 'none';
}

btn.addEventListener('click', async () => {
    btn.disabled = true;
    showStatus('Capturando... esto puede tardar varios minutos.', 'loading');
    
    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        
        if (!tab || !tab.url.includes('web.whatsapp.com')) {
            showStatus('❌ Debes estar en WhatsApp Web para usar esta extensión.', 'error');
            btn.disabled = false;
            return;
        }
        
        // Inject JSZip first, then content script
        await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['jszip.min.js', 'content.js']
        });
        
        // Send message to start capture
        chrome.tabs.sendMessage(tab.id, { action: 'capture' }, (response) => {
            btn.disabled = false;
            
            if (chrome.runtime.lastError) {
                showStatus('❌ Error: ' + chrome.runtime.lastError.message, 'error');
                return;
            }
            
            if (response && response.success) {
                showStatus('✅ Listo: ' + response.count + ' imágenes en ' + response.zipFile, '');
                setTimeout(hideStatus, 8000);
            } else if (response && response.error) {
                showStatus('❌ Error: ' + response.error, 'error');
            }
        });
    } catch (err) {
        btn.disabled = false;
        showStatus('❌ Error: ' + err.message, 'error');
    }
});
