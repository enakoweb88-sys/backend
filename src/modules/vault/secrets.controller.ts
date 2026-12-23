import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Headers, HttpException, NotFoundException, Param, ParseUUIDPipe, Post, Put, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsString, Matches, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { CurrentUser, JwtUser } from '../../common/current-user.decorator';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { Roles } from '../../common/roles.decorator';
import { RolesGuard } from '../../common/roles.guard';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { decryptVault, encryptVault, vaultDigest } from './vault.crypto';
import { VaultCodeDto, VaultPlatformDto } from './vault.dto';

class Entry {
  @IsString() @Matches(/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/) key!: string;
  @IsString() @Matches(/\S/) @MaxLength(80) type!: string;
  @IsString() @MinLength(1) @MaxLength(16384) value!: string;
  @IsString() @MaxLength(2000) explanation!: string;
  @IsString() @MaxLength(4000) instructions!: string;
}
class Version {
  @IsInt() @Min(1) version!: number;
}
class Contents extends Version {
  @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => Entry) entries!: Entry[];
}
const expiry = () => new Date(Date.now() + 300000);
const summary = { id: true, name: true, version: true };

@Controller('secrets')
@Roles('CTO')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SecretsController {
  constructor(private db: PrismaService, private config: ConfigService, private mail: MailService) {}

  private key(user: JwtUser) {
    if (!user.sid || user.role !== 'CTO') throw new ForbiddenException();
    const root = this.config.get<string>('CTO_SECRETS_ENCRYPTION_KEY') || '';
    if (!/^[a-f0-9]{64}$/i.test(root)) throw new ServiceUnavailableException('Secrets encryption is not configured');
    return Buffer.from(vaultDigest(Buffer.from(root, 'hex'), 'cto-secrets:v1:' + user.sub), 'hex');
  }

  private audit(tx: Prisma.TransactionClient, user: JwtUser, action: string, entityId?: string) {
    return tx.auditLog.create({ data: { actorId: user.sub, entity: 'cto_secrets', action, entityId } });
  }

  private digest(user: JwtUser, purpose: string, value: string) {
    return vaultDigest(this.key(user), JSON.stringify([purpose, user.sid, user.email, value]));
  }

  @Post('request-code')
  async request(@CurrentUser() user: JwtUser) {
    const code = randomInt(100000, 1000000).toString();
    const codeHash = this.digest(user, 'code', code);
    const userId = user.sub;
    await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 73))::text`;
      const last = await tx.secretAccess.findUnique({ where: { userId } });
      if (last && Date.now() - last.requestedAt.getTime() < 60000) throw new HttpException('Wait one minute before requesting another code', 429);
      const data = { sessionId: user.sid!, codeHash, attempts: 0, requestedAt: new Date(), expiresAt: expiry(), tokenHash: null };
      await tx.secretAccess.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await this.audit(tx, user, 'SECRETS_CODE_REQUESTED');
    });
    const text = 'Your ENAKO OS Secrets code is ' + code + '. It expires in five minutes. Never share it. If you did not request it, contact security.';
    const sent = await this.mail.sendEmail({ to: user.email, exactRecipient: true, senderType: 'NOREPLY',
      subject: 'ENAKO OS Secrets verification', text, html: '<h2>Unlock Secrets</h2><p>' + text + '</p>', actorId: userId })
      .catch(() => ({ success: false }));
    if (!sent.success) {
      await this.db.secretAccess.updateMany({ where: { userId, codeHash }, data: { codeHash: null } });
      throw new ServiceUnavailableException('Could not email your code. Try again in one minute.');
    }
    return { sent: true };
  }

  @Post('verify')
  @Header('Cache-Control', 'private, no-store')
  async verify(@CurrentUser() user: JwtUser, @Body() dto: VaultCodeDto) {
    const expected = this.digest(user, 'code', dto.code);
    const userId = user.sub;
    const result = await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "userId" FROM cto_secret_access WHERE "userId" = ${userId} FOR UPDATE`;
      const row = await tx.secretAccess.findUnique({ where: { userId } });
      if (!row?.codeHash || row.sessionId !== user.sid || row.expiresAt.getTime() <= Date.now() || row.attempts >= 5) return null;
      if (!timingSafeEqual(Buffer.from(row.codeHash), Buffer.from(expected))) {
        await tx.secretAccess.update({ where: { userId }, data: { attempts: { increment: 1 } } });
        await this.audit(tx, user, 'SECRETS_CODE_REJECTED');
        return null;
      }
      const token = randomBytes(32).toString('hex');
      const expiresAt = expiry();
      await tx.secretAccess.update({ where: { userId }, data: { codeHash: null, tokenHash: this.digest(user, 'token', token), expiresAt } });
      await this.audit(tx, user, 'SECRETS_UNLOCKED');
      return { token, expiresAt };
    });
    if (!result) throw new ForbiddenException('Invalid, expired or already used code.');
    return result;
  }

  @Post('lock')
  async lock(@CurrentUser() user: JwtUser) {
    this.key(user);
    await this.db.secretAccess.updateMany({ where: { userId: user.sub, sessionId: user.sid }, data: { codeHash: null, tokenHash: null } });
    return { locked: true };
  }

  private async unlocked(user: JwtUser, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token || '')) throw new ForbiddenException('Unlock Secrets first');
    const tokenHash = this.digest(user, 'token', token);
    const access = await this.db.secretAccess.findFirst({ where: {
      userId: user.sub, sessionId: user.sid, tokenHash, expiresAt: { gt: new Date() },
    } });
    if (!access) throw new ForbiddenException('Secrets locked. Request another code.');
    return this.key(user);
  }

  @Get('groups')
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: JwtUser, @Headers('x-vault-token') token: string) {
    await this.unlocked(user, token);
    return this.db.secretGroup.findMany({ where: { ownerId: user.sub }, select: summary, orderBy: { name: 'asc' } });
  }

  @Post('groups')
  async create(@CurrentUser() user: JwtUser, @Headers('x-vault-token') token: string, @Body() dto: VaultPlatformDto) {
    const key = await this.unlocked(user, token);
    const id = randomUUID();
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('Enter a group name');
    try {
      return await this.db.$transaction(async tx => {
        const group = await tx.secretGroup.create({ data: { id, name, ownerId: user.sub, ciphertext: encryptVault(key, id, []) }, select: summary });
        await this.audit(tx, user, 'SECRETS_GROUP_CREATED', id);
        return group;
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ConflictException('This group already exists');
      throw e;
    }
  }

  @Get('groups/:id')
  @Header('Cache-Control', 'private, no-store')
  async read(@CurrentUser() user: JwtUser, @Headers('x-vault-token') token: string, @Param('id', ParseUUIDPipe) id: string) {
    const key = await this.unlocked(user, token);
    return this.db.$transaction(async tx => {
      const group = await tx.secretGroup.findFirst({ where: { id, ownerId: user.sub } });
      if (!group) throw new NotFoundException();
      await this.audit(tx, user, 'SECRETS_GROUP_OPENED', id);
      return { id, name: group.name, version: group.version, entries: decryptVault(key, id, group.ciphertext) };
    });
  }

  @Put('groups/:id')
  async save(@CurrentUser() user: JwtUser, @Headers('x-vault-token') token: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: Contents) {
    const key = await this.unlocked(user, token);
    if (dto.entries.some(e => Array.isArray(e)) || new Set(dto.entries.map(e => e.key)).size !== dto.entries.length) {
      throw new BadRequestException('Use a unique key for each credential');
    }
    const ciphertext = encryptVault(key, id, dto.entries);
    return this.db.$transaction(async tx => {
      const saved = await tx.secretGroup.updateMany({ where: { id, ownerId: user.sub, version: dto.version }, data: { ciphertext, version: { increment: 1 } } });
      if (!saved.count) throw new ConflictException('Group changed. Reopen it before saving.');
      await this.audit(tx, user, 'SECRETS_GROUP_SAVED', id);
      return { version: dto.version + 1 };
    });
  }

  @Delete('groups/:id')
  async remove(@CurrentUser() user: JwtUser, @Headers('x-vault-token') token: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: Version) {
    await this.unlocked(user, token);
    return this.db.$transaction(async tx => {
      const deleted = await tx.secretGroup.deleteMany({ where: { id, ownerId: user.sub, version: dto.version } });
      if (!deleted.count) throw new ConflictException('Group changed. Reopen it before deleting.');
      await this.audit(tx, user, 'SECRETS_GROUP_DELETED', id);
      return { deleted: true };
    });
  }
}
