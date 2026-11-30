import { PublicApi } from '../../common/gateway-access';
import { Throttle } from '@nestjs/throttler';
import { SecureFilesService, uploadLimits } from '../files/secure-files.service';
import { BadRequestException } from '@nestjs/common';
import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query, UseGuards, UseInterceptors, UploadedFiles, NotFoundException, ServiceUnavailableException, Res } from '@nestjs/common';
import { Response } from 'express';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { join } from 'path';
import * as fs from 'fs';
import { createClient } from '@supabase/supabase-js';
import { ConfigService } from '@nestjs/config';
import { KycReviewDto, QueryDto } from '../../common/dtos';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { Roles } from '../../common/roles.decorator';
import { RolesGuard } from '../../common/roles.guard';
import { CurrentUser, JwtUser } from '../../common/current-user.decorator';
import { KycService } from './kyc.service';
import { legacyKycObjectPath } from './legacy-kyc-storage';
import { previewMimeType } from '../../common/document-content';

@Controller('kyc')
export class KycController {
  constructor(private readonly kyc: KycService, private config: ConfigService, private readonly privateFiles: SecureFilesService) {}

  @Get('submissions/:submissionId/documents/:documentId/file')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('CEO', 'MANAGER')
  async documentFile(
    @Param('submissionId') submissionId: string,
    @Param('documentId') documentId: string,
    @CurrentUser() user: JwtUser & { cashLevel?: string },
    @Res() response: Response,
  ) {
    if (!user?.sub || user.cashLevel || !['CEO', 'MANAGER'].includes(user.role)) {
      throw new ForbiddenException('KYC document access denied');
    }
    const document = await this.kyc.findDocument(submissionId, documentId);
    if (!document?.fileUrl) throw new NotFoundException('This document has no stored file. Please request a new upload.');

    if (document.fileUrl.startsWith('/api/v1/files/private/')) {
      const id = /^\/api\/v1\/files\/private\/([a-zA-Z0-9-]+)$/.exec(document.fileUrl)?.[1];
      if (!id) throw new NotFoundException('Document unavailable');
      const file = await this.privateFiles.read(id, user, { scope: 'kyc', parentId: submissionId });
      this.privateFiles.respond(response, file); return;
    }
    let bytes: Buffer;
    if (document.fileUrl.startsWith('/uploads/')) {
      const name = document.fileUrl.slice('/uploads/'.length);
      if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new NotFoundException('Invalid document path.');
      try {
        bytes = await fs.promises.readFile(join(process.cwd(), 'uploads', name));
      } catch {
        throw new NotFoundException('The stored file is missing. Please request a new upload.');
      }
    } else {
      const storageUrl = this.config.get<string>('SUPABASE_URL');
      const storageKey = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
      if (!storageUrl || !storageKey) throw new ServiceUnavailableException('Document storage is not configured. Please contact the administrator.');
      const path = legacyKycObjectPath(document.fileUrl, storageUrl);
      try {
        const storage = createClient(storageUrl, storageKey, { auth: { persistSession: false } });
        const { data, error } = await storage.storage.from('kyc-documents').download(path);
        if (error || !data) throw new Error('Storage download failed');
        bytes = Buffer.from(await data.arrayBuffer());
      } catch {
        throw new ServiceUnavailableException('The document could not be retrieved from storage. Please retry or request a new upload if the file is missing.');
      }
    }
    const avif = ['ftypavif', 'ftypavis'].includes(bytes.subarray(4, 12).toString('ascii'));
    const mimeType = avif ? 'image/avif' : previewMimeType(document.fileName, bytes);
    this.privateFiles.respond(response, { data: bytes, fileName: document.fileName, mimeType });
  }

  @Post('submissions')
  @PublicApi()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(AnyFilesInterceptor({ storage: memoryStorage(), limits: uploadLimits }))
  async submit(@Body() body: any, @UploadedFiles() files?: Express.Multer.File[]) {
    if (!['individual', 'business', 'company', 'corporate'].includes(body.applicantType) || typeof body.applicantName !== 'string' || !body.applicantName.trim() || body.applicantName.length > 200 || (body.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) || (body.phone && (typeof body.phone !== 'string' || body.phone.length > 40))) throw new BadRequestException('Invalid applicant details');
    let payload: Record<string, unknown>;
    try { payload = typeof body.payload === 'string' ? JSON.parse(body.payload) : body.payload; } catch { throw new BadRequestException('Invalid application details'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || JSON.stringify(payload).length > 128 * 1024) throw new BadRequestException('Invalid application details');
    if (!files?.length) throw new BadRequestException('Attach your verification documents');
    const prepared = [];
    for (const file of files) {
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(file.fieldname)) throw new BadRequestException('Invalid document field');
      prepared.push({ ...(await this.privateFiles.prepare(file, 'kyc', undefined, true)), documentType: file.fieldname });
    }
    const submission = await this.kyc.submit({ applicantType: body.applicantType, applicantName: body.applicantName.trim(), email: body.email, phone: body.phone, payload }, prepared);
    return { id: submission.id, status: submission.status, createdAt: submission.createdAt };
  }

  @Get('submissions')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('CEO', 'MANAGER')
  list(@Query() query: QueryDto) {
    return this.kyc.list(query);
  }

  @Patch('submissions/:id/review')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('CEO', 'MANAGER')
  review(@Param('id') id: string, @Body() dto: KycReviewDto, @CurrentUser() user: JwtUser) {
    return this.kyc.review(id, dto, user);
  }
}
