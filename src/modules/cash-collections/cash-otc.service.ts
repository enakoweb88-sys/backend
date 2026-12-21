import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { CashAccessPolicy, CashPrincipal } from './cash-access';
import { CashOtcCorrectionDto, CashOtcPaymentDto, CashOtcTradeDto } from './cash-otc.dto';

const decimal = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);
const amount = (value: Prisma.Decimal | number | string) => Number(value);
const MAX_TRADE_XAF = new Prisma.Decimal('99999999999999999999.99');
const reference = (prefix: string, date = new Date()) => `${prefix}-${date.toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 8).toUpperCase()}`;
const startOfBusinessDay = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException('Business date must use YYYY-MM-DD');
  const calendarDate = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== value) throw new BadRequestException('Invalid business date');
  return new Date(calendarDate.getTime() - 60 * 60 * 1000);
};
const endOfBusinessDay = (start: Date) => new Date(start.getTime() + 86_400_000 - 1);
const businessDateFor = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
type CashOtcDb = PrismaService | Prisma.TransactionClient;

@Injectable()
export class CashOtcService {
  constructor(private readonly prisma: PrismaService, private readonly access: CashAccessPolicy) {}

  private scope(user: CashPrincipal) {
    this.access.require(user, 'otc.read');
    return this.access.otcScope(user);
  }

  private audit(tx: Prisma.TransactionClient, user: CashPrincipal, action: string, entity: string, entityId: string, before?: Prisma.InputJsonValue, after?: Prisma.InputJsonValue, reason?: string) {
    return tx.cashOtcAuditEvent.create({ data: { actorId: user.sub, action, entity, entityId, ...(before ? { before } : {}), ...(after ? { after } : {}), ...(reason ? { reason } : {}) } });
  }

