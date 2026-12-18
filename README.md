# Qobuz para Ciacco

Sidecar HTTP comunitario y no oficial. Qobuz exige un token de usuario para el
catálogo y para `track/getFileUrl`; el plugin no guarda credenciales de
terceros ni claves fijas.

## Estado

- Node 20+, sin dependencias de ejecución.
- Descubre `app_id` y `app_secret` desde el bundle público de Qobuz y los cachea
  24 h en el directorio privado del plugin. La primera consulta puede tardar
  unos segundos porque descarga el bundle; las siguientes usan caché.
- Catálogo, búsqueda, álbumes, listas, artistas, radio/relacionados y proxy de
  audio por rangos. El audio devuelve FLAC o MP3 según el plan y la pista,
  prefiriendo FLAC CD para evitar peticiones de hi-res innecesarias.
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
plugin local en Ciacco y pega tu `user_auth_token` en **Configurar**.

Si tienes email y contraseña de Qobuz y prefieres obtener el token con el
script incluido:

```powershell
$env:QOBUZ_EMAIL = "tu@email"
$env:QOBUZ_PASSWORD = "tu-password"
node scripts/login.mjs
```

El script guarda el token en `<datos del plugin>/config.json` con permisos
privados; no lo imprime. El proceso debe quedar abierto porque no hay una
release gestionada con URL/SHA-256 todavía.

## Límites

- Qobuz no ofrece un flujo OAuth device estándar aquí: el modo invitado no
  alcanza para reproducir ni para buscar con su API actual. La UI puede mostrar
  «cuenta conectada» cuando el token de configuración es válido.
- Es un conector no oficial y Qobuz puede cambiar las rutas internas o invalidar
  la caché de credenciales; el plugin prueba varios candidatos de firma.
- La licencia del plugin es GPL-3.0-or-later; las grabaciones, portadas y
  marcas pertenecen a sus titulares.
