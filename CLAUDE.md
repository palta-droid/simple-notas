# Notas — guía del proyecto

App de tareas personal (tipo Todoist). Cada tarea tiene un **contexto en Markdown** y un **recordatorio** opcional. Corre en **Cloudflare Workers + D1** y expone:
- una interfaz web (`/`)
- una API REST (`/api/*`) que usa la web
- un servidor **MCP** (`/mcp/<token>`) para conectarlo a Claude como conector remoto
- un feed de calendario **iCalendar** (`/calendario/<token>.ics`) para suscribirse desde Google/Apple Calendar
- una **PWA** instalable con notificaciones **Web Push**: un Cron Trigger cada minuto avisa los recordatorios vencidos

Objetivo principal: ser **liviano en contexto** para Claude. Pocas herramientas MCP, con descripciones cortas.

## Stack
- Cloudflare Workers: JavaScript ES modules, **sin frameworks y sin build**
- Cloudflare D1 (SQLite) con binding `DB`
- UI: un solo `src/ui.html` con HTML, CSS y JS vanilla. Usa marked y DOMPurify desde CDN (jsdelivr)
- MCP implementado a mano: JSON-RPC 2.0 sobre Streamable HTTP, con respuestas JSON y **sin SDK**
- Web Push implementado a mano con WebCrypto en `src/webpush.js` (VAPID RFC 8292 + cifrado aes128gcm RFC 8291). **No uses el paquete `web-push`**: depende de Node.
- Archivos estáticos de la PWA en `public/` (Workers Static Assets): se sirven antes que el Worker y **sin login**, así que ahí no va nada privado.
- Wrangler para desarrollo local y despliegue

## Estructura
```
src/worker.js            # todo el backend: auth, datos, API, MCP, feed .ics, push, scheduled()
src/webpush.js           # VAPID + cifrado Web Push (sin dependencias; se puede probar en Node)
src/ui.html              # interfaz web, importada como módulo de texto
public/                  # PWA pública: manifest.webmanifest, sw.js, íconos
migrations/0001_init.sql # esquema D1 (tabla tasks)
migrations/0002_push.sql # tabla push_subscriptions + columna tasks.notified_at
migrations/0003_due.sql # columna tasks.due_at (vencimiento opcional)
migrations/0004_tags.sql # tablas tags (nombre + color) y task_tags (N:M)
migrations/0005_resume.sql # columna tasks.resume (resumen corto para la tarjeta)
scripts/generate-vapid.mjs # genera las claves VAPID
scripts/generate-icons.mjs # regenera los PNG de public/ (sin dependencias)
wrangler.jsonc           # config: binding DB, var TZ, assets, cron "* * * * *"
.dev.vars                # AUTH_TOKEN y VAPID_* locales (no se sube a git)
```

`worker.js` está dividido en secciones, en este orden: utilidades (incluye `icsText`/`icsFold`/`buildIcs`) → capa de datos → MCP → notificaciones push (`pushToAll`, `sendDueReminders`) → API REST → router (`export default` con `fetch` y `scheduled`).

## Rutas
| ruta | auth | qué hace |
|---|---|---|
| `/` | cookie | UI. `/?tarea=<id>` abre el panel de esa tarea |
| `/login`, `/logout` | — | login con token, cookie `notas_token`. El campo `next` vuelve a la ruta pedida (solo rutas internas, `safeNext()`) |
| `/manifest.webmanifest`, `/sw.js`, `/icon*.png`, `/icon.svg` | pública | archivos de `public/` |
| `/api/tasks[/<id>]`, `/api/projects` | cookie o Bearer | CRUD que usa la web (`GET /api/tasks?tag=<nombre>` filtra por etiqueta; `?priority=1..4` por prioridad) |
| `GET /api/tasks?due_from=&due_to=` | cookie o Bearer | filtra por `due_at` en `[due_from, due_to)`; lo usa la vista calendario (no está en el MCP) |
| `/api/tags[/<id>]` | cookie o Bearer | GET lista `{id,name,color,n}` (n = tareas abiertas); POST `{name,color?}`; PATCH `{name?,color?}`; DELETE |
| `GET /api/calendar` | cookie o Bearer | devuelve `{url, webcal}` del feed (la UI no lleva el token en el HTML) |
| `GET /api/push/key` | cookie o Bearer | `{key}`: clave pública VAPID |
| `POST /api/push/subscribe` | cookie o Bearer | body = `PushSubscription.toJSON()`; upsert por `endpoint` |
| `POST /api/push/unsubscribe` | cookie o Bearer | body `{endpoint}` |
| `POST /api/push/test` | cookie o Bearer | envía una notificación de prueba; devuelve `{sent, removed, failed}` |
| `/mcp/<token>` o `/mcp` + Bearer | token | servidor MCP |
| `GET /calendario/<token>.ics` | token en la ruta | feed iCalendar |

