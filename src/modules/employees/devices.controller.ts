import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Min } from 'class-validator';
import { CurrentUser, JwtUser } from '../../common/current-user.decorator';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { Roles } from '../../common/roles.decorator';
import { RolesGuard } from '../../common/roles.guard';
import { isCashOnlyAccount } from '../../common/application-boundary';
import { PrismaService } from '../prisma/prisma.service';

class LocationDto {
  @IsString() @Length(1, 120) @Matches(/\S/) location!: string;
}
class RegisterDevice extends LocationDto {
  @IsString() @Length(1, 60) @Matches(/\S/) kind!: string;
  @IsString() @Length(1, 120) @Matches(/\S/) model!: string;
  @IsString() @Length(1, 100) @Matches(/\S/) serial!: string;
}
class DeviceChange extends LocationDto {
  @IsInt() @Min(1) revision!: number;
  @IsIn(['Available', 'Assigned', 'Maintenance', 'Lost', 'Stolen', 'Retired']) status!: string;
  @IsOptional() @IsString() @Length(1, 100) holderId?: string;
  @IsString() @Length(1, 300) @Matches(/\S/) note!: string;
}

const person = { select: { id: true, fullName: true, status: true } };
const details = {
  holder: person,
  events: { orderBy: { id: 'desc' as const }, include: { actor: person } },
};

@Controller('devices')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('CTO')
export class DevicesController {
  constructor(private readonly db: PrismaService) {}

  @Get()
  @Roles('CEO', 'CTO')
  async list(@CurrentUser() actor: JwtUser) {
    const devices = await this.db.companyDevice.findMany({ include: { holder: person }, orderBy: { number: 'desc' } });
    if (actor.role !== 'CTO') return { devices, staff: [] };
    const users = await this.db.user.findMany({
      where: { status: 'ACTIVE' }, orderBy: { fullName: 'asc' },
      select: { id: true, fullName: true, email: true, responsibilities: true },
    });
    const staff = users.filter(u => !isCashOnlyAccount(u.responsibilities))
      .map(({ id, fullName, email }) => ({ id, fullName, email }));
    return { devices, staff };
  }

  @Get(':id')
  @Roles('CEO', 'CTO')
  async profile(@Param('id', ParseUUIDPipe) id: string) {
    const device = await this.db.companyDevice.findUnique({ where: { id }, include: details });
    if (!device) throw new NotFoundException('Device not found');
    return device;
  }

  @Post()
  async register(@Body() dto: RegisterDevice, @CurrentUser() actor: JwtUser) {
    const location = dto.location.trim();
    try {
      return await this.db.companyDevice.create({
        data: {
          kind: dto.kind.trim(), model: dto.model.trim(), serial: dto.serial.trim().toUpperCase(), location,
          events: { create: { actorId: actor.sub, summary: 'Registered at ' + location } },
        }, include: details,
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') throw new ConflictException('Serial already registered. Search the register to reprint its label.');
      throw error;
    }
  }

  @Patch(':id')
  change(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DeviceChange, @CurrentUser() actor: JwtUser) {
    return this.db.$transaction(async tx => {
      const current = await tx.companyDevice.findUnique({ where: { id }, include: { holder: person } });
      if (!current) throw new NotFoundException('Device not found');
      if (current.status === 'Retired') throw new ConflictException('Retired devices are archived');
      const { status, revision } = dto;
      const location = dto.location.trim();
      let holder = ['Lost', 'Stolen'].includes(status) ? current.holder : null;
      if (status === 'Assigned') {
        if (!dto.holderId || !['Available', 'Assigned'].includes(current.status)) {
          throw new BadRequestException('Return the device to available stock before assignment');
        }
        const user = await tx.user.findUnique({ where: { id: dto.holderId }, select: { ...person.select, responsibilities: true } });
        if (!user || user.status !== 'ACTIVE' || isCashOnlyAccount(user.responsibilities)) {
          throw new BadRequestException('Select an active OS employee');
        }
        holder = user;
      }
      const result = await tx.companyDevice.updateMany({
        where: { id, revision },
        data: { status, location, holderId: holder?.id ?? null, revision: { increment: 1 } },
      });
      if (!result.count) throw new ConflictException('Device changed. Reload before saving.');
      const custody = holder ? ' · ' + holder.fullName + ' (' + holder.id + ')' : '';
      await tx.deviceEvent.create({ data: {
        deviceId: id, actorId: actor.sub,
        summary: current.status + ' → ' + status + custody + ' · ' + location + ' · ' + dto.note.trim(),
      } });
      return tx.companyDevice.findUniqueOrThrow({ where: { id }, include: details });
    });
  }
}
