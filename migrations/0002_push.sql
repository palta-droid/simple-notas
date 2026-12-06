-- Notificaciones Web Push: suscripciones de navegadores y marca de aviso enviado por tarea.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

ALTER TABLE tasks ADD COLUMN notified_at TEXT;

-- Los recordatorios que ya vencieron antes de esta migración no se notifican de golpe.
UPDATE tasks SET notified_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE remind_at IS NOT NULL AND remind_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now');

CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(status, notified_at, remind_at);
