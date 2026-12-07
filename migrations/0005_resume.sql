-- Resumen corto (máx. 200 caracteres) que se muestra en la tarjeta de la lista.
ALTER TABLE tasks ADD COLUMN resume TEXT NOT NULL DEFAULT '';
