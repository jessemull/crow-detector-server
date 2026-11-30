-- Apply once against the API database before serving relay host routes.
-- The ECS image deploy does not run this file, and TypeORM synchronize stays off.
-- Sibling of scripts/db-seed/feeder-video.sql (proof/visit tables).

ALTER TABLE dispense_request
  ADD COLUMN IF NOT EXISTS "relayClaimedAt" timestamptz;

ALTER TABLE dispense_request
  ADD COLUMN IF NOT EXISTS "relayFiredAt" timestamptz;

CREATE INDEX IF NOT EXISTS dispense_request_relay_pending_idx
  ON dispense_request ("relayFiredAt", "createdAt");
