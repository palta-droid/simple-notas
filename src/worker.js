// Notas: app tipo Todoist con contexto Markdown por tarea, API y servidor MCP.
// Bindings: DB (D1), AUTH_TOKEN (secret), TZ (var, ej. "America/Santiago"),
// VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT (secrets, Web Push). ASSETS: public/ (PWA).
import UI_HTML from "./ui.html";
import { sendWebPush, validSubscriptionKeys } from "./webpush.js";

const STATUSES = ["pendiente", "en_progreso", "completada"];
const MCP_PROTOCOL = "2025-06-18";

// ---------- utilidades ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

function getCookie(req, name) {
  const c = req.headers.get("cookie") || "";
  for (const part of c.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

function isAuthed(req, env) {
  if (!env.AUTH_TOKEN) return false;
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7), env.AUTH_TOKEN)) return true;
  return timingSafeEqual(getCookie(req, "notas_token") || "", env.AUTH_TOKEN);
}

// Normaliza fecha de recordatorio a ISO UTC. Acepta null/"" para borrar.
function normDate(v) {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const d = new Date(v);
  if (isNaN(d)) throw new Error(`Fecha inválida: ${v}. Usa ISO 8601, ej. 2026-12-07T09:00:00-03:00`);
  return d.toISOString();
}

function fmtLocal(iso, tz) {
  if (!iso) return null;
  try {
    return new Intl.DateTimeFormat("es-CL", {
      timeZone: tz || "UTC", dateStyle: "medium", timeStyle: "short",
    }).format(new Date(iso));
  } catch { return iso; }
}

// --- iCalendar (RFC 5545) ---
// Escapa texto: \ ; , y saltos de línea.
const icsText = (s) =>
  String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\\;,]/g, (c) => "\\" + c).replace(/\n/g, "\\n");

// ISO UTC → 20261207T120000Z
const icsDate = (iso) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// Pliega una línea a 75 octetos sin partir caracteres UTF-8 (la continuación empieza con espacio).
function icsFold(line) {
  const enc = new TextEncoder();
  const out = [];
  let cur = "", size = 0, max = 75;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > max) { out.push(cur); cur = " "; size = 1; max = 75; }
    cur += ch; size += n;
  }
  out.push(cur);
  return out.join("\r\n");
}

const ICS_PRIORITY = { 1: 1, 2: 3, 3: 5, 4: 9 };

function buildIcs(tasks, origin) {
  const L = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//notas//calendario//ES", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Notas", "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M",
  ];
  for (const t of tasks) {
    const link = `${origin}/?tarea=${t.id}`;
    const summary = (t.project ? `[${t.project}] ` : "") + t.title;
    const head = [...(t.context_head || "")];
    const ctx = head.length > 500 ? head.slice(0, 500).join("").trimEnd() + "…" : head.join("");
    const desc = (ctx ? ctx + "\n\n" : "") + link;
    L.push(
      "BEGIN:VEVENT",
      `UID:tarea-${t.id}@notas`,
      `DTSTAMP:${icsDate(t.updated_at)}`,
      `LAST-MODIFIED:${icsDate(t.updated_at)}`,
      `DTSTART:${icsDate(t.remind_at)}`,
      "DURATION:PT15M",
      `SUMMARY:${icsText(summary)}`,
      `DESCRIPTION:${icsText(desc)}`,
      `URL:${link}`,
      `PRIORITY:${ICS_PRIORITY[t.priority] ?? 0}`,
      "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsText(summary)}`, "TRIGGER:PT0M", "END:VALARM",
      "END:VEVENT",
    );
  }
  L.push("END:VCALENDAR");
  return L.map(icsFold).join("\r\n") + "\r\n";
}

// ---------- capa de datos ----------
// Nombres de etiquetas de la tarea en una sola columna (separador U+001F); parseTags() la convierte en `tags: []`.
const TAGS_COL =
  "(SELECT group_concat(g.name, char(31)) FROM task_tags tt JOIN tags g ON g.id = tt.tag_id WHERE tt.task_id = tasks.id) AS tags_raw";
