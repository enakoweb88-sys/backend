CREATE TABLE "cash_otp_challenges" (
  "id" TEXT NOT NULL,
  "cashUserId" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cash_otp_challenges_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_otp_challenges_cashUserId_fkey" FOREIGN KEY ("cashUserId") REFERENCES "cash_users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "cash_otp_challenges_cashUserId_expiresAt_idx" ON "cash_otp_challenges"("cashUserId", "expiresAt");
ALTER TABLE "cash_otp_challenges" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "cash_otp_challenges" FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON TABLE "cash_otp_challenges" FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON TABLE "cash_otp_challenges" FROM authenticated; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'enako_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "cash_otp_challenges" TO enako_runtime;
    CREATE POLICY enako_backend_access ON "cash_otp_challenges" FOR ALL TO enako_runtime USING (true) WITH CHECK (true);
  END IF;
END $$;
