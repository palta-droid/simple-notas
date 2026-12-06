-- Fecha de vencimiento opcional (ISO 8601 en UTC). created_at ya existe desde 0001 y no se puede modificar.
ALTER TABLE tasks ADD COLUMN due_at TEXT;
