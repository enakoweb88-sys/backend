import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Module, NotFoundException,
  Param, Post, Put, Query, Res, ServiceUnavailableException, StreamableFile, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { CurrentUser, JwtUser } from '../../common/current-user.decorator';
import { attachmentDisposition, previewMimeType } from '../../common/document-content';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { assertNonExecutableDocument } from '../../common/upload-validation';
import { SecureFilesService } from '../files/secure-files.service';
import { PrismaService } from '../prisma/prisma.service';

const statuses = {
  systems: ['Active', 'Maintenance', 'Retired'],
  incidents: ['Open', 'Investigating', 'Monitoring', 'Resolved'],
  roadmap: ['Planned', 'In progress', 'Blocked', 'Shipped'],
  integrations: ['Unverified', 'Operational', 'Degraded', 'Disconnected'],
};
type Inputs = Record<string, unknown>;
const userSummary = { id: true, fullName: true } as const;
const documentSummary = {
  id: true, ownerId: true, owner: { select: userSummary }, title: true,
  fileName: true, mimeType: true, sizeBytes: true, updatedAt: true,
} satisfies Prisma.WorkspaceDocumentSelect;

function field(value: unknown, length: number, label: string, required = false): string {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > length || value.includes('\0') || (required && !value.trim())) {
    throw new BadRequestException(`Enter ${label} of up to ${length} characters`);
  }
  return value.trim();
}

function httpsLink(value: unknown): string | null {
  const raw = field(value, 2048, 'a link');
  if (!raw) return null;
  try {
    const link = new URL(raw);
    if (link.protocol === 'https:' && !link.username && !link.password) return link.href;
  } catch { /* Use the validation message below. */ }
  throw new BadRequestException('Links must use HTTPS');
}

function requireEngineering(user: JwtUser) {
  if (!['CTO', 'CEO'].includes(user.role)) throw new ForbiddenException();
}

function requireSection(section: string): keyof typeof statuses {
  if (!Object.prototype.hasOwnProperty.call(statuses, section)) throw new NotFoundException();
  return section as keyof typeof statuses;
}

function visibleDocuments(user: JwtUser): Prisma.WorkspaceDocumentWhereInput {
  return { OR: [{ ownerId: user.sub }, { shares: { some: { recipientId: user.sub } } }] };
}

function pageOffset(page?: string) {
  if (!page) return 0;
  if (!/^\d{1,6}$/.test(page)) throw new BadRequestException('Invalid page');
  return Number(page) * 30;
}

@Controller('engineering')
@UseGuards(JwtAuthGuard)
class EngineeringController {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  @Get('people')
  people(@CurrentUser() user: JwtUser, @Query('q') query?: string) {
    requireEngineering(user);
    return findPeople(this.prisma, query);
  }

