import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UploadedFiles, UseInterceptors, UseGuards } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { Prisma } from '@prisma/client';
import { SecureFilesService, uploadLimits } from '../files/secure-files.service';
import { DeviceChange, RegisterDevice, equipmentData, validateDates } from './device-details';
import { CurrentUser, JwtUser } from '../../common/current-user.decorator';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { Roles } from '../../common/roles.decorator';
import { RolesGuard } from '../../common/roles.guard';
import { isCashOnlyAccount } from '../../common/application-boundary';
import { PrismaService } from '../prisma/prisma.service';
import { assetFields, categoryFor, equipmentTypes } from './equipment-types';

const slots = ['photo', 'receipt', 'handover'];
type Uploads = Record<string, Express.Multer.File[]>;
const documents = FileFieldsInterceptor(slots.map(name => ({ name, maxCount: 1 })), {
  limits: { ...uploadLimits, files: 3, fields: 55, parts: 60 },
});
const person = { select: { id: true, fullName: true, status: true } };
const details = {
  holder: person,
  events: { orderBy: { id: 'desc' as const }, include: { actor: person } },
};

@Controller('devices')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('CTO')
export class DevicesController {
  constructor(private readonly db: PrismaService, private readonly files: SecureFilesService) {}

  private async prepare(uploads: Uploads | undefined, actor: JwtUser) {
    return Promise.all(slots.filter(slot => uploads?.[slot]?.length).map(async slot => {
      const file = await this.files.prepare(uploads![slot][0], 'device:' + slot, actor.sub, true);
      if (slot === 'photo' && !file.mimeType.startsWith('image/')) throw new BadRequestException('Upload an image for the device photo');
      return file;
    }));
  }

  private async employee(tx: Prisma.TransactionClient, id: string) {
    const user = await tx.user.findUnique({ where: { id }, select: { ...person.select, responsibilities: true } });
    if (!user || user.status !== 'ACTIVE' || isCashOnlyAccount(user.responsibilities)) {
      throw new BadRequestException('Select an active OS employee');
    }
    return user;
  }

  private async record(tx: Prisma.TransactionClient, id: string) {
    const device = await tx.companyDevice.findUnique({ where: { id }, include: details });
    if (!device) throw new NotFoundException('Device not found');
    const attachments = await tx.secureFile.findMany({
      where: { parentId: id, scope: { in: slots.map(s => 'device:' + s) } },
      select: { id: true, fileName: true, scope: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return { ...device, attachments, category: categoryFor(device.kind) };
  }

  private async write(fn: (tx: Prisma.TransactionClient) => Promise<string>, uploads: Uploads | undefined, actor: JwtUser) {
    const files = await this.prepare(uploads, actor);
    try {
      return await this.db.$transaction(async tx => {
        const id = await fn(tx);
        for (const file of files) {
          await tx.secureFile.create({ data: { ...file, parentId: id, expiresAt: null }, select: { id: true } });
        }
        if (files.length) await tx.deviceEvent.create({ data: {
          deviceId: id, actorId: actor.sub, summary: 'Attached ' + files.map(f => f.scope.slice(7)).join(', '),
        } });
        return this.record(tx, id);
      }, { timeout: 30000 });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new ConflictException('Serial already registered. Search the register to reprint its label.');
      throw error;
    }
  }

  @Get()
  @Roles('CEO', 'CTO')
  async list(@CurrentUser() actor: JwtUser) {
    const devices = await this.db.companyDevice.findMany({ select: { id: true, number: true, kind: true, brand: true, model: true, serial: true, location: true, status: true, holder: person }, orderBy: { number: 'desc' } });
    if (actor.role !== 'CTO') return { devices, staff: [], equipmentTypes };
    const users = await this.db.user.findMany({
      where: { status: 'ACTIVE' }, orderBy: { fullName: 'asc' },
      select: { id: true, fullName: true, email: true, responsibilities: true },
    });
    const staff = users.filter(u => !isCashOnlyAccount(u.responsibilities))
      .map(({ id, fullName, email }) => ({ id, fullName, email }));
    return { devices, staff, equipmentTypes };
  }

  @Get(':id')
  @Roles('CEO', 'CTO')
  async profile(@Param('id', ParseUUIDPipe) id: string) {
    return this.record(this.db, id);
  }

  @Post()
  @UseInterceptors(documents)
  register(@Body() dto: RegisterDevice, @CurrentUser() actor: JwtUser, @UploadedFiles() uploads?: Uploads) {
    return this.write(async tx => {
      const data = equipmentData(dto);
      const holder = dto.holderId ? await this.employee(tx, dto.holderId) : null;
      if (!holder && (data.assignedOn || data.returnDue)) throw new BadRequestException('Select the employee for this assignment');
      if (holder) data.assignedOn ??= today();
      validateDates(data);
      const custody = holder ? ' · Assigned to ' + holder.fullName + ' (' + holder.id + ')' : '';
      const device = await tx.companyDevice.create({
        data: {
          ...data, ...assetFields(dto.kind, dto.serial, dto.specifications), model: dto.model.trim(),
          holderId: holder?.id, status: holder ? 'Assigned' : 'Available',
          events: { create: { actorId: actor.sub, summary: 'Registered at ' + data.location + custody } },
        }, select: { id: true },
      });
      return device.id;
    }, uploads, actor);
  }

  @Patch(':id')
  @UseInterceptors(documents)
  change(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DeviceChange, @CurrentUser() actor: JwtUser, @UploadedFiles() uploads?: Uploads) {
    return this.write(async tx => {
      const current = await tx.companyDevice.findUnique({ where: { id }, include: { holder: person } });
      if (!current) throw new NotFoundException('Device not found');
      if (current.status === 'Retired') throw new ConflictException('Retired devices are archived');
      const { status, revision } = dto;
      const data = equipmentData(dto);
      let holder = ['Lost', 'Stolen'].includes(status) ? current.holder : null;
      if (status === 'Assigned') {
        if (!dto.holderId || !['Available', 'Assigned'].includes(current.status)) {
          throw new BadRequestException('Return the device to available stock before assignment');
        }
        holder = await this.employee(tx, dto.holderId);
        if (dto.holderId !== current.holderId) {
          data.assignedOn ??= today();
          data.returnDue ??= null;
        }
      }
      if (!holder) data.assignedOn = data.returnDue = null;
      const changes = {
        ...data, model: dto.model?.trim(),
        ...assetFields(dto.kind ?? current.kind, dto.serial === undefined ? current.serial : dto.serial, dto.specifications, current.kind),
        status, holderId: holder?.id ?? null,
      };
      const changed = Object.entries(changes).filter(([key, value]) =>
        value !== undefined && String(value) !== String(current[key as keyof typeof current])).map(([key]) => key);
      const result = await tx.companyDevice.updateMany({
        where: { id, revision }, data: { ...changes, revision: { increment: 1 } },
      });
      if (!result.count) throw new ConflictException('Device changed. Reload before saving.');
      const updated = await tx.companyDevice.findUniqueOrThrow({ where: { id } });
      validateDates(updated);
      const custody = holder ? ' · ' + holder.fullName + ' (' + holder.id + ')' : '';
      const fields = changed.length ? ' · Updated ' + changed.join(', ') : '';
      await tx.deviceEvent.create({ data: {
        deviceId: id, actorId: actor.sub,
        summary: current.status + ' → ' + status + custody + ' · ' + data.location + fields + ' · ' + dto.note.trim(),
      } });
      return id;
    }, uploads, actor);
  }
}

function today() {
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(new Date());
  return new Date(local + 'T00:00:00Z');
}
