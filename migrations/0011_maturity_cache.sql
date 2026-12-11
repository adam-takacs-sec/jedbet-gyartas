-- Kötésenként és szenzoronként eltárolt érettségi állapot (src/maturity.js maturityInit/Add).
-- Így a kötések listája és az élő nézet nem olvassa újra minden alkalommal a teljes mérési
-- idősort, csak az utolsó feldolgozott mérés utáni újakat. A lezárt kötéseknél ez nulla.
CREATE TABLE IF NOT EXISTS run_sensor_cache (
  run_id INTEGER NOT NULL,
  sensor_id TEXT NOT NULL,
  started_at TEXT NOT NULL,   -- a kötés kezdete, amivel számoltunk (ha változik, újraszámoljuk)
  offset_c REAL NOT NULL,     -- a szenzor eltolása, amivel számoltunk
  last_ts TEXT,               -- az utolsó feldolgozott mérés ideje
  state TEXT NOT NULL,        -- JSON
  PRIMARY KEY (run_id, sensor_id)
) WITHOUT ROWID;
-- Utólag (pufferből) beérkező régi méréseknél ezzel találjuk meg az elavult bejegyzéseket.
CREATE INDEX IF NOT EXISTS idx_run_sensor_cache_sensor ON run_sensor_cache(sensor_id, last_ts);