  @Get(':section')
  list(@CurrentUser() user: JwtUser, @Param('section') section: string, @Query('q') q?: string, @Query('page') page?: string) {
    requireEngineering(user);
    const search = field(q, 160, 'a search term');
    return this.prisma.engineeringRecord.findMany({
      where: { section: requireSection(section), ...(search ? { title: { contains: search, mode: 'insensitive' } } : {}) },
      include: { owner: { select: userSummary } },
      orderBy: section === 'roadmap' || section === 'incidents'
        ? [{ priority: 'asc' }, { updatedAt: 'desc' }, { id: 'desc' }]
        : [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: 31, skip: pageOffset(page),
    });
  }

  @Post(':section')
  async create(@CurrentUser() user: JwtUser, @Param('section') section: string, @Body() body: Inputs) {
    requireEngineering(user);
    return this.prisma.engineeringRecord.create({ data: { section, ...await this.recordInput(requireSection(section), body) } });
  }

  @Put(':section/:id')
  async edit(@CurrentUser() user: JwtUser, @Param('section') section: string, @Param('id') id: string, @Body() body: Inputs) {
    requireEngineering(user);
    const updated = await this.prisma.engineeringRecord.updateMany({
      where: { id, section }, data: await this.recordInput(requireSection(section), body),
    });
    if (!updated.count) throw new NotFoundException();
    return { saved: true };
  }

  @Delete(':section/:id')
  async remove(@CurrentUser() user: JwtUser, @Param('section') section: string, @Param('id') id: string) {
    requireEngineering(user);
    const removed = await this.prisma.engineeringRecord.deleteMany({ where: { id, section: requireSection(section) } });
    if (!removed.count) throw new NotFoundException();
    return { removed: true };
  }

  @Get('systems/:id/deployments')
  async deployments(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    requireEngineering(user);
    const service = await this.prisma.engineeringRecord.findFirst({ where: { id, section: 'systems' }, select: { reference: true, provider: true } });
    if (!service) throw new NotFoundException();
    const key = this.config.get<string>('ENGINEERING_RENDER_API_KEY');
    const allowedServices = this.config.get<string>('ENGINEERING_RENDER_SERVICE_IDS', '').split(',').map(value => value.trim());
    if (service.provider?.toLowerCase() !== 'render' || !service.reference || !/^srv-[a-z0-9]+$/.test(service.reference)
      || !key || !allowedServices.includes(service.reference)) {
      throw new ServiceUnavailableException('Live Render status is unavailable for this service');
    }
    async function getDeployments(filter = '') {
      try {
        const response = await fetch(`https://api.render.com/v1/services/${service!.reference}/deploys?limit=5${filter}`, {
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(7000),
        });
        if (!response.ok) throw new Error();
        const entries: Array<{ deploy: { id: string; status: string; createdAt: string; commit?: { id: string } } }> = await response.json();
        return entries.map(({ deploy }) => ({ id: deploy.id, status: deploy.status, createdAt: deploy.createdAt, commit: deploy.commit?.id }));
      } catch {
        throw new ServiceUnavailableException('Could not read deployments from Render');
      }
    }
    const [recent, live] = await Promise.all([getDeployments(), getDeployments('&status=live')]);
    return { recent, live: live[0] ?? null };
  }

  @Get(':section/:id/health')
  async health(@CurrentUser() user: JwtUser, @Param('section') section: string, @Param('id') id: string) {
    requireEngineering(user);
    if (section !== 'systems' && section !== 'integrations') throw new NotFoundException();
    const service = await this.prisma.engineeringRecord.findFirst({
      where: { id, section }, select: { healthUrl: true },
    });
    if (!service) throw new NotFoundException();
    const allowed = this.config.get<string>('ENGINEERING_HEALTH_URLS', '').split(',').map(value => value.trim());
    if (!service.healthUrl || !allowed.includes(service.healthUrl)) {
      throw new ServiceUnavailableException('This health URL is not configured for live checks');
    }
    try {
      const response = await fetch(service.healthUrl, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      void response.body?.cancel().catch(() => {});
      return { reachable: true, healthy: response.ok, status: response.status };
    } catch {
      return { reachable: false, healthy: false, status: null };
    }
  }

  private async recordInput(section: keyof typeof statuses, body: Inputs) {
    const status = field(body.status, 32, 'a status', true);
    if (!statuses[section].includes(status)) throw new BadRequestException('Choose a valid status');
    const priority = body.priority ?? 2;
    if (typeof priority !== 'number' || ![1, 2, 3].includes(priority)) throw new BadRequestException('Choose a valid priority');
    const date = field(body.targetDate, 10, 'a date');
    const targetDate = date ? new Date(date + 'T00:00:00Z') : null;
    if (targetDate && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(targetDate.getTime()) || targetDate.toISOString().slice(0, 10) !== date)) {
      throw new BadRequestException('Choose a valid date');
    }
    const ownerId = field(body.ownerId, 128, 'an owner') || null;
    if (ownerId && !await this.prisma.user.findFirst({ where: { id: ownerId, status: 'ACTIVE' }, select: { id: true } })) {
      throw new BadRequestException('Choose an active employee');
    }
    return {
      title: field(body.title, 160, 'a name', true), details: field(body.details, 8000, 'details'),
      status, priority, ownerId, targetDate, url: httpsLink(body.url), logsUrl: httpsLink(body.logsUrl), healthUrl: httpsLink(body.healthUrl),
      provider: field(body.provider, 80, 'a provider') || null, reference: field(body.reference, 160, 'a reference') || null,
    };
  }
}

function findPeople(prisma: PrismaService, query?: string, excludedId?: string) {
  const search = field(query, 160, 'a search term');
  if (search.length < 2) return [];
  return prisma.user.findMany({
    where: { status: 'ACTIVE', ...(excludedId ? { id: { not: excludedId } } : {}), OR: [{ fullName: { contains: search, mode: 'insensitive' } }, { email: { equals: search, mode: 'insensitive' } }] },
    select: { ...userSummary, role: { select: { name: true } } },
    orderBy: [{ fullName: 'asc' }, { id: 'asc' }], take: 20,
  });
}

@Controller('workspace-documents')
@UseGuards(JwtAuthGuard)
class WorkspaceDocumentsController {
  constructor(private readonly prisma: PrismaService, private readonly files: SecureFilesService) {}

  @Get()
  list(@CurrentUser() user: JwtUser, @Query('q') q?: string, @Query('page') page?: string) {
    const search = field(q, 160, 'a search term');
    return this.prisma.workspaceDocument.findMany({
      where: { ...visibleDocuments(user), ...(search ? { title: { contains: search, mode: 'insensitive' } } : {}) },
      select: documentSummary, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 31, skip: pageOffset(page),
    });
  }

