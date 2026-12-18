# Qobuz para Ciacco

Sidecar HTTP comunitario y no oficial. Reproducir o descargar audio completo
exige una cuenta Qobuz con suscripción activa (Studio/Sublime o equivalente
según el país); una cuenta sin ese plan no se presenta como FLAC completo. El
catálogo puede consultarse en invitado con las credenciales públicas de la
aplicación; el plugin no guarda credenciales de terceros ni claves fijas.

## Estado

- Node 20+, sin dependencias de ejecución.
- Descubre `app_id` y `app_secret` desde la fuente pública de claves usada por
  flacdownloader.com y, como respaldo, desde el bundle de Qobuz; los cachea 24 h
  en el directorio privado del plugin.
- Catálogo, búsqueda, álbumes, listas, artistas, radio/relacionados y proxy de
  audio por rangos. Con suscripción activa devuelve FLAC o MP3 completo según el
  plan y la pista, prefiriendo FLAC CD; si Qobuz devuelve una muestra de 30 s
  (`sample: true`), el plugin la rechaza y pide una cuenta con suscripción.
- `token` de configuración de Ciacco = `user_auth_token` de Qobuz. También se
  aceptan `QOBUZ_USER_AUTH_TOKEN` o `config.json`.
- `npm test` cubre la extracción del bundle, la firma MD5 de
  `track/getFileUrl`, el catálogo paginado y el proxy `Range`.

## Uso

```powershell
cd C:\Users\akimi\Desktop\ciacco-providers\ciacco-qobuz
npm run check
npm test
npm start
```

El sidecar escucha en `http://127.0.0.1:7399`. Instala esta carpeta como
plugin local en Ciacco y pulsa **Conectar cuenta**: se abre una ventana temporal
de Brave/Edge/Chrome con un perfil aislado, inicias sesión en Qobuz y el sidecar
captura el `user_auth_token` de la sesión, lo valida y lo guarda como secreto.
No necesitas copiar cookies ni buscar herramientas de desarrollo.

Si el navegador no está disponible, el campo avanzado **Token Qobuz** acepta el
`user_auth_token` manual. También puedes obtenerlo con email y contraseña:

```powershell
$env:QOBUZ_EMAIL = "tu@email"
$env:QOBUZ_PASSWORD = "tu-password"
node scripts/login.mjs
```

El script guarda el token en `<datos del plugin>/config.json` con permisos
privados; no lo imprime. El proceso debe quedar abierto porque no hay una
release gestionada con URL/SHA-256 todavía.

## Límites

- Qobuz no ofrece un flujo OAuth device estándar aquí: el catálogo puede
  funcionar en invitado, pero reproducir/descargar FLAC completo exige el token
  de una cuenta con suscripción activa. La UI puede mostrar «cuenta conectada»
  cuando el token de configuración es válido.
- Es un conector no oficial y Qobuz puede cambiar las rutas internas o invalidar
  la caché de credenciales; el plugin prueba varios candidatos de firma.
- La licencia del plugin es GPL-3.0-or-later; las grabaciones, portadas y
  marcas pertenecen a sus titulares.
