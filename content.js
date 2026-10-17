// Content script - WhatsApp Web capture
(function() {
    if (window.__whatsappCaptureLoaded) return;
    window.__whatsappCaptureLoaded = true;

    console.log('[Capture] Script loaded');

    let allScreenshots = [];
    let isCapturing = false;

    function sleep(ms) {
        return new Promise(r => setTimeout(r, ms));
    }

    function getTimestamp() {
        const now = new Date();
        return now.getFullYear().toString() +
            String(now.getMonth() + 1).padStart(2, '0') +
            String(now.getDate()).padStart(2, '0') + '_' +
            String(now.getHours()).padStart(2, '0') +
            String(now.getMinutes()).padStart(2, '0') +
            String(now.getSeconds()).padStart(2, '0');
    }

    function findChatArea() {
        const allDivs = document.querySelectorAll('div');
        let best = null;

        for (const div of allDivs) {
            const rect = div.getBoundingClientRect();
            const style = window.getComputedStyle(div);

            if (rect.x > 200 && rect.width > 400 && rect.height > 400 &&
                (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
                div.scrollHeight > div.clientHeight + 100) {

                // Prefer the widest scrollable pane on the right (the message list)
                if (!best || rect.width > best.getBoundingClientRect().width) {
                    best = div;
                }
            }
        }
        return best;
    }

    function nudgeUp(el) {
        // Dispatch a real wheel event - WhatsApp Web listens for these to fetch older messages
        try {
            el.dispatchEvent(new WheelEvent('wheel', {
                deltaY: -600,
                deltaMode: 0,
                bubbles: true,
                cancelable: true
            }));
        } catch (e) { /* ignore */ }
    }

    async function captureConversation() {
        if (isCapturing) {
            return { success: false, error: 'Ya hay una captura en curso.' };
        }
        isCapturing = true;
        allScreenshots = [];

        try {
            const chatArea = findChatArea();

            if (!chatArea) {
                isCapturing = false;
                return { success: false, error: 'No se encontró el área del chat. Asegurate de tener una conversación abierta.' };
            }

            console.log('[Capture] Chat area found. scrollHeight:', chatArea.scrollHeight,
                        'clientHeight:', chatArea.clientHeight);

            const timestamp = getTimestamp();
            const rect = chatArea.getBoundingClientRect();

            // ============================================================
            // PHASE 1: Scroll UP until WhatsApp has no more older messages
            // Key: when scrollTop hits 0, WAIT for lazy loading. Only give up
            // after several waits with no growth in scrollHeight.
            // ============================================================
            showProgress('Cargando mensajes antiguos...');

            const scrollUpStep = Math.floor(rect.height * 0.8);
            let iterations = 0;
            let noLoadStrikes = 0;

            while (iterations < 800 && noLoadStrikes < 4) {
                iterations++;

                const heightBefore = chatArea.scrollHeight;

                if (chatArea.scrollTop <= 1) {
                    // We are at the very top -> this is where WhatsApp fetches older messages.
                    console.log('[Capture] At top (iter ' + iterations + '). Waiting for older messages... height=' + heightBefore);
                    showProgress('Esperando mensajes antiguos... (' + iterations + ')');

                    await sleep(2500);

                    if (chatArea.scrollHeight > heightBefore) {
                        console.log('[Capture] Older messages loaded! ' + heightBefore + ' -> ' + chatArea.scrollHeight);
                        noLoadStrikes = 0;
                        continue;
                    }

                    // Nothing loaded yet: nudge with a wheel event and wait again
                    nudgeUp(chatArea);
                    await sleep(2000);

                    if (chatArea.scrollHeight > heightBefore) {
                        console.log('[Capture] Older messages loaded after nudge! ' + heightBefore + ' -> ' + chatArea.scrollHeight);
                        noLoadStrikes = 0;
                        continue;
                    }

                    noLoadStrikes++;
                    console.log('[Capture] No new messages (' + noLoadStrikes + '/4)');
                    continue;
                }

                // Not at the top yet: keep scrolling up
                chatArea.scrollTop = Math.max(0, chatArea.scrollTop - scrollUpStep);
                await sleep(900);

                if (chatArea.scrollHeight > heightBefore) {
                    console.log('[Capture] Height grew while scrolling up: ' + heightBefore + ' -> ' + chatArea.scrollHeight);
                    noLoadStrikes = 0;
                }
            }

            console.log('[Capture] Phase 1 done. Iterations:', iterations,
                        'Final scrollHeight:', chatArea.scrollHeight);

            // ============================================================
            // PHASE 2: Scroll DOWN capturing the whole conversation
            // ============================================================
            showProgress('Capturando...');

            const step = Math.floor(rect.height * 0.8);
            let pos = 0;
            let totalCount = 0;
            const MAX_CAPTURES = 400;

            while (totalCount < MAX_CAPTURES) {
                const currentHeight = chatArea.scrollHeight;

                // Scroll to the target position
                chatArea.scrollTop = pos;
                await sleep(700);

                const actualTop = chatArea.scrollTop;
                const atBottom = actualTop + chatArea.clientHeight >= currentHeight - 4;

                console.log('[Capture] Capturing #' + totalCount + ' target=' + pos +
                            ' actual=' + actualTop + ' height=' + currentHeight);

                const rawDataUrl = await new Promise((resolve) => {
                    chrome.runtime.sendMessage({ action: 'captureVisibleTab' }, (resp) => {
                        if (resp && resp.dataUrl) resolve(resp.dataUrl);
                        else resolve(null);
                    });
                });

                if (rawDataUrl) {
                    // Crop the full-viewport screenshot down to just the chat panel
                    const cropped = await cropToRect(rawDataUrl, rect);
                    allScreenshots.push({ dataUrl: cropped, index: totalCount });
                }

                totalCount++;
                pos += step;

                const progress = Math.min(Math.round(actualTop / currentHeight * 100), 99);
                showProgress(`Capturando... ${progress}% (${totalCount} imágenes)`);

                if (atBottom) {
                    console.log('[Capture] Reached bottom at', actualTop, '/', currentHeight);
                    break;
                }
            }

            // ============================================================
            // PHASE 3: Build a single ZIP with every capture
            // ============================================================
            if (allScreenshots.length > 0) {
                showProgress(`Creando ZIP con ${allScreenshots.length} imágenes...`);

                const zip = new JSZip();
                const folder = zip.folder('whatsapp_captures');

                for (const shot of allScreenshots) {
                    const filename = `whatsapp_${timestamp}_${String(shot.index).padStart(3, '0')}.png`;
                    folder.file(filename, dataURLtoBlob(shot.dataUrl));
                }

                showProgress('Comprimiendo...');
                const zipBlob = await zip.generateAsync({ type: 'blob' });
                const zipUrl = URL.createObjectURL(zipBlob);

                await new Promise((resolve) => {
                    chrome.runtime.sendMessage({
                        action: 'downloadImage',
                        dataUrl: zipUrl,
                        filename: `whatsapp_${timestamp}.zip`
                    }, () => resolve());
                });

                hideProgress();
                isCapturing = false;

                console.log('[Capture] Done. ' + allScreenshots.length + ' images in ZIP');
                return {
                    success: true,
                    count: allScreenshots.length,
                    timestamp: timestamp,
                    zipFile: `whatsapp_${timestamp}.zip`
                };
            }

            hideProgress();
            isCapturing = false;
            return { success: false, error: 'No se pudieron capturar imágenes.' };

        } catch (e) {
            console.error('[Capture] Error:', e);
            hideProgress();
            isCapturing = false;
            return { success: false, error: e.message };
        }
    }

    // Crop a full-viewport screenshot to the given CSS-pixel rect of the chat panel.
    // captureVisibleTab returns an image scaled by devicePixelRatio, so we scale the
    // crop coordinates accordingly.
    function cropToRect(dataUrl, cssRect) {
        return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                try {
                    const scaleX = img.naturalWidth / window.innerWidth;
                    const scaleY = img.naturalHeight / window.innerHeight;

                    // Add a small safety inset so rounded borders/scrollbar aren't included
                    const inset = 2;
                    const sx = Math.max(0, Math.round((cssRect.left + inset) * scaleX));
                    const sy = Math.max(0, Math.round((cssRect.top + inset) * scaleY));
                    const sw = Math.min(img.naturalWidth - sx,
                                        Math.round((cssRect.width - inset * 2) * scaleX));
                    const sh = Math.min(img.naturalHeight - sy,
                                        Math.round((cssRect.height - inset * 2) * scaleY));

                    if (sw <= 0 || sh <= 0) {
                        resolve(dataUrl);
                        return;
                    }

                    const canvas = document.createElement('canvas');
                    canvas.width = sw;
                    canvas.height = sh;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

                    console.log('[Capture] Cropped ' + img.naturalWidth + 'x' + img.naturalHeight +
                                ' -> ' + sw + 'x' + sh + ' (scale ' + scaleX.toFixed(2) + ')');

                    resolve(canvas.toDataURL('image/png'));
                } catch (e) {
                    console.error('[Capture] Crop failed:', e);
                    resolve(dataUrl);
                }
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        });
    }

    function dataURLtoBlob(dataUrl) {
        const parts = dataUrl.split(',');
        const mime = parts[0].match(/:(.*?);/)[1];
        const bstr = atob(parts[1]);
        let n = bstr.length;
        const u8arr = new Uint8Array(n);
        while (n--) {
            u8arr[n] = bstr.charCodeAt(n);
        }
        return new Blob([u8arr], { type: mime });
    }

    function showProgress(msg) {
        const el = document.getElementById('capture-progress');
        if (el) el.remove();
        const div = document.createElement('div');
        div.id = 'capture-progress';
        div.style.cssText = 'position:fixed;top:20px;right:20px;background:#128c7e;color:#fff;padding:12px 20px;border-radius:8px;font-size:14px;font-weight:600;z-index:999999;box-shadow:0 4px 12px rgba(0,0,0,.15);max-width:320px;';
        div.textContent = msg;
        document.body.appendChild(div);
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
    });
})();
