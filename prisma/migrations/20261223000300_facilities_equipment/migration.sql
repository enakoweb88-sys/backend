ALTER TABLE "company_devices"
  ADD COLUMN "specifications" JSONB NOT NULL DEFAULT '{}',
  ALTER COLUMN "serial" DROP NOT NULL;
