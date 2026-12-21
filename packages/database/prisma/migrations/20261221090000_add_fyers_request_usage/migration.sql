CREATE TABLE IF NOT EXISTS "fyers_expired_request_usage" (
    "id" TEXT NOT NULL,
    "broker_account_id" TEXT NOT NULL,
    "trading_date" TEXT NOT NULL,
    "used_count" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fyers_expired_request_usage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "fyers_expired_request_usage_broker_account_id_trading_date_key"
    ON "fyers_expired_request_usage"("broker_account_id", "trading_date");
