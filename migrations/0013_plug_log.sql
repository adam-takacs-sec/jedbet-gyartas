-- A fűtő és a ventilátor tényleges kapcsolásai (csak változáskor), a Kötés fül grafikonjához.
CREATE TABLE IF NOT EXISTS plug_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plug TEXT NOT NULL,          -- 'heater' | 'fan'
  on_state INTEGER NOT NULL,   -- 1 = be, 0 = ki
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plug_log_ts ON plug_log(ts);