  @Get('people')
  people(@CurrentUser() user: JwtUser, @Query('q') query?: string) { return findPeople(this.prisma, query, user.sub); }

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024, fields: 2, fieldSize: 140000 } }))
  async create(@CurrentUser() user: JwtUser, @Body() body: Inputs, @UploadedFile() file?: Express.Multer.File) {
    const title = field(body.title, 160, 'a title', true);
    const text = field(body.text, 32000, 'document text');
    if (!!file === !!text) throw new BadRequestException('Write a note or upload one file');
    let fileName = title.replace(/[\\/\r\n]/g, '_') + '.txt';
    let mimeType = 'text/plain; charset=utf-8';
    let data = Buffer.from(text, 'utf8');
    if (file) {
      fileName = file.originalname.split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 250) || 'document';
      if (!file.buffer.length) throw new BadRequestException('Choose a non-empty file');
      assertNonExecutableDocument(fileName, file.buffer);
      await this.files.scan(file.buffer);
      mimeType = previewMimeType(fileName, file.buffer);
      data = Buffer.from(file.buffer);
    }
    return this.prisma.workspaceDocument.create({
      data: { ownerId: user.sub, title, fileName, mimeType, sizeBytes: data.length, data }, select: documentSummary,
    });
  }

  @Get(':id')
  async detail(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    const document = await this.prisma.workspaceDocument.findFirst({ where: { id, ...visibleDocuments(user) }, select: documentSummary });
    if (!document) throw new NotFoundException('Document unavailable');
    return document;
  }

  @Get(':id/download')
  async download(@CurrentUser() user: JwtUser, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    const document = await this.prisma.workspaceDocument.findFirst({
      where: { id, ...visibleDocuments(user) }, select: { data: true, fileName: true, mimeType: true },
    });
    if (!document) throw new NotFoundException('Document unavailable');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    return new StreamableFile(Buffer.from(document.data), { type: document.mimeType, disposition: attachmentDisposition(document.fileName) });
  }

  @Put(':id')
  async rename(@CurrentUser() user: JwtUser, @Param('id') id: string, @Body() body: Inputs) {
    const result = await this.prisma.workspaceDocument.updateMany({
      where: { id, ownerId: user.sub }, data: { title: field(body.title, 160, 'a title', true) },
    });
    if (!result.count) throw new NotFoundException('Document unavailable');
    return { saved: true };
  }

  @Put(':id/text')
  async editText(@CurrentUser() user: JwtUser, @Param('id') id: string, @Body() body: Inputs) {
    const data = Buffer.from(field(body.text, 32000, 'document text', true), 'utf8');
    const result = await this.prisma.workspaceDocument.updateMany({
      where: { id, ownerId: user.sub, mimeType: { startsWith: 'text/plain' } },
      data: { data, sizeBytes: data.length },
    });
    if (!result.count) throw new NotFoundException('Editable document unavailable');
    return { saved: true };
  }

  @Delete(':id')
  async remove(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    const result = await this.prisma.workspaceDocument.deleteMany({ where: { id, ownerId: user.sub } });
    if (!result.count) throw new NotFoundException('Document unavailable');
    return { removed: true };
  }

  @Get(':id/shares')
  async shares(@CurrentUser() user: JwtUser, @Param('id') id: string) {
    const document = await this.prisma.workspaceDocument.findFirst({
      where: { id, ownerId: user.sub }, select: { shares: { select: { recipient: { select: userSummary } }, orderBy: { recipientId: 'asc' } } },
    });
    if (!document) throw new NotFoundException('Document unavailable');
    return document.shares.map(share => share.recipient);
  }

  @Put(':id/shares/:recipientId')
  async share(@CurrentUser() user: JwtUser, @Param('id') id: string, @Param('recipientId') recipientId: string) {
    return this.prisma.$transaction(async tx => {
      if (!await tx.workspaceDocument.findFirst({ where: { id, ownerId: user.sub }, select: { id: true } })) {
        throw new NotFoundException('Document unavailable');
      }
      if (recipientId === user.sub || !await tx.user.findFirst({
        where: { id: recipientId, status: 'ACTIVE' }, select: { id: true },
      })) throw new BadRequestException('Choose another active employee');
      const result = await tx.workspaceDocumentShare.createMany({ data: [{ documentId: id, recipientId }], skipDuplicates: true });
      if (result.count) await tx.notification.create({ data: {
        userId: recipientId, type: 'INFO', title: 'Document shared with you',
        body: 'Open the Document Library to view the shared document.', link: '/app/documents?document=' + encodeURIComponent(id),
      } });
      return { shared: true };
    });
  }

  @Delete(':id/shares/:recipientId')
  async revoke(@CurrentUser() user: JwtUser, @Param('id') id: string, @Param('recipientId') recipientId: string) {
    await this.requireOwnership(user, id);
    await this.prisma.workspaceDocumentShare.deleteMany({ where: { documentId: id, recipientId } });
    return { revoked: true };
  }

  private async requireOwnership(user: JwtUser, id: string) {
    if (!await this.prisma.workspaceDocument.findFirst({ where: { id, ownerId: user.sub }, select: { id: true } })) {
      throw new NotFoundException('Document unavailable');
    }
  }
}

@Module({ controllers: [EngineeringController, WorkspaceDocumentsController] })
export class WorkspaceModule {}
