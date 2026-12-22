import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { CashAccessPolicy, CashPrincipal } from './cash-access';
import { matchesCashGatewayIdentity } from './cash-gateway-identity';
import { CashMailService } from './cash-mail.service';

const ISSUER = 'enako-cash';
const AUDIENCE = 'enako-cash-dashboard';
const TTL_SECONDS = 15 * 60;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const DUMMY_HASH = bcrypt.hashSync(randomBytes(32).toString('hex'), 12);

@Injectable()
export class CashAuthService {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService, private readonly jwt: JwtService, private readonly policy: CashAccessPolicy, private readonly mail: CashMailService) {}

  onModuleInit() {
    // An unused cash boundary stays disabled; provisioned cash must fail closed.
    if (Object.keys(this.policy.grants()).length) this.secret();
  }

  private secret() {
    const secret = this.config.get<string>('CASH_JWT_SECRET');
    if (!secret || Buffer.byteLength(secret) < 32 || secret === this.config.get<string>('JWT_ACCESS_SECRET') || secret === this.config.get<string>('JWT_REFRESH_SECRET')) {
      throw new ServiceUnavailableException('Cash authentication is not configured');
    }
    return secret;
  }

  private otpDigest(userId: string, code: string) {
    return createHmac('sha256', this.secret()).update(`cash-login-otp:${userId}:${code}`).digest('hex');
  }

  async loginHint(gatewayEmail?: string) {
    const email = gatewayEmail?.trim().toLowerCase();
    if (!email) return {};
    const grants = this.policy.grants();
    const accounts = await this.prisma.cashUser.findMany({
      where: { id: { in: Object.keys(grants) }, status: 'ACTIVE', email: { equals: email, mode: 'insensitive' } },
      select: { id: true }, take: 2,
    });
    return accounts.length === 1 ? { email, cashLevel: grants[accounts[0].id] } : {};
  }

  async requestLoginCode(email: string, gatewayEmail?: string) {
    if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return { success: true };
    const normalized = email.trim().toLowerCase();
    const account = await this.prisma.cashUser.findFirst({ where: { email: { equals: normalized, mode: 'insensitive' }, status: 'ACTIVE' }, select: { id: true, email: true } });
    const level = account && this.policy.resolve({ sub: account.id });
    if (!account || !level || (gatewayEmail && !matchesCashGatewayIdentity(account, gatewayEmail, level))) return { success: true };

    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await this.prisma.$transaction(async tx => {
      await tx.cashOtpChallenge.deleteMany({ where: { cashUserId: account.id } });
      await tx.cashOtpChallenge.create({ data: { cashUserId: account.id, purpose: 'login', codeHash: this.otpDigest(account.id, code), expiresAt } });
      await tx.cashAuditLog.create({ data: { actorId: account.id, action: 'CASH_OTP_REQUESTED', entity: 'cash_session' } });
    });
    try { await this.mail.sendLoginCode(account.email, code); }
    catch (error) {
      await this.prisma.cashOtpChallenge.deleteMany({ where: { cashUserId: account.id } });
      throw error;
    }
    return { success: true };
  }

  async requestPasswordResetCode(email: string, gatewayEmail?: string) {
    if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return { success: true };
    const normalized = email.trim().toLowerCase();
    const account = await this.prisma.cashUser.findFirst({ where: { email: { equals: normalized, mode: 'insensitive' }, status: 'ACTIVE' }, select: { id: true, email: true } });
    const level = account && this.policy.resolve({ sub: account.id });
    if (!account || level !== 'ceo' || (gatewayEmail && !matchesCashGatewayIdentity(account, gatewayEmail, level))) return { success: true };
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    await this.prisma.$transaction(async tx => {
      await tx.cashOtpChallenge.deleteMany({ where: { cashUserId: account.id } });
      await tx.cashOtpChallenge.create({ data: { cashUserId: account.id, purpose: 'password_reset', codeHash: this.otpDigest(account.id, code), expiresAt: new Date(Date.now() + 10 * 60 * 1000) } });
      await tx.cashAuditLog.create({ data: { actorId: account.id, action: 'CASH_PASSWORD_RESET_REQUESTED', entity: 'cash_user' } });
    });
    try { await this.mail.sendPasswordResetCode(account.email, code); }
    catch (error) { await this.prisma.cashOtpChallenge.deleteMany({ where: { cashUserId: account.id, purpose: 'password_reset' } }); throw error; }
    return { success: true };
  }

  async resetPassword(email: string, code: string, newPassword: string, gatewayEmail?: string) {
    if (typeof email !== 'string' || typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof newPassword !== 'string' || Buffer.byteLength(newPassword, 'utf8') > 72 || newPassword.length < 12) throw new UnauthorizedException('Invalid or expired reset code');
    const account = await this.prisma.cashUser.findFirst({ where: { email: { equals: email.trim().toLowerCase(), mode: 'insensitive' }, status: 'ACTIVE' }, select: { id: true, email: true } });
    const level = account && this.policy.resolve({ sub: account.id });
    if (!account || level !== 'ceo' || (gatewayEmail && !matchesCashGatewayIdentity(account, gatewayEmail, level))) throw new UnauthorizedException('Invalid or expired reset code');
    const challenge = await this.prisma.cashOtpChallenge.findFirst({ where: { cashUserId: account.id, purpose: 'password_reset', expiresAt: { gt: new Date() }, attempts: { lt: 5 } }, orderBy: { createdAt: 'desc' } });
    if (!challenge) throw new UnauthorizedException('Invalid or expired reset code');
    const supplied = Buffer.from(this.otpDigest(account.id, code), 'hex'); const expected = Buffer.from(challenge.codeHash, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      await this.prisma.cashOtpChallenge.updateMany({ where: { id: challenge.id, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
      throw new UnauthorizedException('Invalid or expired reset code');
    }
    const passwordHash = await bcrypt.hash(newPassword, 12); const changedAt = new Date();
    const completed = await this.prisma.$transaction(async tx => {
      const removed = await tx.cashOtpChallenge.deleteMany({ where: { id: challenge.id, purpose: 'password_reset', codeHash: challenge.codeHash, attempts: { lt: 5 }, expiresAt: { gt: new Date() } } });
      if (removed.count !== 1) return false;
      await tx.cashUser.update({ where: { id: account.id }, data: { passwordHash, passwordChangedAt: changedAt } });
      await tx.cashSession.updateMany({ where: { cashUserId: account.id, revokedAt: null }, data: { revokedAt: changedAt } });
      await tx.cashAuditLog.create({ data: { actorId: account.id, action: 'CASH_PASSWORD_RESET', entity: 'cash_user', entityId: account.id } });
      return true;
    });
    if (!completed) throw new UnauthorizedException('Invalid or expired reset code');
    return { success: true };
  }

  async verifyLoginCode(email: string, code: string, gatewayEmail?: string) {
    if (typeof email !== 'string' || typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new UnauthorizedException('Invalid or expired sign-in code');
    const account = await this.prisma.cashUser.findFirst({ where: { email: { equals: email.trim().toLowerCase(), mode: 'insensitive' }, status: 'ACTIVE' }, select: { id: true, email: true, fullName: true, terminalId: true, branch: true, passwordChangedAt: true } });
    const level = account && this.policy.resolve({ sub: account.id });
    if (!account || !level || (gatewayEmail && !matchesCashGatewayIdentity(account, gatewayEmail, level))) throw new UnauthorizedException('Invalid or expired sign-in code');
    const challenge = await this.prisma.cashOtpChallenge.findFirst({ where: { cashUserId: account.id, purpose: 'login', expiresAt: { gt: new Date() }, attempts: { lt: 5 } }, orderBy: { createdAt: 'desc' } });
    if (!challenge) throw new UnauthorizedException('Invalid or expired sign-in code');
    const supplied = Buffer.from(this.otpDigest(account.id, code), 'hex');
    const expected = Buffer.from(challenge.codeHash, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      await this.prisma.cashOtpChallenge.updateMany({ where: { id: challenge.id, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
      throw new UnauthorizedException('Invalid or expired sign-in code');
    }

    const sid = randomUUID();
    const accessToken = await this.jwt.signAsync({ sub: account.id, sid, app: 'cash', v: account.passwordChangedAt?.getTime() ?? null }, { secret: this.secret(), algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE, expiresIn: TTL_SECONDS });
    const consumed = await this.prisma.$transaction(async tx => {
      const removed = await tx.cashOtpChallenge.deleteMany({ where: { id: challenge.id, purpose: 'login', codeHash: challenge.codeHash, attempts: { lt: 5 }, expiresAt: { gt: new Date() } } });
      if (removed.count !== 1) return false;
      await tx.cashSession.create({ data: { id: sid, cashUserId: account.id, tokenHash: digest(accessToken), expiresAt: new Date(Date.now() + TTL_SECONDS * 1000) } });
      await tx.cashAuditLog.create({ data: { actorId: account.id, action: 'CASH_OTP_LOGIN', entity: 'cash_session', entityId: sid } });
      return true;
    });
    if (!consumed) throw new UnauthorizedException('Invalid or expired sign-in code');
    return { accessToken, expiresIn: TTL_SECONDS, user: this.profile(account, level) };
  }

  async login(identifier: string, password: string, gatewayEmail?: string) {
    const secret = this.secret();
    if (typeof identifier !== 'string' || identifier.length > 254 || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 72) throw new UnauthorizedException('Invalid cash credentials or access not provisioned');
    const ids = Object.keys(this.policy.grants());
    const candidates = ids.length ? await this.prisma.cashUser.findMany({
      where: { id: { in: ids }, status: 'ACTIVE' },
      select: { id: true, email: true, phone: true, fullName: true, passwordHash: true, passwordChangedAt: true, terminalId: true, branch: true },
    }) : [];
    const normalized = identifier.trim().toLowerCase();
    const matches = candidates.filter(user => {
      let terminal = '';
      terminal = user.terminalId;
      return user.email.toLowerCase() === normalized || (terminal && terminal.toLowerCase() === normalized) || (user.phone && /^\+?[\d\s()-]+$/.test(normalized) && user.phone.replace(/\D/g, '') === normalized.replace(/\D/g, ''));
    });
    const user = matches.length === 1 ? matches[0] : undefined;
    const strongHash = !!user && /^\$2[aby]\$\d{2}\$/.test(user.passwordHash);
    const valid = await bcrypt.compare(password, strongHash ? user!.passwordHash : DUMMY_HASH);
    if (!user || !strongHash || !valid) {
      await this.prisma.cashAuditLog.create({ data: { action: 'CASH_LOGIN_FAILED', entity: 'cash_session' } });
      throw new UnauthorizedException('Invalid cash credentials or access not provisioned');
    }
    const grantedLevel = this.policy.resolve({ sub: user.id });
    if (gatewayEmail && !matchesCashGatewayIdentity(user, gatewayEmail, grantedLevel)) throw new UnauthorizedException('Gateway and application identities must match');
    const cashLevel = this.policy.require({ sub: user.id }, 'session');
    const sid = randomUUID();
    const accessToken = await this.jwt.signAsync({ sub: user.id, sid, app: 'cash', v: user.passwordChangedAt?.getTime() ?? null }, { secret, algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE, expiresIn: TTL_SECONDS });
    await this.prisma.$transaction(async tx => {
      await tx.cashSession.create({ data: { id: sid, cashUserId: user.id, tokenHash: digest(accessToken), expiresAt: new Date(Date.now() + TTL_SECONDS * 1000) } });
      await tx.cashAuditLog.create({ data: { actorId: user.id, action: 'CASH_LOGIN', entity: 'cash_session', entityId: sid } });
    });
    return { accessToken, expiresIn: TTL_SECONDS, user: this.profile(user, cashLevel) };
  }

  private profile(user: { id: string; email: string; fullName: string; branch: string; terminalId: string }, cashLevel: import('./cash-access').CashLevel) {
    return { id: user.id, name: user.fullName, email: user.email, terminalId: user.terminalId, branch: user.branch, cashLevel };
  }

  async authenticate(token: string): Promise<CashPrincipal> {
    const secret = this.secret();
    let claims: { sub: string; sid: string; app: string; v: number | null };
    try { claims = await this.jwt.verifyAsync(token, { secret, algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE }); }
    catch { throw new UnauthorizedException('Invalid or expired cash session'); }
    if (claims.app !== 'cash' || typeof claims.sid !== 'string' || typeof claims.sub !== 'string') throw new UnauthorizedException('Invalid cash session');
    const session = await this.prisma.cashSession.findFirst({ where: { id: claims.sid, cashUserId: claims.sub, revokedAt: null, expiresAt: { gt: new Date() } }, include: { user: true } });
    if (!session || session.tokenHash !== digest(token) || session.user.status !== 'ACTIVE' || claims.v !== (session.user.passwordChangedAt?.getTime() ?? null)) throw new UnauthorizedException('Cash session revoked');
    return { sub: session.user.id, email: session.user.email, app: 'cash', cashLevel: this.policy.require({ sub: session.user.id }, 'session'), cashSessionId: session.id };
  }

  async me(user: CashPrincipal) {
    const account = await this.prisma.cashUser.findUniqueOrThrow({ where: { id: user.sub }, select: { id: true, email: true, fullName: true, branch: true, terminalId: true } });
    return this.profile(account, this.policy.require(user, 'session'));
  }

  async logout(user: CashPrincipal) {
    await this.prisma.$transaction(async tx => {
      await tx.cashSession.updateMany({ where: { id: user.cashSessionId, cashUserId: user.sub, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.cashAuditLog.create({ data: { actorId: user.sub, action: 'CASH_LOGOUT', entity: 'cash_session', entityId: user.cashSessionId } });
    });
    return { success: true };
  }
}
