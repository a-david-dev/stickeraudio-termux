# StickerAudio Termux

Bot de WhatsApp que convierte los primeros 10 segundos de un video en un sticker animado con su audio. FFmpeg hace la conversión en el teléfono. Baileys usa la conexión de WhatsApp para descargar el video y enviar el sticker.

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

Como el repositorio es privado, clónalo con una cuenta de GitHub que tenga acceso. Si usas HTTPS, puedes iniciar sesión previamente con GitHub CLI (`pkg install gh` y `gh auth login`).

1. Escribe tu número con código de país cuando Termux lo pida.
2. En WhatsApp, abre **Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono** e introduce el código que aparece.
3. Responde a un video con audio con **`/st`** o escribe **`/st`** en su pie. Se aceptan videos MP4 normales de hasta 64 MB.

Envía **`/menu`** para ver la ayuda. El bot reacciona al comando con ⏳ mientras convierte el video, ✅ después de enviar el sticker o ❌ si ocurre un error. También acepta `.st` y `.menu`.

Funciona mientras Termux está abierto y tiene internet. Guarda la carpeta `session/` en privado. Si WhatsApp cierra la sesión, puedes mover esa carpeta y volver a vincular el bot.

Termux muestra los comandos detectados, el resultado de la conversión y el código de desconexión. Si el bot se conecta y no responde, arráncalo con `DEBUG=1 npm start` para ver si WhatsApp está entregando mensajes.

Ejecuta `npm test` para comprobar el comando y la conversión local. La prueba de conversión usa FFmpeg.

El formato del sticker con audio y la integración con el codificador de Baileys se adaptaron de [NaufraBot Base](https://github.com/NaufraZapp/Naufrabot-base). Baileys es un cliente no oficial de WhatsApp.
