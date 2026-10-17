// Background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'captureVisibleTab') {
        chrome.tabs.captureVisibleTab(null, { format: 'png' }, (dataUrl) => {
            if (chrome.runtime.lastError) {
                sendResponse({ error: chrome.runtime.lastError.message });
                return;
            }
            
            sendResponse({ dataUrl: dataUrl });
        });
        return true; // Keep message channel open for async
    }
    
    if (request.action === 'downloadImage') {
        // Use chrome.downloads API - no confirmation dialog needed
        chrome.downloads.download({
            url: request.dataUrl,
            filename: request.filename,
            saveAs: false,
            conflictAction: 'uniquify'
        }, (downloadId) => {
            if (chrome.runtime.lastError) {
                console.error('[Background] Download error:', chrome.runtime.lastError);
                sendResponse({ success: false, error: chrome.runtime.lastError.message });
            } else {
                console.log('[Background] Download OK:', downloadId, request.filename);
                sendResponse({ success: true, downloadId: downloadId });
            }
        });
        return true;
    }
});
