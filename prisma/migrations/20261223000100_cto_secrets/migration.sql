-- CreateTable
CREATE TABLE "cto_secret_groups" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "cto_secret_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cto_secret_access" (
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "codeHash" TEXT,
    "tokenHash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "requestedAt" TIMESTAMPTZ(6) NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "cto_secret_access_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "cto_secret_groups_ownerId_name_key" ON "cto_secret_groups"("ownerId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "cto_secret_access_sessionId_key" ON "cto_secret_access"("sessionId");

-- AddForeignKey
ALTER TABLE "cto_secret_groups" ADD CONSTRAINT "cto_secret_groups_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cto_secret_access" ADD CONSTRAINT "cto_secret_access_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cto_secret_access" ADD CONSTRAINT "cto_secret_access_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;


DO $$ DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['cto_secret_access','cto_secret_groups'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', relation_name);
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', relation_name); END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', relation_name); END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='enako_runtime') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM enako_runtime', relation_name);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO enako_runtime', relation_name);
      EXECUTE format('CREATE POLICY enako_backend_access ON public.%I FOR ALL TO enako_runtime USING (true) WITH CHECK (true)', relation_name);
    END IF;
  END LOOP;
END $$;
