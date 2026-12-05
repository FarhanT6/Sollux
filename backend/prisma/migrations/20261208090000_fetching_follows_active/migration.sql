-- Fetching is turned off only by deactivating an account (and back on by reactivating it). Accounts left
-- active with fetching off had no way to turn it back on, and read "No website login" with a login saved.
UPDATE "utility_accounts" SET "syncEnabled" = true WHERE "isActive" = true AND "syncEnabled" = false;