  private async lockLedger(tx: Prisma.TransactionClient) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(1613611234, 1)`;
  }

  private async assertBusinessDateOpen(tx: Prisma.TransactionClient, date: Date) {
    const businessDate = new Date(`${businessDateFor(date)}T00:00:00.000Z`);
    const closed = await tx.cashOtcDailyClose.findUnique({ where: { businessDate }, select: { id: true } });
    if (closed) throw new ConflictException('This business date is already closed; new records cannot be backdated into it.');
  }

  private async paymentSummary(trade: any, until?: Date) {
    const payments = (trade.payments || []).filter((payment: any) => !payment.voidedAt && (!until || payment.paidAt <= until));
    const paid = payments.reduce((total: Prisma.Decimal, payment: any) => total.plus(payment.amountXaf), new Prisma.Decimal(0));
    const total = decimal(trade.totalXaf);
    const outstanding = Prisma.Decimal.max(total.minus(paid), new Prisma.Decimal(0));
    return {
      paidXaf: amount(paid),
      outstandingXaf: amount(outstanding),
      settlementStatus: outstanding.isZero() ? 'SETTLED' : paid.isZero() ? 'UNPAID' : 'PARTIALLY_PAID',
      payments: payments.map((payment: any) => ({
        id: payment.id, reference: payment.reference, direction: payment.direction,
        amountXaf: amount(payment.amountXaf), method: payment.method,
        transactionReference: payment.transactionReference, paidAt: payment.paidAt,
        verificationStatus: payment.verificationStatus, verifiedAt: payment.verifiedAt,
        verifiedBy: payment.verifiedBy ? { id: payment.verifiedBy.id, name: payment.verifiedBy.fullName } : null,
        createdBy: payment.createdBy ? { id: payment.createdBy.id, name: payment.createdBy.fullName } : null,
        receiptUrl: payment.receiptDocumentId ? `/api/v1/cash-collections/documents/${payment.receiptDocumentId}` : null,
        voidedAt: payment.voidedAt, voidReason: payment.voidReason,
      })),
    };
  }

  private async output(trade: any, until?: Date) {
    const settlement = await this.paymentSummary(trade, until);
    return {
      id: trade.id, reference: trade.reference, tradeDate: trade.tradeDate,
      tradeType: trade.tradeType, counterparty: trade.counterparty, asset: trade.asset,
      volume: amount(trade.volume), rateXaf: amount(trade.rateXaf), totalXaf: amount(trade.totalXaf),
      notes: trade.notes, verificationStatus: trade.verificationStatus,
      verifiedAt: trade.verifiedAt, verifiedBy: trade.verifiedBy ? { id: trade.verifiedBy.id, name: trade.verifiedBy.fullName } : null,
      createdBy: trade.createdBy ? { id: trade.createdBy.id, name: trade.createdBy.fullName } : null,
      createdAt: trade.createdAt, updatedAt: trade.updatedAt,
      voidedAt: trade.voidedAt, voidReason: trade.voidReason,
      ...settlement,
    };
  }

  private include = {
    createdBy: { select: { id: true, fullName: true } },
    verifiedBy: { select: { id: true, fullName: true } },
    payments: { include: { createdBy: { select: { id: true, fullName: true } }, verifiedBy: { select: { id: true, fullName: true } } }, orderBy: { paidAt: 'asc' as const } },
  };

  async list(query: { date?: string; from?: string; to?: string; search?: string; type?: string; status?: string; page?: string; limit?: string }, user: CashPrincipal) {
    const scope = this.scope(user);
    const where: Prisma.CashOtcTradeWhereInput = { ...scope };
    if (query.date) {
      const start = startOfBusinessDay(query.date);
      where.tradeDate = { gte: start, lte: endOfBusinessDay(start) };
    } else if (query.from || query.to) {
      where.tradeDate = {
        ...(query.from ? { gte: startOfBusinessDay(query.from) } : {}),
        ...(query.to ? { lte: endOfBusinessDay(startOfBusinessDay(query.to)) } : {}),
      };
    }
    if (query.type) {
      if (!['BUY', 'SELL'].includes(query.type)) throw new BadRequestException('Invalid trade type');
      where.tradeType = query.type;
    }
    if (query.search?.trim()) where.OR = [
      { reference: { contains: query.search.trim(), mode: 'insensitive' } },
      { counterparty: { contains: query.search.trim(), mode: 'insensitive' } },
      { asset: { contains: query.search.trim(), mode: 'insensitive' } },
    ];
    where.voidedAt = null;
    const page = Math.max(1, Number(query.page) || 1), limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    if (query.status && !['SETTLED', 'PARTIALLY_PAID', 'UNPAID'].includes(query.status)) throw new BadRequestException('Invalid settlement status');
    if (query.status) {
      const records = await this.prisma.cashOtcTrade.findMany({ where, orderBy: [{ tradeDate: 'desc' }, { createdAt: 'desc' }], include: this.include });
      const filtered: any[] = [];
      for (const record of records) {
        const mapped = await this.output(record);
        if (mapped.settlementStatus === query.status) filtered.push(mapped);
      }
      return { items: filtered.slice((page - 1) * limit, page * limit), total: filtered.length, page, limit, totalPages: Math.ceil(filtered.length / limit) };
    }
    const [items, total] = await Promise.all([
      this.prisma.cashOtcTrade.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: [{ tradeDate: 'desc' }, { createdAt: 'desc' }], include: this.include }),
      this.prisma.cashOtcTrade.count({ where }),
    ]);
    const mapped = await Promise.all(items.map(item => this.output(item)));
    return { items: mapped, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async create(dto: CashOtcTradeDto, user: CashPrincipal, receiptDocumentId?: string) {
    this.access.require(user, 'otc.create');
    const tradeDate = dto.tradeDate ? new Date(dto.tradeDate) : new Date();
    const totalXaf = decimal(dto.volume).mul(dto.rateXaf).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (!totalXaf.isPositive() || totalXaf.gt(MAX_TRADE_XAF)) throw new BadRequestException('Trade value is outside the supported XAF range');
    const firstPayment = decimal(dto.initialPaymentAmount ?? 0);
    if (firstPayment.gt(totalXaf)) throw new BadRequestException('Initial payment cannot exceed the total trade value');
    if (firstPayment.isPositive() && !dto.initialPaymentMethod) throw new BadRequestException('Choose a payment method for the initial payment');
    if (firstPayment.isZero() && receiptDocumentId) throw new BadRequestException('A receipt requires an initial payment');
    const direction = dto.tradeType === 'SELL' ? 'RECEIVED' : 'PAID';
    const initialPaidAt = dto.initialPaymentDate ? new Date(dto.initialPaymentDate) : tradeDate;
    const created = await this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      await this.assertBusinessDateOpen(tx, tradeDate);
      if (firstPayment.isPositive()) await this.assertBusinessDateOpen(tx, initialPaidAt);
      const trade = await tx.cashOtcTrade.create({ data: {
        reference: reference('OTC'), tradeDate, tradeType: dto.tradeType, counterparty: dto.counterparty.trim(),
        asset: dto.asset.trim().toUpperCase(), volume: decimal(dto.volume), rateXaf: decimal(dto.rateXaf), totalXaf,
        notes: dto.notes?.trim() || null, createdById: user.sub,
        ...(firstPayment.isPositive() ? { payments: { create: {
          reference: reference('PAY', initialPaidAt), direction,
          amountXaf: firstPayment, method: dto.initialPaymentMethod!, transactionReference: dto.initialPaymentReference?.trim() || null,
          paidAt: initialPaidAt,
          createdById: user.sub, receiptDocumentId: receiptDocumentId || null,
        } } } : {}),
      }, include: this.include });
      await this.audit(tx, user, 'TRADE_REGISTERED', 'trade', trade.id, undefined, { reference: trade.reference, tradeType: trade.tradeType, counterparty: trade.counterparty, asset: trade.asset, volume: trade.volume.toString(), rateXaf: trade.rateXaf.toString(), totalXaf: trade.totalXaf.toString(), initialPaymentXaf: firstPayment.toString() });
      if (firstPayment.isPositive()) {
        const first = trade.payments[0];
        await this.audit(tx, user, 'PAYMENT_RECORDED', 'payment', first.id, undefined, {
          reference: first.reference, tradeId: trade.id, amountXaf: first.amountXaf.toString(), direction,
          method: first.method, transactionReference: first.transactionReference, paidAt: first.paidAt.toISOString(),
        });
      }
      return trade;
    });
    return this.output(created);
  }

  async addPayment(tradeId: string, dto: CashOtcPaymentDto, user: CashPrincipal, receiptDocumentId?: string) {
    this.access.require(user, 'otc.payment.create');
    const scope = this.scope(user);
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();
    const payment = await this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      await this.assertBusinessDateOpen(tx, paidAt);
      const trade = await tx.cashOtcTrade.findFirst({ where: { id: tradeId, ...scope, voidedAt: null }, include: { payments: true } });
      if (!trade) throw new NotFoundException('Trade not found or not accessible');
      const paid = trade.payments.filter(item => !item.voidedAt).reduce((sum, item) => sum.plus(item.amountXaf), new Prisma.Decimal(0));
      const outstanding = decimal(trade.totalXaf).minus(paid);
      if (outstanding.lte(0)) throw new ConflictException('This trade is already fully settled');
      if (decimal(dto.amountXaf).gt(outstanding)) throw new BadRequestException(`Payment exceeds the outstanding balance of ${outstanding.toFixed(2)} XAF`);
      const created = await tx.cashOtcPayment.create({ data: {
        reference: reference('PAY', paidAt), tradeId, direction: trade.tradeType === 'SELL' ? 'RECEIVED' : 'PAID',
        amountXaf: decimal(dto.amountXaf), method: dto.method, transactionReference: dto.transactionReference?.trim() || null,
        paidAt, createdById: user.sub, receiptDocumentId: receiptDocumentId || null,
      } });
      await this.audit(tx, user, 'PAYMENT_RECORDED', 'payment', created.id, undefined, {
        reference: created.reference, tradeId, amountXaf: created.amountXaf.toString(), direction: created.direction,
        method: created.method, transactionReference: created.transactionReference, paidAt: paidAt.toISOString(),
      });
      return created;
    });
    return payment;
  }

  async correctTrade(id: string, dto: CashOtcCorrectionDto, user: CashPrincipal) {
    this.access.require(user, 'otc.correct');
    const scope = this.scope(user);
    return this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      const current = await tx.cashOtcTrade.findFirst({ where: { id, ...scope, voidedAt: null }, include: { payments: true } });
      if (!current) throw new NotFoundException('Trade not found or already voided');
      await this.assertBusinessDateOpen(tx, current.tradeDate);
      if (dto.tradeDate) await this.assertBusinessDateOpen(tx, new Date(dto.tradeDate));
      const volume = dto.volume === undefined ? current.volume : decimal(dto.volume);
      const rate = dto.rateXaf === undefined ? current.rateXaf : decimal(dto.rateXaf);
      const total = volume.mul(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (!total.isPositive() || total.gt(MAX_TRADE_XAF)) throw new BadRequestException('Corrected trade value is outside the supported XAF range');
      const activePaid = current.payments.filter(payment => !payment.voidedAt).reduce((sum, payment) => sum.plus(payment.amountXaf), new Prisma.Decimal(0));
      if (dto.tradeType && dto.tradeType !== current.tradeType && current.payments.some(payment => !payment.voidedAt)) throw new ConflictException('Void the active payments before changing a trade from BUY to SELL or SELL to BUY.');
      if (total.lt(activePaid)) throw new ConflictException('Corrected trade value cannot be lower than payments already recorded. Void the incorrect payment first.');
      const updated = await tx.cashOtcTrade.update({ where: { id }, data: {
        ...(dto.tradeDate ? { tradeDate: new Date(dto.tradeDate) } : {}), ...(dto.tradeType ? { tradeType: dto.tradeType } : {}),
        ...(dto.counterparty ? { counterparty: dto.counterparty.trim() } : {}), ...(dto.asset ? { asset: dto.asset.trim().toUpperCase() } : {}),
        volume, rateXaf: rate, totalXaf: total, ...(dto.notes !== undefined ? { notes: dto.notes.trim() || null } : {}),
        verificationStatus: 'UNVERIFIED', verifiedAt: null, verifiedById: null,
      } });
      await this.audit(tx, user, 'TRADE_CORRECTED', 'trade', id,
        { tradeDate: current.tradeDate.toISOString(), tradeType: current.tradeType, counterparty: current.counterparty, asset: current.asset, volume: current.volume.toString(), rateXaf: current.rateXaf.toString(), totalXaf: current.totalXaf.toString(), notes: current.notes },
        { tradeDate: updated.tradeDate.toISOString(), tradeType: updated.tradeType, counterparty: updated.counterparty, asset: updated.asset, volume: updated.volume.toString(), rateXaf: updated.rateXaf.toString(), totalXaf: updated.totalXaf.toString(), notes: updated.notes }, dto.reason.trim());
      return this.output(await tx.cashOtcTrade.findUniqueOrThrow({ where: { id }, include: this.include }));
    });
  }

  async voidPayment(id: string, reason: string, user: CashPrincipal) {
    this.access.require(user, 'otc.correct');
    const scope = this.scope(user);
    return this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      const payment = await tx.cashOtcPayment.findFirst({ where: { id, trade: scope }, include: { trade: true } });
      if (!payment) throw new NotFoundException('Payment not found or not accessible');
      if (payment.voidedAt) throw new ConflictException('Payment is already voided');
      await this.assertBusinessDateOpen(tx, payment.paidAt);
      const updated = await tx.cashOtcPayment.update({ where: { id }, data: { voidedAt: new Date(), voidedById: user.sub, voidReason: reason.trim() } });
      await this.audit(tx, user, 'PAYMENT_VOIDED', 'payment', id,
        { reference: payment.reference, tradeId: payment.tradeId, direction: payment.direction, amountXaf: payment.amountXaf.toString(), method: payment.method, transactionReference: payment.transactionReference, paidAt: payment.paidAt.toISOString(), verificationStatus: payment.verificationStatus },
        { voidedAt: updated.voidedAt!.toISOString(), voidReason: updated.voidReason }, reason.trim());
      return { id: updated.id, voidedAt: updated.voidedAt, reason: updated.voidReason };
    });
  }

  async voidTrade(id: string, reason: string, user: CashPrincipal) {
    this.access.require(user, 'otc.correct');
    const scope = this.scope(user);
    return this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      const trade = await tx.cashOtcTrade.findFirst({ where: { id, ...scope, voidedAt: null }, include: { payments: true } });
      if (!trade) throw new NotFoundException('Trade not found or already voided');
      await this.assertBusinessDateOpen(tx, trade.tradeDate);
      if (trade.payments.some(payment => !payment.voidedAt)) throw new ConflictException('Void each recorded payment with its own reason before voiding this trade.');
      const updated = await tx.cashOtcTrade.update({ where: { id }, data: { voidedAt: new Date(), voidedById: user.sub, voidReason: reason.trim() } });
      await this.audit(tx, user, 'TRADE_VOIDED', 'trade', id, { reference: trade.reference, totalXaf: trade.totalXaf.toString() }, { voidedAt: updated.voidedAt!.toISOString() }, reason.trim());
      return { id: updated.id, voidedAt: updated.voidedAt, reason: updated.voidReason };
    });
  }

  async verifyTrade(id: string, user: CashPrincipal) {
    this.access.require(user, 'otc.verify');
    return this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      const current = await tx.cashOtcTrade.findFirst({ where: { id, ...this.scope(user), voidedAt: null } });
      if (!current) throw new NotFoundException('Trade not found');
      if (current.verificationStatus === 'VERIFIED') return current;
      const updated = await tx.cashOtcTrade.update({ where: { id }, data: { verificationStatus: 'VERIFIED', verifiedAt: new Date(), verifiedById: user.sub } });
      await this.audit(tx, user, 'TRADE_VERIFIED', 'trade', id, { verificationStatus: current.verificationStatus }, { verificationStatus: 'VERIFIED' });
      return updated;
    });
  }

  async verifyPayment(id: string, user: CashPrincipal) {
    this.access.require(user, 'otc.verify');
    return this.prisma.$transaction(async tx => {
      await this.lockLedger(tx);
      const current = await tx.cashOtcPayment.findFirst({ where: { id, trade: { ...this.scope(user) }, voidedAt: null } });
      if (!current) throw new NotFoundException('Payment not found');
      if (current.verificationStatus === 'VERIFIED') return current;
      const updated = await tx.cashOtcPayment.update({ where: { id }, data: { verificationStatus: 'VERIFIED', verifiedAt: new Date(), verifiedById: user.sub } });
      await this.audit(tx, user, 'PAYMENT_VERIFIED', 'payment', id, { verificationStatus: current.verificationStatus }, { verificationStatus: 'VERIFIED' });
      return updated;
    });
  }

  async auditTrail(id: string, user: CashPrincipal) {
    const trade = await this.prisma.cashOtcTrade.findFirst({ where: { id, ...this.scope(user) }, select: { id: true } });
    if (!trade) throw new NotFoundException('Trade not found');
    const paymentIds = (await this.prisma.cashOtcPayment.findMany({ where: { tradeId: id }, select: { id: true } })).map(payment => payment.id);
    return this.prisma.cashOtcAuditEvent.findMany({
      where: { OR: [{ entity: 'trade', entityId: id }, { entity: 'payment', entityId: { in: paymentIds } }] },
      orderBy: { createdAt: 'asc' }, include: { actor: { select: { id: true, fullName: true, email: true } } },
    });
  }

  async dashboard(date: string, user: CashPrincipal, db: CashOtcDb = this.prisma) {
    const scope = this.scope(user);
    const start = startOfBusinessDay(date), end = endOfBusinessDay(start);
    const [dailyTrades, openTrades] = await Promise.all([
      db.cashOtcTrade.findMany({ where: { ...scope, tradeDate: { gte: start, lte: end }, voidedAt: null }, include: this.include, orderBy: [{ tradeDate: 'asc' }, { createdAt: 'asc' }] }),
      db.cashOtcTrade.findMany({ where: { ...scope, tradeDate: { lte: end }, voidedAt: null }, include: this.include, orderBy: { tradeDate: 'asc' } }),
    ]);
    const daily = await Promise.all(dailyTrades.map(trade => this.output(trade, end)));
    const bought = dailyTrades.filter(trade => trade.tradeType === 'BUY').reduce((sum, trade) => sum.plus(trade.volume), new Prisma.Decimal(0));
    const sold = dailyTrades.filter(trade => trade.tradeType === 'SELL').reduce((sum, trade) => sum.plus(trade.volume), new Prisma.Decimal(0));
    const dayPayments = await db.cashOtcPayment.findMany({
      where: { paidAt: { gte: start, lte: end }, voidedAt: null, trade: { is: { ...scope, voidedAt: null } } },
      select: { direction: true, amountXaf: true, verificationStatus: true },
    });
    const inflow = dayPayments.filter(payment => payment.direction === 'RECEIVED').reduce((sum, payment) => sum.plus(payment.amountXaf), new Prisma.Decimal(0));
    const outflow = dayPayments.filter(payment => payment.direction === 'PAID').reduce((sum, payment) => sum.plus(payment.amountXaf), new Prisma.Decimal(0));
    const open = await Promise.all(openTrades.map(trade => this.output(trade, end)));
    const unsettledTrades = open.filter(trade => trade.outstandingXaf > 0);
    const receivable = unsettledTrades.filter(trade => trade.tradeType === 'SELL').reduce((sum, trade) => sum + trade.outstandingXaf, 0);
    const payable = unsettledTrades.filter(trade => trade.tradeType === 'BUY').reduce((sum, trade) => sum + trade.outstandingXaf, 0);
    return {
      businessDate: date,
      totalVolumeBought: amount(bought), totalVolumeSold: amount(sold),
      totalInflowXaf: amount(inflow), totalOutflowXaf: amount(outflow),
      outstandingReceivableXaf: receivable, outstandingPayableXaf: payable,
      unsettledTradeCount: unsettledTrades.length,
      unverifiedPaymentCount: dayPayments.filter(payment => payment.verificationStatus !== 'VERIFIED').length,
      trades: daily,
      unsettledTrades,
      lastUpdated: new Date().toISOString(),
    };
  }

  async trend(date: string, user: CashPrincipal) {
    const selectedDayStart = startOfBusinessDay(date);
    const end = endOfBusinessDay(selectedDayStart);
    const start = new Date(selectedDayStart.getTime() - 6 * 86_400_000);
    const trades = await this.prisma.cashOtcTrade.findMany({
      where: { ...this.scope(user), tradeDate: { gte: start, lte: end }, voidedAt: null },
      select: { tradeDate: true, tradeType: true, volume: true }, orderBy: { tradeDate: 'asc' },
    });
    const days = Array.from({ length: 7 }, (_, index) => {
      const dateValue = businessDateFor(new Date(start.getTime() + index * 86_400_000));
      const dayTrades = trades.filter(trade => businessDateFor(trade.tradeDate) === dateValue);
      return {
        date: dateValue,
        bought: amount(dayTrades.filter(trade => trade.tradeType === 'BUY').reduce((sum, trade) => sum.plus(trade.volume), new Prisma.Decimal(0))),
        sold: amount(dayTrades.filter(trade => trade.tradeType === 'SELL').reduce((sum, trade) => sum.plus(trade.volume), new Prisma.Decimal(0))),
      };
    });
    return days;
  }

  async closeDay(date: string, user: CashPrincipal) {
    this.access.require(user, 'otc.close');
    const businessDate = new Date(`${date}T00:00:00.000Z`);
    try {
      return await this.prisma.$transaction(async tx => {
        await this.lockLedger(tx);
        const summary = await this.dashboard(date, user, tx);
        const saved = await tx.cashOtcDailyClose.create({ data: {
          businessDate, closedById: user.sub, totals: {
            businessDate: summary.businessDate, totalVolumeBought: summary.totalVolumeBought, totalVolumeSold: summary.totalVolumeSold,
            totalInflowXaf: summary.totalInflowXaf, totalOutflowXaf: summary.totalOutflowXaf,
            outstandingReceivableXaf: summary.outstandingReceivableXaf, outstandingPayableXaf: summary.outstandingPayableXaf,
            unsettledTradeCount: summary.unsettledTradeCount, unsettledTrades: summary.unsettledTrades,
          },
        } });
        await this.audit(tx, user, 'DAY_CLOSED', 'daily_close', saved.id, undefined, saved.totals as Prisma.InputJsonValue);
        return { ...saved, closedBy: { id: user.sub } };
      });
    } catch (error: any) {
      if (error?.code === 'P2002') throw new ConflictException('This business day has already been closed');
      throw error;
    }
  }

  async listCloses(user: CashPrincipal) {
    this.access.require(user, 'otc.read');
    if (!['administrator', 'ceo', 'coo', 'accountant'].includes(user.cashLevel)) throw new ForbiddenException('Daily close reports are restricted');
    return this.prisma.cashOtcDailyClose.findMany({ orderBy: { businessDate: 'desc' }, take: 60, include: { closedBy: { select: { id: true, fullName: true } } } });
  }
}
