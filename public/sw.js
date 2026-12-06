// Service worker de Notas: recibe los push y abre la tarea al hacer clic. No cachea nada.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const fmtHora = (iso) => {
  const d = new Date(iso);
  const hoy = new Date().toDateString() === d.toDateString();
  const hora = d.toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" });
  return hoy ? `hoy ${hora}` : d.toLocaleDateString("es-CL", { day: "numeric", month: "short" }) + " " + hora;
};

// Safari exige mostrar una notificación en cada push; Chrome y Firefox permiten omitirla si hay una ventana visible.
const exigeNotificacion = /iPhone|iPad|iPod/.test(self.navigator.userAgent) ||
  (/Safari/.test(self.navigator.userAgent) && !/Chrome|Chromium|Android|Firefox/.test(self.navigator.userAgent));

// Tarea nueva creada desde otro dispositivo: refresca las ventanas abiertas; sin ventana visible, notifica.
async function tareaNueva(d) {
  const wins = (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
    .filter((w) => new URL(w.url).origin === self.location.origin);
  wins.forEach((w) => w.postMessage({ type: "tarea-nueva", id: d.id, title: d.title }));
  if (wins.some((w) => w.visibilityState === "visible") && !exigeNotificacion) return;
  await self.registration.showNotification("Nueva tarea", {
    body: [d.title, d.project && `# ${d.project}`].filter(Boolean).join(" · "),
    tag: d.tag || "nueva-tarea",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    data: { url: d.url || "/", id: d.id || null },
  });
}

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: e.data && e.data.text() }; }
  if (d.type === "tarea-nueva") return e.waitUntil(tareaNueva(d));
  const body = d.body || [d.project && `# ${d.project}`, d.remind_at && `⏰ ${fmtHora(d.remind_at)}`].filter(Boolean).join(" · ");
  e.waitUntil(self.registration.showNotification(d.title || "Notas", {
    body,
    tag: d.tag || "notas",
    renotify: true,            // vuelve a sonar aunque reemplace una notificación con el mismo tag
    requireInteraction: true,  // queda en pantalla hasta que la cierres
    silent: false,
    vibrate: [200, 100, 200],
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    data: { url: d.url || "/", id: d.id || null },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { url, id } = e.notification.data || {};
  const target = new URL(url || "/", self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (win) {
      await win.focus();
      if (id) win.postMessage({ type: "abrir-tarea", id });
      return;
    }
    await self.clients.openWindow(target);
  })());
});

// Si el navegador rota la suscripción, se vuelve a registrar en el backend.
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil((async () => {
    const opts = e.oldSubscription && e.oldSubscription.options;
    const sub = e.newSubscription || (opts && await self.registration.pushManager.subscribe(opts));
    if (!sub) return;
    await fetch("/api/push/subscribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sub) });
    if (e.oldSubscription) {
      await fetch("/api/push/unsubscribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: e.oldSubscription.endpoint }) });
    }
  })());
});