## Feed de calendario
- Solo tareas `pendiente` con `remind_at` (`listCalendarTasks()`, que trae `substr(context,1,501)`, nunca el contexto entero).
- Un VEVENT por tarea: `UID:tarea-<id>@notas` (estable, no cambiar), `DTSTART` = `remind_at` en UTC, `DURATION:PT15M`, `DTSTAMP`/`LAST-MODIFIED` = `updated_at`, `SUMMARY` = `[proyecto] título`, `DESCRIPTION` = ~500 caracteres del contexto + enlace `/?tarea=<id>`, `PRIORITY` 1→1, 2→3, 3→5, 4→9, y `VALARM` `DISPLAY` con `TRIGGER:PT0M`.
- RFC 5545: CRLF, plegado a 75 **octetos** sin partir caracteres UTF-8, escapado de `\ ; ,` y saltos de línea. Toda línea pasa por `icsFold()` y todo texto por `icsText()`.
- Probar con `ical.js` en un script fuera del proyecto (no es dependencia del Worker).

## Notificaciones push
- Cron `* * * * *` → `scheduled()` → `sendDueReminders()`: tareas `pendiente` con `remind_at <= ahora` y `notified_at IS NULL` (máx. 50 por pasada).
- Por cada una: primero marca `notified_at` (vía `saveTask(..., { system: true })`) y después envía a todas las suscripciones. Si el envío falla, no se reintenta.
- `pushToAll()` borra las suscripciones que responden 404 o 410. Los demás errores se loguean solo con el host (el endpoint completo es un secreto).
- Payload JSON (≤ 4 KB): `{id, title, project, remind_at, url, tag}` para recordatorios y `{title, body, url, tag}` para la prueba. `public/sw.js` arma el texto y formatea la hora en el dispositivo.
- Tarea nueva (`POST /api/tasks` o `guardar_tarea` sin `id`): `notifyNewTask()` envía en segundo plano (`ctx.waitUntil` vía `bg()`) `{type:"tarea-nueva", id, title, project, url, tag}`. La UI manda su endpoint en el header `x-push-endpoint` para no avisarse a sí misma (`pushToAll(env, payload, exceptEndpoint)`). `public/sw.js` hace `postMessage({type:"tarea-nueva"})` a las ventanas abiertas (la UI recarga la lista y muestra un toast) y solo muestra notificación si no hay ventana visible; en Safari/iOS siempre la muestra porque lo exige. Además la UI recarga la lista al volver a la pestaña (`visibilitychange`/`focus`, máx. 1 vez cada 5 s). Las ediciones y completados no avisan.
- Clic en la notificación: enfoca una ventana abierta y le hace `postMessage({type:"abrir-tarea"})`, o abre `/?tarea=<id>`.
- Sin secrets VAPID, el cron igual marca `notified_at` (no acumula avisos atrasados) y `/api/push/test` responde 503.
- Cookie `SameSite=Strict`: una navegación cross-site sin cookie (el enlace de un evento de calendario) recibe `BOUNCE_HTML`, que recarga desde el mismo origen para que la cookie viaje.

## Comandos
```bash
npm install
npx wrangler d1 migrations apply notas-db --local    # crear/actualizar DB local
npx wrangler dev                                       # http://localhost:8787
npx wrangler d1 migrations apply notas-db --remote   # aplicar migraciones en producción
npx wrangler deploy                                    # desplegar
npx wrangler secret put AUTH_TOKEN                     # token de producción
node scripts/generate-vapid.mjs mailto:tu@correo       # claves VAPID → .dev.vars y wrangler secret put
npx wrangler dev --test-scheduled                      # habilita GET /__scheduled para disparar el cron
```
Para desarrollo local, crea `.dev.vars` con `AUTH_TOKEN=algo-de-prueba` y las tres `VAPID_*` que imprime el script.

