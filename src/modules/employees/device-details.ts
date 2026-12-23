import { BadRequestException } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsIP, IsMACAddress, IsOptional, IsString, Length, Matches, MaxLength, Min } from 'class-validator';

function OptionalField() {
  return Transform(({ value }) => typeof value === 'string' ? value.trim() || null : value);
}

class Equipment {
  @IsOptional() @IsString() @MaxLength(8000) specifications?: string;
  @OptionalField() @IsOptional() @IsString() @Length(1, 100) serial?: string | null;
  @IsString() @Length(1, 120) @Matches(/\S/) location!: string;
  @OptionalField() @IsOptional() @IsString() @Length(1, 100) holderId?: string;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) brand?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) colour?: string | null;
  @OptionalField() @IsOptional() @IsIn(["New","Good","Fair","Damaged"]) condition?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) processor?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) ram?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) storage?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) os?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) osVersion?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) hostname?: string | null;
  @OptionalField() @IsOptional() @IsMACAddress() macAddress?: string | null;
  @OptionalField() @IsOptional() @IsIP() ipAddress?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{15}$/) imei?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) printTechnology?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) ports?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) department?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) purchaseDate?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{1,15}$/) priceFcfa?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(120) supplier?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) warrantyExpiry?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) assignedOn?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) returnDue?: string | null;
  @OptionalField() @IsOptional() @IsIn(["Yes","No","Not applicable"]) antivirus?: string | null;
  @OptionalField() @IsOptional() @IsIn(["Enabled","Disabled","Not applicable"]) encryption?: string | null;
  @OptionalField() @IsOptional() @IsIn(["Enabled","Disabled","Not applicable"]) firewall?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) inspectedOn?: string | null;
  @OptionalField() @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) @IsDateString({ strict: true }) nextInspection?: string | null;
  @OptionalField() @IsOptional() @IsString() @MaxLength(2000) observations?: string | null;
}

export class RegisterDevice extends Equipment {
  @IsString() @Length(1, 60) @Matches(/\S/) kind!: string;
  @IsString() @Length(1, 120) @Matches(/\S/) model!: string;
}
export class DeviceChange extends Equipment {
  @Type(() => Number) @IsInt() @Min(1) revision!: number;
  @IsIn(['Available', 'Assigned', 'Maintenance', 'Lost', 'Stolen', 'Retired']) status!: string;
  @IsOptional() @IsString() @Length(1, 60) @Matches(/\S/) kind?: string;
  @IsOptional() @IsString() @Length(1, 120) @Matches(/\S/) model?: string;
  @IsString() @Length(1, 300) @Matches(/\S/) note!: string;
}

const date = (value?: string | null) => value ? new Date(value) : value as null | undefined;
export function equipmentData(dto: RegisterDevice | DeviceChange) {
  return {
    location: dto.location.trim(),
    brand: dto.brand,
    colour: dto.colour,
    condition: dto.condition,
    processor: dto.processor,
    ram: dto.ram,
    storage: dto.storage,
    os: dto.os,
    osVersion: dto.osVersion,
    hostname: dto.hostname,
    macAddress: dto.macAddress,
    ipAddress: dto.ipAddress,
    imei: dto.imei,
    printTechnology: dto.printTechnology,
    ports: dto.ports,
    department: dto.department,
    purchaseDate: date(dto.purchaseDate),
    priceFcfa: dto.priceFcfa,
    supplier: dto.supplier,
    warrantyExpiry: date(dto.warrantyExpiry),
    assignedOn: date(dto.assignedOn),
    returnDue: date(dto.returnDue),
    antivirus: dto.antivirus,
    encryption: dto.encryption,
    firewall: dto.firewall,
    inspectedOn: date(dto.inspectedOn),
    nextInspection: date(dto.nextInspection),
    observations: dto.observations,
  };
}

export function validateDates(data: Pick<ReturnType<typeof equipmentData>, 'purchaseDate' | 'warrantyExpiry' | 'assignedOn' | 'returnDue' | 'inspectedOn' | 'nextInspection'>) {
  for (const [start, end, label] of [
    [data.purchaseDate, data.warrantyExpiry, 'Warranty expiry precedes purchase'],
    [data.assignedOn, data.returnDue, 'Return date precedes assignment'],
    [data.inspectedOn, data.nextInspection, 'Next inspection precedes last inspection'],
  ] as const) {
    if (start && end && end < start) throw new BadRequestException(label);
  }
}
