import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { createClient } from '@supabase/supabase-js';
import { createHash } from 'crypto';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { RolesGuard } from '../../common/roles.guard';
import { AuthService } from '../auth/auth.service';
import { SecureFilesService } from '../files/secure-files.service';
import { PrismaService } from '../prisma/prisma.service';
import { KycController } from './kyc.controller';
import { KycService } from './kyc.service';

jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn() }));

const host = 'https://fixture.supabase.co';
const legacy = host + '/storage/v1/object/public/kyc-documents/folder/synthetic%20document.pdf';
const bytes = Buffer.from('%PDF-1.7 synthetic');
const principal = (role: string) => ({ sub: 'fixture-actor', email: 'fixture@example.invalid', role });

function fixture(reference = '/api/v1/files/private/fixture-file', scope = 'kyc', parentId = 'parent') {
  const row = { id: 'fixture-file', ownerId: null, scope, parentId, scanStatus: 'CLEAN', expiresAt: null,
    data: bytes, sha256: createHash('sha256').update(bytes).digest('hex'), mimeType: 'application/pdf', fileName: 'fixture.pdf' };
  const findUnique = jest.fn(async ({ where }) =>
    where.id === row.id && (!where.scope || where.scope === row.scope) &&
    (!where.parentId || where.parentId === row.parentId) && where.NOT?.scope !== row.scope ? row : null);
  const findDocument = jest.fn(async (submission, id) => submission === 'parent' && id === 'document'
    ? { fileUrl: reference, fileName: row.fileName } : null);
  const fixtureSettings: Record<string, string> = { SUPABASE_URL: host, SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' };
  const config = { get: (key: string) => fixtureSettings[key] } as unknown as ConfigService;
  const files = new SecureFilesService({ secureFile: { findUnique } } as unknown as PrismaService, config);
  const read = jest.spyOn(files, 'read');
  const controller = new KycController({ findDocument } as unknown as KycService, config, files);
  const headers = new Map();
  const send = jest.fn();
  const response = { setHeader: (name: string, value: string) => headers.set(name, value), send } as unknown as Response;
  return { controller, response, headers, send, findDocument, read, files };
}

describe('OS KYC authenticated document broker', () => {
  it.each(['CEO', 'MANAGER'])('binds the real %s principal and returns current SecureFile bytes', async role => {
    const f = fixture(), user = principal(role);
    await f.controller.documentFile('parent', 'document', user, f.response);
    expect(f.read).toHaveBeenCalledWith('fixture-file', user, { scope: 'kyc', parentId: 'parent' });
    expect(f.send).toHaveBeenCalledWith(bytes);
    expect(f.headers.get('Cache-Control')).toBe('private, no-store');
    expect(f.headers.get('Content-Disposition')).toMatch(/^attachment/);
    expect(f.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(f.headers.get('Content-Security-Policy')).toContain('sandbox');
    await expect(f.files.read('fixture-file', user)).rejects.toMatchObject({ status: 404 });
  });

  it('rejects an unauthenticated request before token validation and checks route roles', async () => {
    const { controller } = fixture();
    const request = { headers: {}, user: principal('EMPLOYEE') };
    const context = {
      getHandler: () => controller.documentFile,
      getClass: () => KycController,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    const validateAccessToken = jest.fn();
    const guard = new JwtAuthGuard({ validateAccessToken } as unknown as AuthService);
    await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 401 });
    expect(validateAccessToken).not.toHaveBeenCalled();
    expect(new RolesGuard(new Reflector()).canActivate(context)).toBe(false);
  });

  it.each([principal('EMPLOYEE'), { ...principal('MANAGER'), cashLevel: 'administrator' }])('denies unrelated principals before lookup', async user => {
    const f = fixture();
    await expect(f.controller.documentFile('parent', 'document', user, f.response)).rejects.toMatchObject({ status: 403 });
    expect(f.findDocument).not.toHaveBeenCalled();
  });

  it.each([['kyc', 'different-parent'], ['donation', 'parent']])('rejects mismatched byte file binding (%s, %s)', async (scope, parent) => {
    const f = fixture(undefined, scope, parent);
    await expect(f.controller.documentFile('parent', 'document', principal('CEO'), f.response)).rejects.toMatchObject({ status: 404 });
  });

  it.each([['wrong-parent', 'document'], ['parent', 'missing']])('rejects incorrect submission and missing documents', async (parent, id) => {
    const f = fixture();
    await expect(f.controller.documentFile(parent, id, principal('CEO'), f.response)).rejects.toMatchObject({ status: 404 });
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each([
    legacy.replace('fixture.supabase.co', 'external.example.invalid'),
    legacy.replace('kyc-documents', 'outreach'),
    legacy.replace('folder/', 'folder/%2e%2e/'),
    legacy.replace('folder/', 'folder%2fother/'),
    legacy + '?token=synthetic',
  ])('denies unsupported Storage references without contacting Storage', async reference => {
    const f = fixture(reference);
    await expect(f.controller.documentFile('parent', 'document', principal('CEO'), f.response)).rejects.toMatchObject({ status: 404 });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('uses the configured client download operation for a legacy reference in a private bucket', async () => {
    const download = jest.fn().mockResolvedValue({ data: new Blob([bytes]), error: null });
    const from = jest.fn().mockReturnValue({ download });
    (createClient as jest.Mock).mockReturnValue({ storage: { from } });
    const f = fixture(legacy);
    await f.controller.documentFile('parent', 'document', principal('MANAGER'), f.response);
    expect(createClient).toHaveBeenCalledWith(host, 'synthetic-key', { auth: { persistSession: false } });
    expect(from).toHaveBeenCalledWith('kyc-documents');
    expect(download).toHaveBeenCalledWith('folder/synthetic document.pdf');
    expect(f.headers.get('Content-Type')).toBe('application/pdf');
    expect(f.headers.get('Cache-Control')).toBe('private, no-store');
    expect(f.send).toHaveBeenCalledWith(bytes);
  });
});