const LIST_COLS =
  `id, title, resume, project, priority, status, remind_at, due_at, created_at, updated_at, completed_at, length(context) AS context_len, ${TAGS_COL}`;

function parseTags(row) {
  if (!row) return row;
  const raw = row.tags_raw;
  delete row.tags_raw;
  row.tags = raw ? raw.split("\x1f").sort((a, b) => a.localeCompare(b)) : [];
  return row;
}

const TAG_PALETTE = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#3b82f6", "#8b5cf6", "#ec4899", "#78716c", "#06b6d4"];
const MAX_TAGS_PER_TASK = 10;
const MAX_RESUME = 200;

function normTagName(v) {
  const n = String(v ?? "").replace(/[\x00-\x1f]/g, " ").replace(/^#+/, "").replace(/\s+/g, " ").trim();
  if (!n) throw new Error("La etiqueta no puede estar vacía");
  if (n.length > 32) throw new Error("La etiqueta admite hasta 32 caracteres");
  if (n.includes(",")) throw new Error("La etiqueta no puede contener comas");
  return n;
}

function normTagColor(v) {
  const c = String(v ?? "").trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(c)) throw new Error("color debe ser #rrggbb");
  return c;
}

// Acepta un arreglo o un texto separado por comas; quita duplicados sin distinguir mayúsculas.
function normTags(v) {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : v == null ? [] : null;
  if (!list) throw new Error("tags debe ser un arreglo de textos");
  const seen = new Map();
  for (const item of list) {
    if (typeof item === "string" && !item.trim()) continue;
    const n = normTagName(item);
    seen.set(n.toLowerCase(), seen.get(n.toLowerCase()) ?? n);
  }
  if (seen.size > MAX_TAGS_PER_TASK) throw new Error(`Máximo ${MAX_TAGS_PER_TASK} etiquetas por tarea`);
  return [...seen.values()];
}

