import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtUser } from '../../common/current-user.decorator';
import { CreateSubscriptionDto, UpdateSubscriptionDto } from '../../common/dtos';
import { SecureFilesService } from '../files/secure-files.service';

@Injectable()
export class SubscriptionsService {
  constructor(private readonly prisma: PrismaService, private readonly files: SecureFilesService) {}

  async list(user: JwtUser) {
    const canReadReceipts = ['CEO', 'MANAGER'].includes(user.role);
    const subscriptions = await this.prisma.subscription.findMany({
      where: canReadReceipts ? undefined : { addedById: user.sub },
      orderBy: { createdAt: 'desc' },
      include: { addedBy: { select: { fullName: true } } }
    });
    return canReadReceipts ? subscriptions : subscriptions.map(({ receiptUrl, ...sub }) => sub);
  }

  async create(dto: CreateSubscriptionDto, user: JwtUser, receipt?: Express.Multer.File) {
    const file = receipt ? await this.files.prepare(receipt, 'subscription', user.sub, true) : undefined;
    const sub = await this.prisma.$transaction(async tx => {
      const created = await tx.subscription.create({
        data: {
          name: dto.name,
          cost: dto.cost,
          currency: dto.currency || 'USD',
          costInXaf: dto.costInXaf,
          exchangeRate: dto.exchangeRate,
          cycle: dto.cycle,
          status: 'Active',
          startDate: new Date(dto.startDate),
          nextBilling: new Date(dto.nextBilling),
          receiptUrl: file && '/api/v1/files/private/' + file.id,
          department: dto.department,
          seats: dto.seats,
          notes: dto.notes,
          addedById: user.sub,
        },
      });
      if (file) await tx.secureFile.create({ data: { ...file, parentId: created.id, expiresAt: null } });
      return created;
    });
    const { receiptUrl, ...details } = sub;
    return ['CEO', 'MANAGER'].includes(user.role) ? sub : details;
  }

  async attachReceipt(id: string, user: JwtUser, receipt: Express.Multer.File) {
    const file = await this.files.prepare(receipt, 'subscription', user.sub, true);
    const receiptUrl = '/api/v1/files/private/' + file.id;
    await this.prisma.$transaction(async tx => {
      const updated = await tx.subscription.updateMany({
        where: { id, OR: [{ receiptUrl: null }, { receiptUrl: '' }] },
        data: { receiptUrl },
      });
      if (!updated.count) {
        const sub = await tx.subscription.findUnique({ where: { id }, select: { id: true } });
        if (!sub) throw new NotFoundException('Subscription not found');
        throw new ConflictException('This subscription already has a receipt');
      }
      await tx.secureFile.create({ data: { ...file, parentId: id, expiresAt: null } });
    });
    return { receiptUrl };
  }

  async update(id: string, dto: UpdateSubscriptionDto) {
    const sub = await this.prisma.subscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundException('Subscription not found');

    return this.prisma.subscription.update({
      where: { id },
      data: {
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.cost !== undefined ? { cost: dto.cost } : {}),
        ...(dto.cycle ? { cycle: dto.cycle } : {}),
        ...(dto.startDate ? { startDate: new Date(dto.startDate) } : {}),
        ...(dto.nextBilling ? { nextBilling: new Date(dto.nextBilling) } : {})
      }
    });
  }
}
