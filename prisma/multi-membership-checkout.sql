-- Preserve all existing debits; allow multiple packages to fund one court slot.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS "membership_session_debits_detailId_membershipUserId_key"
  ON membership_session_debits ("detailId", "membershipUserId");
ALTER TABLE membership_session_debits DROP CONSTRAINT IF EXISTS "membership_session_debits_detailId_key";
DROP INDEX IF EXISTS "membership_session_debits_detailId_key";
COMMIT;
