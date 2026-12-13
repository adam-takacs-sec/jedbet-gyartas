-- Raklap-részek: egy raklapra több kiforgatásból (több kötésből) is kerülhet panel.
-- A pallets.panel_count a részek összege; a kötésenkénti kiforgatott darabot innen számoljuk.
CREATE TABLE IF NOT EXISTS pallet_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pallet_id INTEGER NOT NULL REFERENCES pallets(id) ON DELETE CASCADE,
  run_id INTEGER REFERENCES curing_runs(id),
  count INTEGER NOT NULL,
  demolded_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_pallet_parts_run ON pallet_parts(run_id);
CREATE INDEX IF NOT EXISTS idx_pallet_parts_pallet ON pallet_parts(pallet_id);
INSERT INTO pallet_parts (pallet_id, run_id, count, demolded_at, created_by)
  SELECT id, run_id, panel_count, demolded_at, created_by FROM pallets
  WHERE id NOT IN (SELECT pallet_id FROM pallet_parts);