Secrets de producción: `AUTH_TOKEN`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` y `VAPID_SUBJECT` (`mailto:...`). Si cambias las claves VAPID, todas las suscripciones quedan inválidas y hay que reactivar en cada dispositivo.

## Modelo de datos (`tasks`)
| campo | tipo | notas |
|---|---|---|
| id | INTEGER PK | autoincremental |
| title | TEXT | obligatorio |
| resume | TEXT | resumen corto en una línea para la tarjeta, `''` = sin resumen. Máx. 200 caracteres; `saveTask()` colapsa los espacios |
| project | TEXT | `''` = sin proyecto |
| priority | INTEGER | 1 urgente … 4 baja (por defecto 2) |
| status | TEXT | `pendiente` \| `en_progreso` \| `completada` (sin CHECK en la DB; se valida en `saveTask()`). «Abiertas» = todo lo que no es `completada`: lo usan el feed .ics, el cron y los conteos |
| remind_at | TEXT | ISO 8601 **en UTC**, o NULL |
| due_at | TEXT | ISO 8601 en UTC, o NULL. Vencimiento opcional; no dispara avisos |
| context | TEXT | Markdown |
| created_at / updated_at / completed_at | TEXT | ISO UTC. `created_at` lo fija la DB al insertar; `saveTask()` nunca lo escribe, así que es inmutable (la UI lo muestra en el detalle, solo lectura) |
| notified_at | TEXT | ISO UTC del aviso push enviado, o NULL (pendiente de avisar) |

Etiquetas: tabla `tags` (id, `name` UNIQUE sin distinguir mayúsculas, máx. 32 caracteres y sin comas, `color` `#rrggbb`) y `task_tags` (task_id, tag_id). Las tareas llevan `tags: [nombres]` (máx. 10), armado con `TAGS_COL` + `parseTags()`; las listas no hacen consultas extra. `saveTask()` acepta `tags` (arreglo o texto separado por comas) y **reemplaza** el conjunto; las que no existen se crean con un color de `TAG_PALETTE`. Los colores se editan solo por `/api/tags` (UI «🏷 Gestionar etiquetas»); el MCP no cambia colores. El color se usa solo en la UI (el feed .ics y el push no lo llevan).

Tabla `push_subscriptions`: id, endpoint (UNIQUE), p256dh, auth, user_agent, created_at. No son tareas: se escriben con `savePushSubscription()` / `deletePushSubscription()`.

Reglas:
- Las fechas siempre se guardan en UTC con `normDate()`. Solo se muestran en hora local, usando la var `TZ` (America/Santiago) en el MCP o el navegador en la UI.
- `saveTask()` es la **única** función que escribe tareas. Hace crear/actualizar parcial, valida los campos y maneja `completed_at` y `notified_at`. La API y el MCP la usan siempre; no escribas SQL de escritura en otro lado.
- `notified_at` solo se escribe con `saveTask(env, input, { system: true })` (el cron); la API y el MCP no pueden fijarlo. Marcarlo no cambia `updated_at`. Si cambia `remind_at` o la tarea pasa de completada a pendiente, `saveTask()` lo vuelve a NULL para que avise de nuevo.
- Las listas no devuelven `context`, sino `context_len`, para mantener las respuestas livianas.
- Un cambio de esquema = una nueva migración `migrations/000N_*.sql`. Nunca edites una migración ya aplicada.
- Los nombres de archivo de `migrations/` son la clave de `d1_migrations`: numera con el siguiente número libre y no repitas uno. Si renombras una migración ya aplicada, actualiza la fila (`UPDATE d1_migrations SET name='…'`, en local y con `d1 execute --remote` en producción) en vez de re-aplicarla; un `ADD COLUMN` fallaría y un `IF NOT EXISTS` dejaría filas duplicadas.

## Herramientas MCP (en `TOOLS` y `callTool`)
- `buscar_tareas`: query, status, project, tag, priority, remind_before, limit
- `guardar_tarea`: crea si no hay `id` y actualiza si lo hay; incluye el recordatorio, `tags` y `resume` (resumen corto para la tarjeta, máx. 200 caracteres)
- `leer_contexto`: id
- `escribir_contexto`: id, content, mode = replace | append

Principios para modificarlas:
- **No agregues herramientas a la ligera.** Antes de crear una nueva, extiende los parámetros de una existente. Meta: ≤ 5 herramientas.
- Descripciones de una o dos frases en español. Los nombres de herramientas en snake_case español.
- Las respuestas son **texto compacto** (una línea por tarea, con `taskLine()`), no JSON crudo.
- Los errores de negocio se devuelven como `isError: true` con un mensaje claro. Los errores de protocolo se devuelven como errores JSON-RPC.
- Si cambias el contrato de una herramienta, actualiza también el README.

## Autenticación
- Hay un solo secreto, `AUTH_TOKEN`.
- Web: login en `/login`, que guarda la cookie `notas_token` (HttpOnly, Secure, SameSite=Strict).
- API: la cookie o `Authorization: Bearer <token>`.
- MCP: el token va en la ruta `/mcp/<token>`, porque los conectores sin OAuth no envían headers. También acepta Bearer en `/mcp`.
- Calendario: el token va en la ruta `/calendario/<token>.ics`, porque los clientes de calendario no envían headers.
- Compara siempre con `timingSafeEqual()`. Nunca loguees el token.

