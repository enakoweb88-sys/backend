import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PermissionPolicy } from '../../common/permissions';
import { RoleName } from '../../enums';
import { PrismaService } from '../prisma/prisma.service';
import { SecurityService } from '../security/security.service';
import { AuthService } from './auth.service';

it('rejects Staff sign-in for a CTO before creating a session', async () => {
  const password = 'test-password';
  const user = {
    id: 'cto',
    status: 'ACTIVE',
    passwordHash: await bcrypt.hash(password, 4),
    role: { name: RoleName.CTO },
  };
  const findUnique = jest.fn().mockResolvedValue(user);
  const createSession = jest.fn();
  const prisma = {
    user: { findUnique },
    $transaction: jest.fn(async work => work({ user: { findUnique }, authSession: { create: createSession } })),
  } as unknown as PrismaService;
  const config = new ConfigService({
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    JWT_ISSUER: 'test',
    JWT_AUDIENCE: 'test',
  });
  const auth = new AuthService(prisma, new JwtService(), config, {} as SecurityService, {} as PermissionPolicy);

  await expect(auth.login({ email: 'cto@example.com', password, role: RoleName.EMPLOYEE }))
    .rejects.toThrow('Choose the workspace assigned to your account');
  expect(createSession).not.toHaveBeenCalled();
});
