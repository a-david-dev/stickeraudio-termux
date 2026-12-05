# StickerAudio Termux

Bot de WhatsApp que convierte los primeros 10 segundos de un video en un sticker animado de 512 × 512 píxeles con su audio. FFmpeg hace la conversión en el teléfono e intenta conservar hasta 15 cuadros por segundo dentro del límite de 500 KB por WebP. Baileys usa la conexión de WhatsApp para descargar el video y enviar el sticker.

## Instalar en Termux

Si ya tienes Node.js 22 o superior y npm, usa esa instalación.

```bash
pkg update
pkg install git nodejs-lts npm ffmpeg
cd ~
git clone https://github.com/a-david-dev/stickeraudio-termux.git
cd stickeraudio-termux
npm ci
npm start
```

1. Escribe tu número con código de país cuando Termux lo pida.
2. En WhatsApp, abre **Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono** e introduce el código que aparece.
3. Responde a un video con audio con **`/stl`** o escribe **`/stl`** en su pie. Se aceptan videos MP4 normales de hasta 64 MB. El bot recorta el centro de la imagen para llenar el cuadrado del sticker.

Envía **`/menu`** para ver la ayuda. El bot reacciona con ⏳ mientras convierte el video, ✅ si WhatsApp acepta el sticker, ⚠️ si no llega la confirmación o ❌ si ocurre un error.

Para convertir un video público de Facebook, Instagram o TikTok, instala `pkg install python-yt-dlp` y usa **`/stl <enlace>`**. También puedes responder al mensaje que contiene el enlace con **`/stl`**. Si un enlace corto no abre, pega el enlace directo al video o reel. El bot descarga los primeros 10 segundos en Termux y usa enlaces que se pueden abrir sin iniciar sesión.

Para usar solo los primeros 4 segundos, escribe **`/stl 4 <enlace>`** o responde al enlace o video con **`/stl 4`**. También puedes poner `/stl 4` en el pie de un video. Puedes indicar un número entero entre 1 y 10. Si omites el número, el bot usa hasta 10 segundos.

Para elegir otro tramo, escribe **`/stl 7-14 <enlace>`** o usa **`/stl 7-14`** como respuesta al enlace o al video, o como pie del video. El inicio y el fin se indican en segundos enteros y el tramo puede durar hasta 10 segundos.

La descarga de música en MP3 está pausada.

Los stickers llevan **StickerAudio** como paquete y **david-dev** como autor en sus datos. Puedes personalizarlos al arrancar con `STICKER_PACK_NAME="Mi paquete" STICKER_AUTHOR="Mi nombre" npm start`. WhatsApp decide si muestra esos datos en la información del sticker.

Funciona mientras Termux está abierto y tiene internet. Guarda la carpeta `session/` en privado. Si WhatsApp cierra la sesión, puedes mover esa carpeta y volver a vincular el bot.

Si WhatsApp rechaza el código por número, prueba **`npm start -- --qr`**. Muestra el QR de Termux en otra pantalla y escanéalo con **WhatsApp → Dispositivos vinculados → Vincular un dispositivo**. Al arrancar, el bot guarda como respaldo los intentos antiguos que quedaron sin confirmar y conserva las sesiones vinculadas.

Si WhatsApp devuelve el código `405`, el bot consulta la versión publicada por WhatsApp Web y vuelve a intentar la conexión con la misma sesión.

Termux muestra si el servidor de WhatsApp aceptó o rechazó las respuestas a `/menu` y `/stl`. Si el servidor acepta una respuesta pero no se ve en el grupo, comprueba si otro integrante puede verla. Si no se registra el comando, arranca con `DEBUG=1 npm start`.

Ejecuta `npm test` para comprobar el comando y la conversión local. La prueba de conversión usa FFmpeg.

El formato del sticker con audio y la integración con el codificador de Baileys se adaptaron de [NaufraBot Base](https://github.com/NaufraZapp/Naufrabot-base). Baileys es un cliente no oficial de WhatsApp.
