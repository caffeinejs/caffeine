-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CARD', 'BANK_TRANSFER');

-- CreateTable
CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "payerSub" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- AlterTable: an order placed before owners were recorded keeps none, and no customer can pay it.
ALTER TABLE "Order" ADD COLUMN "ownerSub" TEXT;

-- CreateTable
CREATE TABLE "idempotency_records" (
    "key" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "owner" TEXT,
    "outcome" BYTEA,
    "ttl" DOUBLE PRECISION,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_orderId_key" ON "Payment"("orderId");

-- CreateIndex
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records"("expires_at");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Dates a completed idempotency record from its commit, as PostgresIdempotencyStore.schema() declares it: a record
-- completed inside a long transaction would otherwise be expired by the time a retry can see it.
CREATE OR REPLACE FUNCTION idempotency_records_visible() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE idempotency_records SET expires_at = clock_timestamp() + NEW.ttl * interval '1 millisecond'
    WHERE key = NEW.key AND outcome IS NOT NULL;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER idempotency_records_visible AFTER UPDATE OF outcome ON idempotency_records
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.outcome IS NOT NULL) EXECUTE FUNCTION idempotency_records_visible();
