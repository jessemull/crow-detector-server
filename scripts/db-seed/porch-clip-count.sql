-- Apply once against the API database before serving the porch visit total.
-- The ECS image deploy does not run this file, and TypeORM synchronize stays off.
-- Seed the starting total with scripts/db-seed/seed-porch-clip-count.ts after this.

CREATE TABLE IF NOT EXISTS porch_clip_total (
  id integer PRIMARY KEY,
  total integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS porch_clip_seen (
  "objectKey" varchar PRIMARY KEY,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
