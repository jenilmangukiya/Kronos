BEGIN;
-- Refuse ambiguous or orphaned legacy data before changing any rows.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM broker_accounts WHERE broker = 'FYERS'
    GROUP BY user_id HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot migrate FYERS: duplicate FYERS broker accounts exist for a user. Resolve duplicates explicitly and retry.';
  END IF;
  IF EXISTS (SELECT 1 FROM broker_accounts WHERE broker = 'FYERS' AND (client_id IS NULL OR client_id = '' OR api_key IS NULL OR api_key = '')) THEN
    RAISE EXCEPTION 'Cannot migrate FYERS: a provider account has missing client ID or app credentials.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM fyers_expired_request_usage u
    LEFT JOIN broker_accounts b ON b.id = u.broker_account_id AND b.broker = 'FYERS'
    WHERE b.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot migrate FYERS quota: usage rows reference a missing or non-FYERS broker account.';
  END IF;
  IF EXISTS (SELECT 1 FROM strategies s JOIN broker_accounts b ON b.id = s.broker_account_id WHERE b.broker = 'FYERS')
     OR EXISTS (SELECT 1 FROM paper_orders p JOIN broker_accounts b ON b.id = p.broker_account_id WHERE b.broker = 'FYERS')
     OR EXISTS (SELECT 1 FROM paper_positions p JOIN broker_accounts b ON b.id = p.broker_account_id WHERE b.broker = 'FYERS') THEN
    RAISE EXCEPTION 'Cannot migrate FYERS: trading records unexpectedly reference FYERS broker accounts. Resolve references explicitly and retry.';
  END IF;
END $$;

CREATE TYPE "DataProviderType" AS ENUM ('FYERS');

CREATE TABLE "data_provider_accounts" (
  "id" TEXT NOT NULL,
  "provider" "DataProviderType" NOT NULL,
  "client_id" TEXT NOT NULL,
  "api_key" TEXT NOT NULL,
  "access_token" TEXT,
  "token_expires_at" TIMESTAMP(3),
  "user_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "data_provider_accounts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "data_provider_accounts_user_id_provider_key" ON "data_provider_accounts"("user_id", "provider");
ALTER TABLE "data_provider_accounts" ADD CONSTRAINT "data_provider_accounts_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "data_provider_oauth_states" (
  "state" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "data_provider_account_id" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "data_provider_oauth_states_pkey" PRIMARY KEY ("state")
);
CREATE INDEX "data_provider_oauth_states_expires_at_idx" ON "data_provider_oauth_states"("expires_at");

INSERT INTO "data_provider_accounts" ("id", "provider", "client_id", "api_key", "access_token", "token_expires_at", "user_id", "created_at", "updated_at")
SELECT "id", 'FYERS'::"DataProviderType", "client_id", "api_key", "access_token", "token_expires_at", "user_id", "created_at", "updated_at"
FROM "broker_accounts" WHERE "broker" = 'FYERS';

ALTER TABLE "fyers_expired_request_usage" ADD COLUMN "data_provider_account_id" TEXT;
UPDATE "fyers_expired_request_usage" u SET "data_provider_account_id" = u."broker_account_id"
WHERE EXISTS (SELECT 1 FROM "data_provider_accounts" d WHERE d."id" = u."broker_account_id");
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "fyers_expired_request_usage" WHERE "data_provider_account_id" IS NULL) THEN
    RAISE EXCEPTION 'Cannot migrate FYERS quota: an account association could not be copied.';
  END IF;
END $$;
ALTER TABLE "fyers_expired_request_usage" ALTER COLUMN "data_provider_account_id" SET NOT NULL;
DROP INDEX "fyers_expired_request_usage_broker_account_id_trading_date_key";
ALTER TABLE "fyers_expired_request_usage" DROP COLUMN "broker_account_id";
CREATE UNIQUE INDEX "fyers_expired_request_usage_data_provider_account_id_trading_date_key"
  ON "fyers_expired_request_usage"("data_provider_account_id", "trading_date");

DELETE FROM "broker_accounts" WHERE "broker" = 'FYERS';
COMMIT;