## UI
- Todo vive en `src/ui.html`, sin dependencias nuevas salvo que sea imprescindible.
- Lista de tareas: tarjetas a todo el ancho (una por fila) con una barra del color de la prioridad. Muestran el `resume` si existe, estado, fechas, proyecto, etiquetas y si hay contexto. El resumen se edita en el panel de la tarea.
- Al pasar el mouse por una tarjeta aparecen dos botones que copian al portapapeles un prompt para pegarle a un LLM con el MCP conectado: uno para consultar en qué va la tarea (`?`) y otro para retomarla y avanzar (`▶`). Los mismos dos botones están en el encabezado del panel de la tarea. Ambos textos viven en `promptTarea(id, mode)`.
- Escapa siempre el texto del usuario con `esc()`. El Markdown se renderiza solo a través de `DOMPurify.sanitize(marked.parse(...))`.
- Colores con variables CSS en `:root`; los temas alternativos las sobrescriben con `html[data-theme="…"]` y el modo automático usa `prefers-color-scheme`.
- Debe funcionar en el celular (breakpoint en 700px).
- **Iconos**: no usan emojis ni una librería externa. Al inicio del `<body>` hay un sprite SVG inline con trazos de Lucide (licencia ISC) y se usan como `<svg class="i" aria-hidden="true"><use href="#i-calendar"/></svg>`; el `.i` hereda `currentColor`, así que el color lo pone el contenedor. Para un icono nuevo, copia su SVG desde lucide.dev como `<symbol>` en el sprite. Los emojis se mantienen solo en el texto del MCP y en las notificaciones push (las dibuja el sistema operativo).
- Vista «Configuración» (`data-view="configuracion"`, botón en el pie del menú lateral): reúne tres tarjetas:
  - **Apariencia**: temas (Automático, Claro, Oscuro, Papel, Medianoche) y fuentes (Sistema, Open Sans, Inter, Lora, Clásica, Monoespaciada, Redondeada). Se aplican con `data-theme` / `data-font` en `<html>` y se guardan en `localStorage` (`notas-theme`, `notas-font`). Un script en el `<head>` los aplica antes de pintar para evitar destellos; los estilos de cada tema son variables CSS y `applyTheme()` también sincroniza el `<meta name="theme-color">`.
  - Open Sans, Inter y Lora son Google Fonts: `loadGoogleFonts()` inyecta el `<link>` a `fonts.googleapis.com` solo si la fuente guardada es una de ellas o al abrir Configuración (para las vistas previas), con `preconnect` y `display=swap`. El resto de las fuentes son del sistema y funcionan sin red.
  - **Notificaciones** (permiso, suscripción, prueba y estado: activadas / desactivadas / bloqueadas / no soportadas, con nota para iPhone).
  - **Calendario**: URL del feed `.ics` y botón para abrir la app de calendario.
- En Safari, `Notification.requestPermission()` debe llamarse directo en el clic; por eso la vista pide la clave VAPID al abrirse y el botón «Activar notificaciones» llama a `subscribePush()` sin esperas previas.

- Vista «📅 Calendario» (`data-view="calendario"`): cuadrícula mensual (semana desde lunes) según `due_at`; `loadCal()` pide `status=todas` con `due_from/due_to`. Clic en una tarea abre el panel.

## Cómo probar
Con `wrangler dev` corriendo:
```bash
M=http://localhost:8787/mcp/$(grep AUTH_TOKEN .dev.vars | cut -d= -f2)
curl -s -X POST $M -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s -X POST $M -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"guardar_tarea","arguments":{"title":"Prueba","remind_at":"2026-12-07T09:00:00-03:00"}}}'
```
Después de cambiar algo, verifica: `initialize`, `tools/list`, cada herramienta modificada, un caso de error, y que `/api/tasks` sin auth devuelva 401.

Feed de calendario:
```bash
curl -s http://localhost:8787/calendario/$(grep AUTH_TOKEN .dev.vars | cut -d= -f2).ics
```

Cron y push (con `npx wrangler dev --test-scheduled`):
```bash
curl -s "http://localhost:8787/__scheduled?cron=*+*+*+*+*"   # una pasada del cron
```
Para probar el envío sin navegador, suscribe un endpoint `http://localhost:<puerto>` (se aceptan http solo para localhost) con un servidor que verifique el JWT VAPID y descifre con `node:crypto`. Verifica: que no se repitan avisos, que reprogramar vuelva a avisar, y que una suscripción que responde 410 se borre.

## No hacer
- No agregar frameworks, bundlers ni TypeScript sin que se pida.
- No exponer `context` completo en las listas.
- No guardar fechas en hora local.
- No commitear `.dev.vars` ni tokens.
