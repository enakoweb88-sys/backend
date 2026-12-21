import { ForbiddenException, Injectable, ServiceUnavailableException, SetMetadata } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type CashLevel = 'operator' | 'administrator' | 'ceo' | 'coo' | 'operations' | 'accountant';
export type CashPermission = 'session' | 'records.read' | 'records.create' | 'records.update' | 'clients.read' | 'clients.create' | 'collectors.manage' | 'receipts.send' | 'finance.manage' | 'kyc.manage' | 'otc.read' | 'otc.create' | 'otc.payment.create' | 'otc.verify' | 'otc.correct' | 'otc.close';
export type CashPrincipal = { sub: string; email: string; app: 'cash'; cashLevel: CashLevel; cashSessionId: string };
export const CASH_PERMISSION = 'cash:permission';
const PERMISSIONS: CashPermission[] = ['session', 'records.read', 'records.create', 'records.update', 'clients.read', 'clients.create', 'collectors.manage', 'receipts.send', 'finance.manage', 'kyc.manage', 'otc.read', 'otc.create', 'otc.payment.create', 'otc.verify', 'otc.correct', 'otc.close'];
const LEVELS: CashLevel[] = ['operator', 'administrator', 'ceo', 'coo', 'operations', 'accountant'];
const EXECUTIVES: CashLevel[] = ['administrator', 'ceo'];
const OTC_EXECUTIVES: CashLevel[] = ['administrator', 'ceo', 'coo'];
export const RequireCashPermission = (permission: CashPermission) => SetMetadata(CASH_PERMISSION, permission);

@Injectable()
export class CashAccessPolicy {
  constructor(private readonly config: ConfigService) {}

  grants(): Record<string, CashLevel> {
    const raw = this.config.get<string>('CASH_ACCESS_GRANTS');
    if (!raw) return {};
    try {
      const value = JSON.parse(raw);
      if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length > 1000) throw new Error();
      for (const [key, level] of Object.entries(value)) {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) || !LEVELS.includes(String(level) as CashLevel)) throw new Error();
      }
      return value as Record<string, CashLevel>;
    } catch {
      throw new ServiceUnavailableException('Cash access configuration is invalid');
    }
  }

  resolve(user: Pick<CashPrincipal, 'sub'>): CashLevel | undefined {
    const idGrants = this.grants();
    return Object.prototype.hasOwnProperty.call(idGrants, user.sub) ? idGrants[user.sub] : undefined;
  }

  require(user: Pick<CashPrincipal, 'sub'> | undefined, permission: CashPermission): CashLevel {
    if (!PERMISSIONS.includes(permission)) throw new ForbiddenException('Unknown cash permission');
    const level = user ? this.resolve(user) : undefined;
    if (!level) throw new ForbiddenException('Cash permission required');

    const executiveOnly = ['collectors.manage', 'clients.create', 'receipts.send', 'finance.manage', 'kyc.manage'];
    if (executiveOnly.includes(permission) && !EXECUTIVES.includes(level)) throw new ForbiddenException('Cash permission required');
    if (['otc.correct', 'otc.close'].includes(permission) && !OTC_EXECUTIVES.includes(level)) throw new ForbiddenException('Cash permission required');
    if (['records.create', 'records.update'].includes(permission) && !['operator', ...EXECUTIVES].includes(level)) throw new ForbiddenException('Cash permission required');
    if (permission === 'records.read' && !['operator', ...EXECUTIVES].includes(level)) throw new ForbiddenException('Cash permission required');
    if (permission === 'clients.read' && !['operator', ...EXECUTIVES].includes(level)) throw new ForbiddenException('Cash permission required');
    if (permission === 'otc.create' && !['administrator', 'ceo', 'coo', 'operations'].includes(level)) throw new ForbiddenException('Cash permission required');
    if (permission === 'otc.payment.create' && !['administrator', 'ceo', 'coo', 'operations'].includes(level)) throw new ForbiddenException('Cash permission required');
    if (permission === 'otc.verify' && !['administrator', 'ceo', 'coo', 'accountant'].includes(level)) throw new ForbiddenException('Cash permission required');
    if (permission === 'otc.read' && !['administrator', 'ceo', 'coo', 'operations', 'accountant'].includes(level)) throw new ForbiddenException('Cash permission required');
    return level;
  }

  scope(user: Pick<CashPrincipal, 'sub'>) {
    return EXECUTIVES.includes(this.require(user, 'records.read')) ? { cashUserId: { not: null } } : { cashUserId: user.sub };
  }

  otcScope(user: Pick<CashPrincipal, 'sub'>) {
    const level = this.require(user, 'otc.read');
    return OTC_EXECUTIVES.includes(level) || level === 'accountant' ? {} : { createdById: user.sub };
  }
}
