# WhatsApp Conversation Capture

Extensión de navegador (Manifest V3) que captura una conversación completa de
WhatsApp Web como una serie de imágenes PNG recortadas al panel de chat, y las
entrega comprimidas en un único archivo ZIP.

Sirve para archivar conversaciones largas como evidencia o respaldo, sin tener
que tomar capturas a mano ni desplazarse manualmente por meses de historial.

## Qué hace

- Hace scroll automático hacia arriba hasta que WhatsApp Web termina de cargar
  el historial antiguo (con esperas y reintentos, porque el scroll es
  virtualizado y los mensajes se cargan por demanda).
- Recorre la conversación hacia abajo tomando capturas.
- Recorta cada captura al rectángulo exacto del panel de chat: **la lista de
  conversaciones de la izquierda queda fuera**.
- Empaqueta todas las imágenes en un solo `.zip` con nombres ordenados y con
  marca de tiempo.

## Instalación (modo desarrollador)

1. Descargá o cloná este repositorio.
2. Abrí `chrome://extensions` (en Brave: `brave://extensions`).
3. Activá **Modo de desarrollador** (arriba a la derecha).
4. Clic en **Cargar descomprimida** y elegí la carpeta del repositorio.

## Uso

1. Abrí <https://web.whatsapp.com> y seleccioná la conversación que querés
   capturar.
2. Clic en el ícono de la extensión → **Capturar conversación completa**.
3. No toques la pestaña mientras trabaja: el proceso hace scroll solo y puede
   tardar varios minutos en conversaciones largas.
4. Al terminar se descarga un archivo `whatsapp_AAAAMMDD_HHMMSS.zip` en tu
   carpeta de descargas.

Dentro del ZIP las imágenes se llaman
`whatsapp_AAAAMMDD_HHMMSS_000.png`, `_001.png`, … en orden de lectura
(de arriba hacia abajo).

## Estructura

| Archivo | Rol |
|---|---|
| `manifest.json` | Manifiesto MV3: permisos, content script, popup |
| `content.js` | Lógica principal: búsqueda del panel, scroll, captura, recorte y ZIP |
| `background.js` | Service worker: `captureVisibleTab` y `chrome.downloads` |
| `popup.html` / `popup.js` | Interfaz y arranque de la captura |
| `jszip.min.js` | [JSZip](https://stuk.github.io/jszip/) 3.10.1 (MIT), usada para armar el ZIP en el navegador |

## Detalles técnicos

- **Recorte**: `chrome.tabs.captureVisibleTab` devuelve el viewport completo
  escalado por `devicePixelRatio`. El script calcula el factor real
  (`img.naturalWidth / window.innerWidth`) y recorta con `<canvas>` al
  `getBoundingClientRect()` del panel de chat.
- **Scroll virtualizado**: WhatsApp Web no mantiene todo el historial en el DOM.
  Cuando el scroll llega al tope, la extensión espera y compara `scrollHeight`
  antes/después; si no crece, dispara un `WheelEvent` real sobre el panel para
  forzar la carga de mensajes antiguos. Abandona recién tras varios intentos
  consecutivos sin crecimiento.
- **Descarga sin diálogos**: se usa `chrome.downloads.download` en lugar de
  `link.click()`, que pedía confirmación por cada archivo.

## Limitaciones

- Solo funciona en `https://web.whatsapp.com` con sesión iniciada.
- El proceso depende de la velocidad de carga de WhatsApp Web; en historiales
  muy largos puede tardar bastante.
- Si cambiás de pestaña o minimizás la ventana, `captureVisibleTab` puede
  devolver imágenes de otra ventana. Dejá la pestaña visible durante la captura.
- Es una herramienta de archivado personal: respetá la privacidad de las
  personas cuyas conversaciones capturás.

## Publicar en una tienda de extensiones

Este repo es el código fuente. Para distribuirla públicamente:

- **Chrome Web Store** — requiere cuenta de desarrollador (pago único de USD 5)
  y subir un `.zip` del build desde el
  [Chrome Developer Dashboard](https://chrome.google.com/webstore/devconsole).
- **Microsoft Edge Add-ons** — gratis, acepta el mismo paquete MV3 desde
  [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/overview).
- **Firefox (AMO)** — requiere adaptaciones: `chrome.*` → `browser.*` y revisión
  de `captureVisibleTab`/`downloads`; el código actual es Chromium-only.

Para armar el paquete de publicación: comprimí el contenido del repo (sin
`README.md`, `.gitignore` ni `.git`) en un `.zip` y subilo tal cual.

## Licencia

MIT — ver [LICENSE](LICENSE). `jszip.min.js` es de terceros y conserva su
propia licencia MIT (ver el encabezado del archivo).
