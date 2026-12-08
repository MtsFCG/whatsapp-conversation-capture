# WhatsApp Conversation Capture

Extensión de navegador (Manifest V3) que captura una conversación completa de
WhatsApp Web como una serie de imágenes PNG recortadas al panel de chat, y las
entrega en un único archivo ZIP junto con el texto de los mensajes y un
manifiesto de integridad (SHA-256 de cada archivo).

Sirve para archivar conversaciones largas como evidencia o respaldo, sin tener
que tomar capturas a mano ni desplazarse manualmente por meses de historial.

## Qué hace

- Hace scroll automático hacia arriba hasta que WhatsApp Web termina de cargar
  el historial antiguo (con esperas y reintentos, porque el scroll es
  virtualizado y los mensajes se cargan por demanda).
- Recorre la conversación hacia abajo tomando capturas. Cada captura se
  **solapa** con la anterior: el desplazamiento se ancla a un mensaje ya visto y
  se verifica antes de capturar, así no se pierden mensajes aunque WhatsApp
  descargue del DOM los mensajes de arriba.
- Antes de cada captura pulsa el botón de descarga de las **imágenes, videos y
  audios visibles** (los que aparecen difuminados con "61 kB") y espera a que
  carguen. No descarga documentos ni toca fotos de "ver una vez". Expande los
  mensajes largos ("Leer más").
- Oculta durante la toma la **píldora de fecha flotante** de WhatsApp, que se
  actualiza con retraso y podía mostrar una fecha equivocada.
- Agrega arriba de cada PNG una **banda** con el número de imagen, el chat, la
  fecha y hora del primer y último mensaje visibles, y la conversión de las
  fechas relativas ("martes" = 01/12/2026, "Ayer" = 06/12/2026). Bajo la banda
  está la pantalla sin modificar.
- Recorta cada captura al rectángulo exacto del panel de chat: **la lista de
  conversaciones de la izquierda queda fuera**.
- Se detiene con error (en vez de saltarse una imagen) si una captura falla, y
  se pone en pausa si cambias de pestaña.
- **Nunca envía, reenvía, reacciona, edita ni borra nada**: no escribe en el
  cuadro de texto y solo hace clic en botones de descarga de medios y en "Leer
  más" dentro de las burbujas.

## Instalación (modo desarrollador)

1. Descargá o cloná este repositorio.
2. Abrí `chrome://extensions` (en Brave: `brave://extensions`).
3. Activá **Modo de desarrollador** (arriba a la derecha).
4. Clic en **Cargar descomprimida** y elegí la carpeta del repositorio.

## Uso

1. Abrí <https://web.whatsapp.com> y seleccioná la conversación que querés
   capturar. Si arriba aparece "Haz clic aquí para obtener mensajes anteriores
   de tu teléfono", hacé clic hasta que desaparezca (la extensión no lo hace
   sola; si queda, lo anota como advertencia).
2. Dejá el mouse fuera del chat. Clic en el ícono de la extensión →
   **Capturar conversación completa**.
3. No cambies de pestaña mientras trabaja (si lo hacés, se pausa). El avance se
   ve abajo a la izquierda, con un botón **Detener**.
4. Al terminar se descargan `whatsapp_AAAAMMDD_HHMMSS.zip` y
   `whatsapp_AAAAMMDD_HHMMSS.zip.sha256` (hash del ZIP completo).

Contenido de la carpeta `whatsapp_captures/` del ZIP:

| Archivo | Qué es |
|---|---|
| `whatsapp_AAAAMMDD_HHMMSS_000.png`, `_001.png`, … | Capturas en orden de lectura (de arriba hacia abajo), con banda de fechas arriba |
| `mensajes.txt` | Mensajes leídos del DOM: fecha absoluta, hora, autor, texto, a qué responde y en qué imágenes aparece |
| `mensajes.csv` | Lo mismo en CSV (separador `;`, UTF-8 con BOM, abre directo en Excel) |
| `manifiesto.json` | Chat, fecha y hora de captura, zona horaria, navegador, orden de las imágenes, rango de fechas y SHA-256 de cada una, advertencias |
| `manifiesto.txt` | Versión legible e imprimible del manifiesto, con instrucciones para verificar |
| `SHA256SUMS.txt` | Hashes en formato `sha256sum`: `cd whatsapp_captures && sha256sum -c SHA256SUMS.txt` |

Revisá siempre la sección **Advertencias** de `manifiesto.txt`: ahí quedan
los medios que no cargaron, posibles saltos o mensajes que no quedaron en
ninguna imagen (lo normal es que diga "Ninguna").

## Estructura

| Archivo | Rol |
|---|---|
| `manifest.json` | Manifiesto MV3: permisos, content script, popup |
| `content.js` | Lógica principal: búsqueda del panel, scroll con ancla, carga de medios, fechas, captura, recorte, manifiesto y ZIP |
| `background.js` | Service worker: `captureVisibleTab` y `chrome.downloads` |
| `popup.html` / `popup.js` | Interfaz y arranque de la captura |
| `test/` | Prueba de punta a punta con una página que imita WhatsApp Web |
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
- **Solapamiento**: el paso de scroll es relativo, no a posiciones absolutas
  (WhatsApp quita mensajes de arriba al bajar y las posiciones absolutas
  saltaban días). Se elige como ancla el primer mensaje que cruza la línea de
  solapamiento (15 % del alto, mínimo 120 px), se lo lleva a 48 px del borde
  superior y se corrige hasta que quede ahí. Si aun así la imagen no comparte
  ningún mensaje con la anterior, sube hasta que lo haga o lo anota.
- **Fechas absolutas**: cada mensaje de texto trae en el DOM el atributo
  `data-pre-plain-text` ("[18:45, 24/7/2026] Autor:"), que tiene la fecha
  completa aunque el separador diga "martes". Para los mensajes sin ese
  atributo (fotos, audios, llamadas) se usa el separador de fecha anterior; los
  relativos ("Hoy", "Ayer", días de la semana) se convierten desde la fecha de
  inicio de la captura y se contrastan con los mensajes.
- **Captura segura de pestaña**: el service worker solo captura si la pestaña
  de WhatsApp es la activa de su ventana; si no, la captura se pausa.

## Pruebas

`node test/run-e2e.mjs` carga la extensión en Chromium sin ventana, abre una
página que imita el DOM de WhatsApp Web (`test/mock/`, con carga y descarga de
mensajes al hacer scroll, imágenes difuminadas, píldora de fecha desfasada y
separadores relativos) y revisa el ZIP: que no falten mensajes, que cada imagen
se solape con la anterior, que las fechas y textos coincidan y que no haya
habido clics prohibidos. `node test/run-e2e.mjs --rev=HEAD~1` prueba otra
versión desde git para comparar. Requiere `chromium`, `openssl`, `unzip` y
`sha256sum`. La página de prueba imita la estructura, no es WhatsApp: la
prueba final es con una conversación real.

## Limitaciones

- Solo funciona en `https://web.whatsapp.com` con sesión iniciada.
- El proceso depende de la velocidad de carga de WhatsApp Web; en historiales
  muy largos puede tardar bastante.
- Si cambiás de pestaña o minimizás la ventana, la captura se pausa hasta que
  vuelvas (hasta 5 minutos; después se cancela sin descargar nada).
- La extensión depende de la estructura del DOM de WhatsApp Web (`data-id`,
  `role="row"`, `data-pre-plain-text`). Si WhatsApp la cambia, las imágenes
  siguen saliendo pero el manifiesto lo avisa en "advertencias" y
  "diagnostico".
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
