# StickerAudio Termux

Bot de WhatsApp que convierte los primeros 10 segundos de un video en un sticker animado de 512 × 512 píxeles con su audio. FFmpeg hace la conversión en el teléfono e intenta conservar hasta 15 cuadros por segundo dentro del límite de 500 KB por WebP. Baileys usa la conexión de WhatsApp para descargar el video y enviar el sticker.

Para mejorar la calidad de los stickers de enlaces, la conversión aplica un denoise suave (`hqdn3d`) que elimina el grano típico de los videos recomprimidos de redes sociales — ese grano consumía el presupuesto del WebP y hacía caer la calidad a 128 px y 5 fps. La escalera de perfiles también se rebalanceó: arriba prioriza la fluidez (15-12 fps) y en el fondo la limpieza de imagen — 5 fps a 224 px con calidad 40 se ve mucho más limpio que 6 fps a 192 px con calidad 30 ocupando los mismos bytes. Para los stickers más fluidos, usa un tramo corto (`/stl 4 <enlace>`): un sticker de 4 s mantiene 15 fps a resolución completa.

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

Para convertir un video público de Facebook, Instagram, TikTok o X (Twitter), instala `pkg install python-yt-dlp` y usa **`/stl <enlace>`**. También puedes responder al mensaje que contiene el enlace con **`/stl`**. Si un enlace corto no abre, pega el enlace directo al video o reel. El bot descarga los primeros 10 segundos en Termux y usa enlaces que se pueden abrir sin iniciar sesión.

Para usar solo los primeros 4 segundos, escribe **`/stl 4 <enlace>`** o responde al enlace o video con **`/stl 4`**. También puedes poner `/stl 4` en el pie de un video. Puedes indicar un número entero entre 1 y 10. Si omites el número, el bot usa hasta 10 segundos.

Para elegir otro tramo, escribe **`/stl 7-14 <enlace>`** o usa **`/stl 7-14`** como respuesta al enlace o al video, o como pie del video. El inicio y el fin se indican en segundos enteros y el tramo puede durar hasta 10 segundos.

Para encuadrar mejor los videos verticales (como los de X), agrega **`abajo`** para ver la parte de abajo del video, **`arriba`** para ver la de arriba o **`fondo`** para verlo completo sobre su fondo difuminado: **`/stl abajo <enlace>`**, **`/stl arriba <enlace>`** o **`/stl fondo <enlace>`**. Combina con el tramo (**`/stl abajo 4 <enlace>`**) y funciona también con videos de WhatsApp. Sin palabra, el sticker recorta el centro como siempre. Los videos que no tienen pista de audio se convierten igual, en sticker mudo (WebP animado sin sonido).

Para extraer el audio de un video de WhatsApp, responde al video con **`/audio`** o escribe **`/audio`** en su pie. Para Facebook, Instagram, TikTok o X, usa **`/audio <enlace>`** o responde al enlace con **`/audio`**. Los enlaces públicos requieren `yt-dlp`. El bot envía el audio como Ogg/Opus para reproducirlo en el chat, con un límite de 15 MB. El comando `/musica` sigue pausado.

Para elegir un tramo, usa **`/audio 1:20-2:05 <enlace>`** o **`/audio 7-14`** al responder al video o enlace. Los tiempos pueden ser segundos enteros o minutos y segundos (`m:ss`). Si omites el tramo, el bot extrae el audio completo.

Para recibir el audio como **archivo MP3** (192 kbps, con reproductor de música y barra de progreso) en lugar de nota de voz, agrega `mp3` al comando: **`/audio mp3 <enlace>`**, **`/audio mp3 30-60 <enlace>`** o **`/audio mp3`** respondiendo al video. Funciona igual con Suno, con videos y con enlaces de Facebook, Instagram, TikTok o X.

Para descargar una canción de Suno, escribe **`/audio <enlace>`** o responde al mensaje con el enlace usando **`/audio`** (el enlace enviado solo no hace nada). Sirve la forma canónica (`suno.com/song/...`) y la corta que comparte la app (`suno.com/s/...`, que el bot resuelve siguiendo su redirección). El bot lee la página de la canción, pide la licencia anónima de reproducción, descifra el audio y lo envía como audio de WhatsApp con los mismos tramos de `/audio`. No necesita yt-dlp ni sesión de Suno; solo FFmpeg, como el resto de los audios.

