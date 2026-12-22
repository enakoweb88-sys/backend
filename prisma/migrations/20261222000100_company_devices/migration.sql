-- CreateTable
CREATE TABLE "company_devices" (
    "id" UUID NOT NULL,
    "number" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "serial" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Available',
    "holderId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "company_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_events" (
    "id" SERIAL NOT NULL,
    "deviceId" UUID NOT NULL,
    "actorId" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "company_devices_number_key" ON "company_devices"("number");

-- CreateIndex
CREATE UNIQUE INDEX "company_devices_serial_key" ON "company_devices"("serial");

-- CreateIndex
CREATE INDEX "device_events_deviceId_id_idx" ON "device_events"("deviceId", "id");

-- AddForeignKey
ALTER TABLE "company_devices" ADD CONSTRAINT "company_devices_holderId_fkey" FOREIGN KEY ("holderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_events" ADD CONSTRAINT "device_events_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "company_devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_events" ADD CONSTRAINT "device_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE company_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON company_devices, device_events FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON company_devices, device_events FROM anon; END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON company_devices, device_events FROM authenticated; END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='enako_runtime') THEN
    REVOKE ALL ON company_devices, device_events FROM enako_runtime;
    GRANT SELECT, INSERT, UPDATE ON company_devices TO enako_runtime;
    GRANT SELECT, INSERT ON device_events TO enako_runtime;
    GRANT USAGE ON SEQUENCE company_devices_number_seq, device_events_id_seq TO enako_runtime;
    CREATE POLICY enako_backend_access ON company_devices FOR ALL TO enako_runtime USING (true) WITH CHECK (true);
    CREATE POLICY enako_backend_access ON device_events FOR ALL TO enako_runtime USING (true) WITH CHECK (true);
  END IF;
END $$;
