CREATE TABLE public.engineering_records (
  id TEXT PRIMARY KEY,
  section TEXT NOT NULL CHECK (section IN ('systems', 'incidents', 'roadmap', 'integrations')),
  title TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  "ownerId" TEXT REFERENCES public.users(id) ON DELETE SET NULL ON UPDATE CASCADE,
  "targetDate" DATE,
  url TEXT,
  "logsUrl" TEXT,
  "healthUrl" TEXT,
  provider TEXT,
  reference TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "engineering_records_section_updatedAt_id_idx" ON public.engineering_records (section, "updatedAt", id);
CREATE INDEX "engineering_records_section_priority_updatedAt_id_idx" ON public.engineering_records (section, priority, "updatedAt" DESC, id DESC);

CREATE TABLE public.workspace_documents (
  id TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  title TEXT NOT NULL,
  "fileName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  data BYTEA NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "workspace_documents_ownerId_updatedAt_id_idx" ON public.workspace_documents ("ownerId", "updatedAt", id);

CREATE TABLE public.workspace_document_shares (
  "documentId" TEXT NOT NULL REFERENCES public.workspace_documents(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "recipientId" TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY ("documentId", "recipientId")
);
CREATE INDEX "workspace_document_shares_recipientId_documentId_idx" ON public.workspace_document_shares ("recipientId", "documentId");

DO $$
DECLARE relation_name TEXT; browser_role TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['engineering_records', 'workspace_documents', 'workspace_document_shares'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', relation_name);
    FOREACH browser_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = browser_role) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', relation_name, browser_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'enako_runtime') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO enako_runtime', relation_name);
      EXECUTE format('CREATE POLICY enako_backend_access ON public.%I FOR ALL TO enako_runtime USING (true) WITH CHECK (true)', relation_name);
    END IF;
  END LOOP;
END $$;