Para cambiar el sonido de un video de WhatsApp, escribe **`/reemplazar`** en su pie o responde al video con ese comando. Luego responde al **video original** con un audio o una nota de voz en los próximos 5 minutos. El bot devuelve un MP4 con la imagen original. Si el audio es más largo, lo corta al final del video. Si es más corto, completa con silencio. Se aceptan audios de hasta 15 MB y videos de hasta 64 MB.

Los stickers llevan **StickerAudio** como paquete y **david-dev** como autor en sus datos. Puedes personalizarlos al arrancar con `STICKER_PACK_NAME="Mi paquete" STICKER_AUTHOR="Mi nombre" npm start`. WhatsApp decide si muestra esos datos en la información del sticker.

El sticker con sonido viaja en `audioStickerMessage` (campo 134). Dentro, `StickerMessage` lleva el `AudioMessage` en el campo 26, con la duración y la forma de onda. El audio se envía como Ogg/Opus con `ptt: false`. El parche de `Message.encode` identifica cada subida por `fileEncSha256` para conservar su audio al volver a codificar el mensaje. El WebP guarda los créditos del paquete y sus emojis en el EXIF.

Funciona mientras Termux está abierto y tiene internet. Guarda la carpeta `session/` en privado. Si WhatsApp cierra la sesión, puedes mover esa carpeta y volver a vincular el bot.

Si WhatsApp rechaza el código por número, prueba **`npm start -- --qr`**. Muestra el QR de Termux en otra pantalla y escanéalo con **WhatsApp → Dispositivos vinculados → Vincular un dispositivo**. Al arrancar, el bot guarda como respaldo los intentos antiguos que quedaron sin confirmar y conserva las sesiones vinculadas.

Si WhatsApp devuelve el código `405`, el bot consulta la versión publicada por WhatsApp Web y vuelve a intentar la conexión con la misma sesión.

Termux muestra si el servidor de WhatsApp aceptó o rechazó las respuestas a `/menu` y `/stl`. Si el servidor acepta una respuesta pero no se ve en el grupo, comprueba si otro integrante puede verla. Si no se registra el comando, arranca con `DEBUG=1 npm start`.

Ejecuta `npm test` para comprobar el comando y la conversión local. La prueba de conversión usa FFmpeg.

## Seguridad

El bot procesa archivos que llegan por chat, así que todo lo que viene de un mensaje se trata como datos, nunca como código: los procesos externos (FFmpeg, yt-dlp) se lanzan con `execFile` y arrays de argumentos — sin shell —, los enlaces solo se aceptan por **https** en los hosts aprobados (Facebook, Instagram, TikTok, X, YouTube y Suno) con rutas estrictas, yt-dlp corre con `--ignore-config --no-plugin-dirs` y la URL detrás de `--`, y todo archivo se escribe en un directorio temporal propio con topes de tamaño y tiempo. Los stickers que llegan no se analizan: el bot solo genera los suyos. `test/security.test.js` fija estas garantías con casos adversariales (inyección de opciones, metacaracteres de shell, hosts parecidos, redirecciones trampa) y un guardián que falla si alguien reintroduce `eval`, shell o procesos síncronos en el código.

Para operarlo con seguridad: no compartas nunca el **código de vinculación** ni el QR del arranque (quien los tiene controla la cuenta), mantén la carpeta `session/` fuera de toda copia o respaldo (`process.umask(0o077)` ya la crea legible solo por ti), actualiza FFmpeg y yt-dlp con `pkg upgrade` de vez en cuando, y revisa los cambios antes de hacer `git pull` si alguien más escribe en el repo.

El formato del sticker con audio y la integración con el codificador de Baileys se adaptaron de [NaufraBot Base](https://github.com/NaufraZapp/Naufrabot-base). Baileys es un cliente no oficial de WhatsApp.
