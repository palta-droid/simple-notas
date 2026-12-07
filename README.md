# Notas

App de tareas personal tipo Todoist: cada tarea tiene un contexto Markdown y un recordatorio opcional. Funciona en Cloudflare Workers + D1 e incluye un servidor MCP con 4 herramientas y un feed de calendario `.ics`.

## Herramientas MCP
| Herramienta | Qué hace |
|---|---|
| `buscar_tareas` | Lista o busca tareas (texto, proyecto, etiqueta `tag`, prioridad `priority` 1–4, estado, recordatorios vencidos). Por defecto trae las abiertas (pendiente + en_progreso) |
| `guardar_tarea` | Crea o actualiza: título, resumen `resume` (máx. 200 caracteres, se muestra en la tarjeta), proyecto, prioridad, estado (`pendiente`, `en_progreso`, `completada`) recordatorio, vencimiento opcional `due_at` y etiquetas `tags` (arreglo de nombres que reemplaza las actuales; las nuevas se crean solas con un color; el color se cambia en la web) (el recordatorio también genera el evento de calendario y el aviso push) |
| `leer_contexto` | Devuelve la tarea con su contexto .md |
| `escribir_contexto` | Reemplaza o agrega texto al contexto .md |

## Despliegue manual (si no lo hace Claude)
```bash
npm install
npx wrangler d1 create notas-db           # copia el database_id en wrangler.jsonc
npx wrangler d1 migrations apply notas-db --remote
npx wrangler secret put AUTH_TOKEN        # elige un token largo y aleatorio
node scripts/generate-vapid.mjs mailto:tu@correo   # claves para las notificaciones (ver abajo)
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT     # mailto:tu@correo
npx wrangler deploy                       # incluye el Cron Trigger de cada minuto y los archivos de public/
```

## Uso
- Web: `https://notas.<tu-subdominio>.workers.dev`, entra con el token.
- Conector en Claude: Settings → Connectors → Add custom connector, con la URL
  `https://notas.<tu-subdominio>.workers.dev/mcp/<AUTH_TOKEN>`.
  La URL contiene el token: no la compartas.

## Apariencia
En **Configuración** → **Apariencia** puedes elegir el tema (Automático, Claro, Oscuro, Papel o Medianoche) y la tipografía: Sistema, Open Sans, Inter, Lora, Clásica, Monoespaciada o Redondeada. Se guardan en el navegador, así que cada dispositivo puede tener los suyos.

Open Sans, Inter y Lora se cargan desde Google Fonts solo cuando hacen falta; las demás son fuentes del sistema y funcionan sin conexión. Si Google Fonts no está disponible, se usa la fuente de respaldo del sistema.

## Suscribirse al calendario
En la web, abre **Configuración** en el menú lateral y copia la URL en la tarjeta
**Calendario** (`https://notas.<tu-subdominio>.workers.dev/calendario/<AUTH_TOKEN>.ics`).

- **Google Calendar** (desde el computador): Otros calendarios → **+** → *Desde URL* → pega la URL.
  Google refresca los calendarios suscritos cada varias horas; no respeta el intervalo de 15 minutos.
- **Apple Calendar**: Archivo → *Nueva suscripción a calendario* (Mac), o Ajustes → Calendario → Cuentas → *Agregar calendario suscrito* (iPhone). También sirve el botón *Abrir en app de calendario* (`webcal://`).

El feed muestra las tareas **abiertas (pendientes o en progreso) con recordatorio** como eventos de 15 minutos con alarma a la hora exacta. Al completar o borrar una tarea, desaparece en el siguiente refresco. La URL contiene el token: no la compartas.

## Notificaciones con sonido (PWA + Web Push)
Cuando vence el recordatorio de una tarea abierta (pendiente o en progreso), llega una notificación push (con el sonido de notificaciones del sistema) a cada dispositivo donde la activaste. Un Cron Trigger revisa cada minuto, así que el aviso puede llegar hasta ~1 minuto tarde. Cada recordatorio avisa una sola vez; si lo reprogramas o reabres la tarea, vuelve a avisar.

También se avisa cuando se **crea** una tarea desde otro dispositivo o desde Claude (no al dispositivo que la creó). Si tienes la app abierta y visible, la lista se actualiza sola y aparece un aviso; si no, llega una notificación. Además la lista se recarga al volver a la pestaña. Las ediciones no avisan.

### Generar las claves VAPID
```bash
node scripts/generate-vapid.mjs mailto:tu@correo
```
El script imprime `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` y `VAPID_SUBJECT`. Cópialas en `.dev.vars` para desarrollo y súbelas con `npx wrangler secret put <NOMBRE>` para producción. Guarda la privada en un lugar seguro: si cambias las claves, hay que reactivar las notificaciones en cada dispositivo.

### Activarlas
- **Computador (Chrome, Edge, Firefox, Safari):** abre la web, menú lateral → **Configuración** → tarjeta **Notificaciones** → *Activar notificaciones* y acepta el permiso. Con *Enviar prueba* confirmas que llegan. Opcional: instala la app (ícono de instalar en la barra de direcciones).
- **Android (Chrome):** igual que en el computador. Conviene instalarla (menú ⋮ → *Instalar app*).
- **iPhone/iPad (iOS 16.4+):** en Safari, Compartir → **Agregar a pantalla de inicio**. Abre *Notas* desde ese ícono, inicia sesión otra vez (la app instalada no comparte la sesión de Safari) y activa las notificaciones ahí.

Si el estado dice *bloqueadas*, permite las notificaciones en la configuración del sitio del navegador. Si no suenan, revisa que el sistema no esté en silencio o en *No molestar*.