async function listTasks(env, { query, status = "abiertas", project, tag, priority, remind_before, due_from, due_to, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (status === "abiertas") where.push("status != 'completada'");
  else if (status && status !== "todas") { where.push("status = ?"); args.push(status); }
  if (project) { where.push("project = ? COLLATE NOCASE"); args.push(project); }
  const prio = parseInt(priority);
  if (prio >= 1 && prio <= 4) { where.push("priority = ?"); args.push(prio); }
  if (tag) {
    where.push("id IN (SELECT tt.task_id FROM task_tags tt JOIN tags g ON g.id = tt.tag_id WHERE g.name = ?)");
    args.push(String(tag).replace(/^#+/, "").trim());
  }
  if (query) {
    where.push("(title LIKE ? OR resume LIKE ? OR context LIKE ? OR project LIKE ?)");
    const q = `%${query}%`;
    args.push(q, q, q, q);
  }
  if (remind_before) {
    where.push("remind_at IS NOT NULL AND remind_at <= ?");
    args.push(normDate(remind_before));
  }
  // Rango de vencimiento [due_from, due_to): lo usa la vista calendario de la web (no está en el MCP).
  if (due_from) { where.push("due_at IS NOT NULL AND due_at >= ?"); args.push(normDate(due_from)); }
  if (due_to) { where.push("due_at IS NOT NULL AND due_at < ?"); args.push(normDate(due_to)); }
  const lim = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const sql = `SELECT ${LIST_COLS} FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY status = 'completada', status != 'en_progreso', remind_at IS NULL, remind_at, priority, id DESC LIMIT ${lim}`;
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return results.map(parseTags);
}

async function getTask(env, id) {
  return parseTags(await env.DB.prepare(`SELECT *, ${TAGS_COL} FROM tasks WHERE id = ?`).bind(id).first());
}

// Reemplaza las etiquetas de una tarea. Las que no existen se crean con un color de la paleta.
async function setTaskTags(env, taskId, names) {
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM tags").first();
  const stmts = names.map((name, i) =>
    env.DB.prepare("INSERT OR IGNORE INTO tags (name, color) VALUES (?, ?)").bind(name, TAG_PALETTE[(n + i) % TAG_PALETTE.length]));
  stmts.push(env.DB.prepare("DELETE FROM task_tags WHERE task_id = ?").bind(taskId));
  for (const name of names) {
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO task_tags (task_id, tag_id) SELECT ?, id FROM tags WHERE name = ?").bind(taskId, name));
  }
  await env.DB.batch(stmts);
}

// --- etiquetas (tabla aparte; el color es #rrggbb) ---
async function listTags(env) {
  const { results } = await env.DB.prepare(
    `SELECT g.id, g.name, g.color, COUNT(t.id) AS n FROM tags g
     LEFT JOIN task_tags tt ON tt.tag_id = g.id
     LEFT JOIN tasks t ON t.id = tt.task_id AND t.status != 'completada'
     GROUP BY g.id ORDER BY g.name`
  ).all();
  return results;
}

async function saveTag(env, input) {
  const fields = {};
  if (input.name !== undefined) fields.name = normTagName(input.name);
  if (input.color !== undefined) fields.color = normTagColor(input.color);
  try {
    if (input.id) {
      const keys = Object.keys(fields);
      if (keys.length) {
        const r = await env.DB.prepare(`UPDATE tags SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
          .bind(...keys.map((k) => fields[k]), input.id).run();
        if (!r.meta.changes) throw new Error(`No existe la etiqueta ${input.id}`);
      }
      const row = await env.DB.prepare("SELECT id, name, color FROM tags WHERE id = ?").bind(input.id).first();
      if (!row) throw new Error(`No existe la etiqueta ${input.id}`);
      return row;
    }
    if (!fields.name) throw new Error("Para crear una etiqueta se necesita name");
    if (!fields.color) {
      const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM tags").first();
      fields.color = TAG_PALETTE[n % TAG_PALETTE.length];
    }
    return await env.DB.prepare("INSERT INTO tags (name, color) VALUES (?, ?) RETURNING id, name, color")
      .bind(fields.name, fields.color).first();
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new Error("Ya existe una etiqueta con ese nombre");
    throw e;
  }
}

async function deleteTag(env, id) {
  const [, r] = await env.DB.batch([
    env.DB.prepare("DELETE FROM task_tags WHERE tag_id = ?").bind(id),
    env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(id),
  ]);
  return r.meta.changes > 0;
}

// opts.system = true solo desde el cron: permite escribir notified_at (la API y el MCP nunca lo envían).
async function saveTask(env, input, { system = false } = {}) {
  const fields = {};
  if (input.title !== undefined) {
    const t = String(input.title).trim();
    if (!t) throw new Error("El título no puede estar vacío");
    fields.title = t;
  }
  if (input.project !== undefined) fields.project = String(input.project || "").trim();
  if (input.resume !== undefined) {
    const r = String(input.resume ?? "").replace(/\s+/g, " ").trim();
    if (r.length > MAX_RESUME) throw new Error(`El resumen admite hasta ${MAX_RESUME} caracteres`);
    fields.resume = r;
  }
  if (input.priority !== undefined) {
    const p = parseInt(input.priority);
    if (!(p >= 1 && p <= 4)) throw new Error("priority debe ser 1 (urgente) a 4 (baja)");
    fields.priority = p;
  }
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) throw new Error(`status debe ser: ${STATUSES.join(" | ")}`);
    fields.status = input.status;
  }
  const remind = normDate(input.remind_at);
  if (remind !== undefined) fields.remind_at = remind;
  const due = normDate(input.due_at);
  if (due !== undefined) fields.due_at = due;
  if (input.context !== undefined) fields.context = String(input.context ?? "");
  const tags = input.tags !== undefined ? normTags(input.tags) : undefined;
  const onlyNotified = system && input.notified_at !== undefined && !Object.keys(fields).length;
  if (system && input.notified_at !== undefined) fields.notified_at = input.notified_at;

  const now = new Date().toISOString();
  if (input.id) {
    const current = await getTask(env, input.id);
    if (!current) throw new Error(`No existe la tarea ${input.id}`);
    if (fields.status === "completada" && current.status !== "completada") fields.completed_at = now;
    if (fields.status && fields.status !== "completada") fields.completed_at = null;
    // Reprogramar o reabrir vuelve a habilitar el aviso push.
    const remindChanged = fields.remind_at !== undefined && fields.remind_at !== current.remind_at;
    const reopened = fields.status && fields.status !== "completada" && current.status === "completada";
    if (remindChanged || reopened) fields.notified_at = null;
    // Marcar el aviso como enviado no es una edición: no toca updated_at (ni el DTSTAMP del .ics).
    if (!onlyNotified) fields.updated_at = now;
    const keys = Object.keys(fields);
    await env.DB.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), input.id).run();
    if (tags !== undefined) await setTaskTags(env, input.id, tags);
    return getTask(env, input.id);
  }
  if (!fields.title) throw new Error("Para crear una tarea se necesita title");
  if (fields.status === "completada") fields.completed_at = now;
  const keys = Object.keys(fields);
  const row = await env.DB.prepare(
    `INSERT INTO tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")}) RETURNING id`
  ).bind(...keys.map((k) => fields[k])).first();
  if (tags !== undefined) await setTaskTags(env, row.id, tags);
  return getTask(env, row.id);
}

async function deleteTask(env, id) {
  const [, r] = await env.DB.batch([
    env.DB.prepare("DELETE FROM task_tags WHERE task_id = ?").bind(id),
    env.DB.prepare("DELETE FROM tasks WHERE id = ?").bind(id),
  ]);
  return r.meta.changes > 0;
}

async function listProjects(env) {
  const { results } = await env.DB.prepare(
    "SELECT project, COUNT(*) AS n FROM tasks WHERE project != '' AND status != 'completada' GROUP BY project ORDER BY project"
  ).all();
  return results;
}

// Tareas para el feed .ics: pendientes con recordatorio. Solo trae el inicio del contexto.
async function listCalendarTasks(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, title, project, priority, remind_at, updated_at, substr(context, 1, 501) AS context_head
     FROM tasks WHERE status != 'completada' AND remind_at IS NOT NULL ORDER BY remind_at LIMIT 1000`
  ).all();
  return results;
}

// Recordatorios vencidos que aún no se avisaron por push.
async function listDueReminders(env, nowIso) {
  const { results } = await env.DB.prepare(
    `SELECT id, title, project, remind_at FROM tasks
     WHERE status != 'completada' AND remind_at IS NOT NULL AND remind_at <= ? AND notified_at IS NULL
     ORDER BY remind_at LIMIT 50`
  ).bind(nowIso).all();
  return results;
}

// --- suscripciones push (tabla aparte; no son tareas) ---
async function savePushSubscription(env, { endpoint, keys } = {}, userAgent = "") {
  let u;
  try { u = new URL(endpoint); } catch { throw new Error("endpoint inválido"); }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error("endpoint debe ser https");
  if (!validSubscriptionKeys(keys?.p256dh, keys?.auth)) throw new Error("keys.p256dh / keys.auth inválidas");
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`
  ).bind(u.href, keys.p256dh, keys.auth, String(userAgent).slice(0, 300)).run();
}

async function deletePushSubscription(env, endpoint) {
  const r = await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(String(endpoint || "")).run();
  return r.meta.changes > 0;
}

async function listPushSubscriptions(env) {
  const { results } = await env.DB.prepare("SELECT id, endpoint, p256dh, auth FROM push_subscriptions").all();
  return results;
}

// ---------- MCP ----------
const TOOLS = [
  {
    name: "buscar_tareas",
    description:
      "Lista o busca tareas. Devuelve id, título, resumen, proyecto, prioridad, estado y recordatorio (sin el contexto .md).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Texto a buscar en título, resumen, proyecto o contexto" },
        status: { type: "string", enum: ["abiertas", "pendiente", "en_progreso", "completada", "todas"], description: "Por defecto: abiertas (pendiente + en_progreso)" },
        project: { type: "string" },
        tag: { type: "string", description: "Solo tareas con esta etiqueta" },
        priority: { type: "integer", minimum: 1, maximum: 4, description: "Solo tareas con esta prioridad (1 urgente … 4 baja)" },
        remind_before: { type: "string", description: "ISO 8601. Solo tareas con recordatorio hasta esta fecha (útil para vencidas)" },
        limit: { type: "integer", description: "Máx. 200, por defecto 50" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "guardar_tarea",
    description:
      "Crea una tarea (sin id) o actualiza una existente (con id). Sirve para completar (status=completada), reabrir, cambiar prioridad o poner/quitar recordatorio (que también genera el evento en el calendario .ics y el aviso push). Solo se cambian los campos enviados.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "Omitir para crear" },
        title: { type: "string" },
        resume: { type: ["string", "null"], description: `Resumen corto para la tarjeta (máx. ${MAX_RESUME} caracteres). null o "" para quitarlo` },
        project: { type: "string" },
        tags: { type: "array", items: { type: "string" }, description: "Etiquetas (máx. 10). Reemplaza las actuales; las nuevas se crean solas. [] quita todas" },
        priority: { type: "integer", minimum: 1, maximum: 4, description: "1 urgente … 4 baja (defecto 2)" },
        status: { type: "string", enum: ["pendiente", "en_progreso", "completada"] },
        remind_at: { type: ["string", "null"], description: "ISO 8601 con zona, ej. 2026-12-07T09:00:00-03:00. null para quitar" },
        due_at: { type: ["string", "null"], description: "Fecha de vencimiento (opcional), mismo formato que remind_at. null para quitar" },
        context: { type: "string", description: "Contexto Markdown inicial (opcional al crear)" },
      },
    },
  },
  {
    name: "leer_contexto",
    description: "Devuelve la tarea completa con su contexto Markdown.",
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "escribir_contexto",
    description: "Reemplaza o agrega texto al contexto Markdown de una tarea.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        content: { type: "string", description: "Markdown" },
        mode: { type: "string", enum: ["replace", "append"], description: "Por defecto: append" },
      },
      required: ["id", "content"],
    },
  },
];

function taskLine(t, tz) {
  const parts = [`#${t.id}`, t.status === "completada" ? "[x]" : t.status === "en_progreso" ? "[~]" : "[ ]", t.title];
  if (t.resume) parts.push(`» ${t.resume}`);
  if (t.project) parts.push(`(${t.project})`);
  if (t.tags?.length) parts.push(t.tags.map((g) => `#${g.replace(/ /g, "_")}`).join(" "));
  parts.push(`P${t.priority}`);
  if (t.remind_at) {
    const overdue = t.status !== "completada" && new Date(t.remind_at) < new Date();
    parts.push(`⏰ ${fmtLocal(t.remind_at, tz)}${overdue ? " VENCIDO" : ""}`);
  }
  if (t.due_at) {
    const late = t.status !== "completada" && new Date(t.due_at) < new Date();
    parts.push(`📅 vence ${fmtLocal(t.due_at, tz)}${late ? " ATRASADA" : ""}`);
  }
  if (t.context_len) parts.push("📝");
  return parts.join(" ");
}

function taskFull(t, tz) {
  return [
    taskLine({ ...t, context_len: 0 }, tz),
    `remind_at (UTC): ${t.remind_at || "—"}`,
    `due_at (UTC): ${t.due_at || "—"}`,
    `creada: ${fmtLocal(t.created_at, tz)}`,
    `actualizada: ${fmtLocal(t.updated_at, tz)}`,
    "",
    "--- contexto ---",
    t.context || "(vacío)",
  ].join("\n");
}

async function callTool(env, name, args = {}, ctx) {
  const tz = env.TZ;
  switch (name) {
    case "buscar_tareas": {
      const rows = await listTasks(env, args);
      if (!rows.length) return "Sin tareas que coincidan.";
      return `${rows.length} tarea(s). Hora local ${tz}:\n` + rows.map((r) => taskLine(r, tz)).join("\n");
    }
    case "guardar_tarea": {
      const t = await saveTask(env, args);
      if (!args.id) bg(ctx, notifyNewTask(env, t));
      return (args.id ? "Actualizada: " : "Creada: ") + taskLine({ ...t, context_len: (t.context || "").length }, tz);
    }
    case "leer_contexto": {
      const t = await getTask(env, args.id);
      if (!t) throw new Error(`No existe la tarea ${args.id}`);
      return taskFull(t, tz);
    }
    case "escribir_contexto": {
      const t = await getTask(env, args.id);
      if (!t) throw new Error(`No existe la tarea ${args.id}`);
      const content = String(args.content ?? "");
      const next = (args.mode || "append") === "replace"
        ? content
        : (t.context ? t.context.replace(/\s*$/, "") + "\n\n" : "") + content;
      await saveTask(env, { id: t.id, context: next });
      return `Contexto de #${t.id} guardado (${next.length} caracteres).`;
    }
    default:
      throw Object.assign(new Error(`Herramienta desconocida: ${name}`), { code: -32602 });
  }
}

async function handleMcpMessage(env, msg, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  if (!msg || msg.jsonrpc !== "2.0" || typeof method !== "string") return fail(-32600, "Invalid Request");
  if (isNotification) return null;

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion || MCP_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "notas", version: "1.0.0" },
        instructions:
          "Gestor de tareas personal. Cada tarea tiene un contexto Markdown y un recordatorio opcional. Usa buscar_tareas antes de crear para evitar duplicados.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      try {
        const text = await callTool(env, params?.name, params?.arguments || {}, ctx);
        return reply({ content: [{ type: "text", text }] });
      } catch (e) {
        if (e.code === -32602) return fail(-32602, e.message);
        return reply({ content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
      }
    case "resources/list":
      return reply({ resources: [] });
    case "prompts/list":
      return reply({ prompts: [] });
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

async function handleMcp(req, env, ctx) {
  if (req.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  let body;
  try { body = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMcpMessage(env, m, ctx)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await handleMcpMessage(env, body, ctx);
  return out ? json(out) : new Response(null, { status: 202 });
}

// ---------- notificaciones push ----------
function vapidFromEnv(env) {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: subject } = env;
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

// Envía el payload a todas las suscripciones. Borra las que el servicio push da por muertas (404/410).
async function pushToAll(env, payload, exceptEndpoint = null) {
  const vapid = vapidFromEnv(env);
  if (!vapid) return { sent: 0, removed: 0, failed: 0, error: "Faltan los secrets VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY y VAPID_SUBJECT" };
  const subs = (await listPushSubscriptions(env)).filter((s) => s.endpoint !== exceptEndpoint);
  const body = JSON.stringify(payload);
  const results = await Promise.allSettled(subs.map((s) => sendWebPush(s, body, vapid)));
  const out = { sent: 0, removed: 0, failed: 0 };
  for (let i = 0; i < subs.length; i++) {
    const r = results[i];
    const host = new URL(subs[i].endpoint).host; // el endpoint completo es un secreto: solo se loguea el host
    if (r.status === "fulfilled" && r.value.ok) { out.sent++; continue; }
    if (r.status === "fulfilled" && (r.value.status === 404 || r.value.status === 410)) {
      await deletePushSubscription(env, subs[i].endpoint);
      out.removed++;
      continue;
    }
    out.failed++;
    console.error(`push a ${host} falló: ${r.status === "fulfilled" ? `HTTP ${r.value.status} ${await r.value.text().catch(() => "")}` : r.reason}`);
  }
  return out;
}

// Ejecuta una promesa en segundo plano sin bloquear la respuesta (y sin que un fallo la rompa).
function bg(ctx, p) {
  const safe = p.catch((e) => console.error("tarea en segundo plano falló:", e?.message || e));
  if (ctx?.waitUntil) ctx.waitUntil(safe);
}

// Avisa a los demás dispositivos que hay una tarea nueva: el service worker refresca las ventanas
// abiertas y, si no hay ninguna visible, muestra una notificación.
async function notifyNewTask(env, t, exceptEndpoint = null) {
  if (!vapidFromEnv(env)) return;
  await pushToAll(env, {
    type: "tarea-nueva", id: t.id, title: t.title.slice(0, 200), project: t.project,
    url: `/?tarea=${t.id}`, tag: `nueva-${t.id}`,
  }, exceptEndpoint);
}

// Cron (cada minuto): avisa una vez cada recordatorio vencido.
async function sendDueReminders(env) {
  const now = new Date().toISOString();
  const due = await listDueReminders(env, now);
  for (const t of due) {
    // Se marca antes de enviar: si el envío falla no se repite en bucle cada minuto.
    await saveTask(env, { id: t.id, notified_at: now }, { system: true });
    const r = await pushToAll(env, {
      id: t.id, title: t.title.slice(0, 200), project: t.project, remind_at: t.remind_at,
      url: `/?tarea=${t.id}`, tag: `tarea-${t.id}`,
    });
    console.log(`recordatorio #${t.id}: ${JSON.stringify(r)}`);
  }
  return due.length;
}

// ---------- API REST para la web ----------
async function handleApi(req, env, url, ctx) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "tasks", id?]
  try {
    if (parts[1] === "projects" && req.method === "GET") return json(await listProjects(env));
    if (parts[1] === "tags") {
      const tagId = parts[2] ? parseInt(parts[2]) : null;
      if (!tagId) {
        if (req.method === "GET") return json(await listTags(env));
        if (req.method === "POST") {
          const { name, color } = await req.json();
          return json(await saveTag(env, { name, color }), 201);
        }
      } else {
        if (req.method === "PATCH") {
          const { name, color } = await req.json();
          return json(await saveTag(env, { id: tagId, name, color }));
        }
        if (req.method === "DELETE") return (await deleteTag(env, tagId)) ? json({ ok: true }) : json({ error: "No encontrada" }, 404);
      }
      return json({ error: "Método no permitido" }, 405);
    }
    if (parts[1] === "calendar" && req.method === "GET") {
      const feed = `${url.origin}/calendario/${encodeURIComponent(env.AUTH_TOKEN)}.ics`;
      return json({ url: feed, webcal: feed.replace(/^https?:/, "webcal:") }, 200, { "cache-control": "no-store" });
    }
    if (parts[1] === "push") {
      if (parts[2] === "key" && req.method === "GET") {
        if (!env.VAPID_PUBLIC_KEY) return json({ error: "Push no configurado: falta VAPID_PUBLIC_KEY" }, 503);
        return json({ key: env.VAPID_PUBLIC_KEY });
      }
      if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
      if (parts[2] === "subscribe") {
        await savePushSubscription(env, await req.json(), req.headers.get("user-agent") || "");
        return json({ ok: true }, 201);
      }
      if (parts[2] === "unsubscribe") {
        const { endpoint } = await req.json();
        return json({ ok: await deletePushSubscription(env, endpoint) });
      }
      if (parts[2] === "test") {
        const r = await pushToAll(env, {
          title: "Notificación de prueba", body: "Si ves esto, las notificaciones de Notas funcionan.", url: "/", tag: "prueba",
        });
        return json(r, r.error ? 503 : 200);
      }
      return json({ error: "No encontrado" }, 404);
    }
    if (parts[1] !== "tasks") return json({ error: "No encontrado" }, 404);
    const id = parts[2] ? parseInt(parts[2]) : null;
    if (!id) {
      if (req.method === "GET") {
        const p = Object.fromEntries(url.searchParams);
        return json(await listTasks(env, p));
      }
      if (req.method === "POST") {
        const body = await req.json();
        delete body.id;
        const t = await saveTask(env, body);
        // El dispositivo que creó la tarea no recibe el aviso (la UI manda su endpoint).
        bg(ctx, notifyNewTask(env, t, req.headers.get("x-push-endpoint")));
        return json(t, 201);
      }
    } else {
      if (req.method === "GET") {
        const t = await getTask(env, id);
        return t ? json(t) : json({ error: "No encontrada" }, 404);
      }
      if (req.method === "PATCH") return json(await saveTask(env, { ...(await req.json()), id }));
      if (req.method === "DELETE") return (await deleteTask(env, id)) ? json({ ok: true }) : json({ error: "No encontrada" }, 404);
    }
    return json({ error: "Método no permitido" }, 405);
  } catch (e) {
    return json({ error: e.message }, 400);
  }
}

const LOGIN_HTML = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notas · Entrar</title>
<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icon-192.png"><link rel="icon" href="/icon.svg"><meta name="theme-color" content="#f7f6f3">
<style>body{font-family:system-ui,sans-serif;background:#f6f5f2;display:grid;place-items:center;height:100vh;margin:0}form{background:#fff;padding:28px;border-radius:12px;box-shadow:0 2px 12px #0001;display:grid;gap:12px;width:280px}input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #ccc}button{background:#1f1f1f;color:#fff;border:0;cursor:pointer}p{color:#b00;margin:0;font-size:14px}</style></head>
<body><form method="post" action="/login"><strong>Notas</strong><input type="hidden" name="next" value="__NEXT__"><input type="password" name="token" placeholder="Token de acceso" autofocus required>__ERR__<button>Entrar</button></form></body></html>`;

// Ruta interna segura a la que volver tras el login (evita redirecciones abiertas).
const safeNext = (v) => (typeof v === "string" && /^\/(?![\/\\])[^\x00-\x1f\x7f]*$/.test(v) ? v : "/");
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const loginPage = (next, err = "") =>
  LOGIN_HTML.replace("__NEXT__", escHtml(safeNext(next))).replace("__ERR__", err);

// Con SameSite=Strict, una navegación desde otro sitio (p. ej. el enlace de un evento de calendario)
// llega sin cookie. Se recarga una vez desde el mismo origen para que el navegador la envíe.
const BOUNCE_HTML = `<!doctype html><meta charset="utf-8"><title>Notas</title><script>location.replace(location.href)</script>`;

const SECURITY_HEADERS = {
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;

    // MCP: /mcp/<token> (para conectores sin OAuth) o /mcp con Bearer
    if (path === "/mcp" || path.startsWith("/mcp/")) {
      const pathToken = path.startsWith("/mcp/") ? path.slice(5) : null;
      const ok = pathToken ? timingSafeEqual(pathToken, env.AUTH_TOKEN || "") && !!env.AUTH_TOKEN : isAuthed(req, env);
      if (!ok) return json({ error: "No autorizado" }, 401);
      return handleMcp(req, env, ctx);
    }

    // Calendario: /calendario/<token>.ics (los clientes de calendario no envían headers)
    if (path.startsWith("/calendario/") && path.endsWith(".ics")) {
      let token = "";
      try { token = decodeURIComponent(path.slice(12, -4)); } catch {}
      if (!env.AUTH_TOKEN || !timingSafeEqual(token, env.AUTH_TOKEN)) return new Response("No autorizado", { status: 401 });
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
      const ics = buildIcs(await listCalendarTasks(env), url.origin);
      return new Response(req.method === "HEAD" ? null : ics, {
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          "content-disposition": 'inline; filename="notas.ics"',
          "cache-control": "private, max-age=300",
          ...SECURITY_HEADERS,
        },
      });
    }

    if (path === "/login" && req.method === "POST") {
      const form = await req.formData();
      const token = String(form.get("token") || "");
      const next = safeNext(form.get("next"));
      if (env.AUTH_TOKEN && timingSafeEqual(token, env.AUTH_TOKEN)) {
        return new Response(null, {
          status: 303,
          headers: {
            location: next,
            "set-cookie": `notas_token=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000`,
          },
        });
      }
      return new Response(loginPage(next, "<p>Token incorrecto</p>"), {
        status: 401, headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
      });
    }
    if (path === "/logout") {
      return new Response(null, { status: 303, headers: { location: "/", "set-cookie": "notas_token=; Path=/; Max-Age=0" } });
    }

    if (!isAuthed(req, env)) {
      if (path.startsWith("/api/")) return json({ error: "No autorizado" }, 401);
      if (req.method === "GET" && req.headers.get("sec-fetch-site") === "cross-site") {
        return new Response(BOUNCE_HTML, { headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
      }
      return new Response(loginPage(path + url.search), {
        headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
      });
    }

    if (path.startsWith("/api/")) return handleApi(req, env, url, ctx);
    if (path === "/" || path === "/index.html") {
      return new Response(UI_HTML, { headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
    }
    return new Response("No encontrado", { status: 404 });
  },

  // Cron Trigger "* * * * *" (wrangler.jsonc): envía los recordatorios vencidos.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDueReminders(env));
  },
};
