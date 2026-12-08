// Background service worker
//
// captureVisibleTab: captura solo si la pestaña que lo pide es la pestaña activa de su
// ventana. Así una captura nunca puede salir de otra pestaña u otra ventana.
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'captureVisibleTab') {
        const tab = sender.tab;
        if (!tab) {
            sendResponse({ error: 'El pedido no viene de una pestaña.' });
            return false;
        }
        chrome.tabs.query({ active: true, windowId: tab.windowId }, (tabs) => {
            const active = tabs && tabs[0];
            if (chrome.runtime.lastError || !active || active.id !== tab.id) {
                sendResponse({
                    error: 'La pestaña de WhatsApp no es la pestaña activa de su ventana.',
                    code: 'TAB_NOT_ACTIVE'
                });
                return;
            }
            chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }, (dataUrl) => {
                if (chrome.runtime.lastError || !dataUrl) {
                    sendResponse({ error: chrome.runtime.lastError ? chrome.runtime.lastError.message : 'captura vacía' });
                    return;
                }
                sendResponse({ dataUrl });
            });
        });
        return true; // respuesta asíncrona
    }

    if (request.action === 'download' || request.action === 'downloadImage') {
        // chrome.downloads evita el diálogo de confirmación por archivo
        chrome.downloads.download({
            url: request.url || request.dataUrl,
            filename: request.filename,
            saveAs: false,
            conflictAction: 'uniquify'
        }, (downloadId) => {
            if (chrome.runtime.lastError) {
                console.error('[Background] Download error:', chrome.runtime.lastError);
                sendResponse({ success: false, error: chrome.runtime.lastError.message });
            } else {
                console.log('[Background] Download OK:', downloadId, request.filename);
                sendResponse({ success: true, downloadId });
            }
        });
        return true;
    }
    return false;
});
