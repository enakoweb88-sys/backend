CREATE TABLE "cash_otc_trades" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "tradeDate" TIMESTAMP(3) NOT NULL,
  "tradeType" TEXT NOT NULL,
  "counterparty" TEXT NOT NULL,
  "asset" TEXT NOT NULL,
  "volume" DECIMAL(24,8) NOT NULL,
  "rateXaf" DECIMAL(20,4) NOT NULL,
  "totalXaf" DECIMAL(22,2) NOT NULL,
  "notes" TEXT,
  "verificationStatus" TEXT NOT NULL DEFAULT 'UNVERIFIED',
  "verifiedById" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "createdById" TEXT NOT NULL,
  "voidedAt" TIMESTAMP(3),
  "voidedById" TEXT,
  "voidReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "cash_otc_trades_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_otc_trades_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "cash_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "cash_otc_trades_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "cash_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "cash_otc_payments" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "tradeId" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "amountXaf" DECIMAL(22,2) NOT NULL,
  "method" TEXT NOT NULL,
  "transactionReference" TEXT,
  "receiptDocumentId" TEXT,
  "paidAt" TIMESTAMP(3) NOT NULL,
  "createdById" TEXT NOT NULL,
  "verificationStatus" TEXT NOT NULL DEFAULT 'UNVERIFIED',
  "verifiedById" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "voidedAt" TIMESTAMP(3),
  "voidedById" TEXT,
  "voidReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cash_otc_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_otc_payments_tradeId_fkey" FOREIGN KEY ("tradeId") REFERENCES "cash_otc_trades"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "cash_otc_payments_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "cash_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "cash_otc_payments_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "cash_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "cash_otc_payments_receiptDocumentId_fkey" FOREIGN KEY ("receiptDocumentId") REFERENCES "cash_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "cash_otc_audit_events" (
  "id" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "before" JSONB,
  "after" JSONB,
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cash_otc_audit_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_otc_audit_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "cash_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "cash_otc_daily_closes" (
  "id" TEXT NOT NULL,
  "businessDate" DATE NOT NULL,
  "totals" JSONB NOT NULL,
  "closedById" TEXT NOT NULL,
  "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "cash_otc_daily_closes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "cash_otc_daily_closes_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "cash_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "cash_otc_trades_reference_key" ON "cash_otc_trades"("reference");
CREATE INDEX "cash_otc_trades_tradeDate_voidedAt_idx" ON "cash_otc_trades"("tradeDate", "voidedAt");
CREATE INDEX "cash_otc_trades_createdById_tradeDate_idx" ON "cash_otc_trades"("createdById", "tradeDate");
CREATE UNIQUE INDEX "cash_otc_payments_reference_key" ON "cash_otc_payments"("reference");
CREATE UNIQUE INDEX "cash_otc_payments_receiptDocumentId_key" ON "cash_otc_payments"("receiptDocumentId");
CREATE INDEX "cash_otc_payments_tradeId_paidAt_idx" ON "cash_otc_payments"("tradeId", "paidAt");
CREATE INDEX "cash_otc_payments_paidAt_voidedAt_idx" ON "cash_otc_payments"("paidAt", "voidedAt");
CREATE INDEX "cash_otc_audit_events_entity_entityId_createdAt_idx" ON "cash_otc_audit_events"("entity", "entityId", "createdAt");
CREATE INDEX "cash_otc_audit_events_actorId_createdAt_idx" ON "cash_otc_audit_events"("actorId", "createdAt");
CREATE UNIQUE INDEX "cash_otc_daily_closes_businessDate_key" ON "cash_otc_daily_closes"("businessDate");
CREATE INDEX "cash_otc_daily_closes_closedAt_idx" ON "cash_otc_daily_closes"("closedAt");
DO $$ DECLARE table_name text; browser_role text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['cash_otc_trades','cash_otc_payments','cash_otc_audit_events','cash_otc_daily_closes'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', table_name);
    FOREACH browser_role IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = browser_role) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', table_name, browser_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'enako_runtime') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO enako_runtime', table_name);
      EXECUTE format('CREATE POLICY enako_backend_access ON public.%I FOR ALL TO enako_runtime USING (true) WITH CHECK (true)', table_name);
    END IF;
  END LOOP;
END $$;
