-- Munkák: állapot (érdeklődő → … → kész), forrás/ajánló, ár, következő lépés; felmérés szakaszokkal; befizetések; raklap-foglalás.
ALTER TABLE jobs ADD COLUMN phase TEXT NOT NULL DEFAULT 'erdeklodo';
ALTER TABLE jobs ADD COLUMN source TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN referrer TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN est_length_m REAL;
ALTER TABLE jobs ADD COLUMN price_per_m REAL NOT NULL DEFAULT 30000;
ALTER TABLE jobs ADD COLUMN discount_ft REAL NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN referral_per_m REAL NOT NULL DEFAULT 1000;
ALTER TABLE jobs ADD COLUMN next_step TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN next_date TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN survey_date TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN note TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS job_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  sort INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'kerites',   -- 'kerites' | 'nyilas' (kapu helye, kimarad)
  length_m REAL NOT NULL,
  corner INTEGER NOT NULL DEFAULT 0       -- 1 = sarokkal csatlakozik az előző kerítésszakaszhoz (közös oszlop)
);
CREATE INDEX IF NOT EXISTS idx_job_sections_job ON job_sections(job_id);
CREATE TABLE IF NOT EXISTS job_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  amount REAL NOT NULL,
  kind TEXT NOT NULL,                     -- 'eloleg' | 'reszlet' | 'vegosszeg'
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_job_payments_job ON job_payments(job_id);
ALTER TABLE pallets ADD COLUMN job_id INTEGER REFERENCES jobs(id);
