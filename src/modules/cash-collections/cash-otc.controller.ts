import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { CurrentUser } from '../../common/current-user.decorator';
import { uploadLimits } from '../../common/upload-validation';
import { CashAccessGuard } from './cash-access.guard';
import { CashPrincipal, RequireCashPermission } from './cash-access';
import { CashFilesService } from './cash-files.service';
import { CashOtcService } from './cash-otc.service';
import { CashOtcCloseDto, CashOtcCorrectionDto, CashOtcPaymentDto, CashOtcTradeDto, CashOtcVoidDto } from './cash-otc.dto';
import { CashResponseInterceptor } from './cash-response.interceptor';

const currentBusinessDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

@Controller('cash-otc')
@UseGuards(CashAccessGuard)
@UseInterceptors(CashResponseInterceptor)
export class CashOtcController {
  constructor(private readonly otc: CashOtcService, private readonly files: CashFilesService) {}

  @Get('dashboard') @RequireCashPermission('otc.read')
  dashboard(@Query('date') date: string, @CurrentUser() user: CashPrincipal) {
    return this.otc.dashboard(date || currentBusinessDate(), user);
  }

  @Get('trend') @RequireCashPermission('otc.read')
  trend(@Query('date') date: string, @CurrentUser() user: CashPrincipal) {
    return this.otc.trend(date || currentBusinessDate(), user);
  }

  @Get('trades') @RequireCashPermission('otc.read')
  trades(@Query() query: { date?: string; from?: string; to?: string; search?: string; type?: string; status?: string; page?: string; limit?: string }, @CurrentUser() user: CashPrincipal) {
    return this.otc.list(query, user);
  }

  @Post('trades') @RequireCashPermission('otc.create')
  @UseInterceptors(FileInterceptor('receipt', { storage: memoryStorage(), limits: { ...uploadLimits, files: 1 } }))
  async createTrade(@Body() dto: CashOtcTradeDto, @CurrentUser() user: CashPrincipal, @UploadedFile() receipt?: Express.Multer.File) {
    const initialAmount = Number(dto.initialPaymentAmount || 0);
    if (receipt && !(initialAmount > 0)) throw new BadRequestException('A payment receipt requires an initial payment amount');
    const stored = receipt ? await this.files.save(receipt, 'otc-payment', user.sub, true) : undefined;
    const created = await this.otc.create(dto, user, stored?.id);
    const initialPayment = (created as any).payments?.[0];
    if (stored && initialPayment?.id) await this.files.attach(stored.id, initialPayment.id);
    return created;
  }

  @Post('trades/:id/payments') @RequireCashPermission('otc.payment.create')
  @UseInterceptors(FileInterceptor('receipt', { storage: memoryStorage(), limits: { ...uploadLimits, files: 1 } }))
  async addPayment(@Param('id') id: string, @Body() dto: CashOtcPaymentDto, @CurrentUser() user: CashPrincipal, @UploadedFile() receipt?: Express.Multer.File) {
    const stored = receipt ? await this.files.save(receipt, 'otc-payment', user.sub, true) : undefined;
    const payment = await this.otc.addPayment(id, dto, user, stored?.id);
    if (stored) await this.files.attach(stored.id, payment.id);
    return payment;
  }

  @Patch('trades/:id') @RequireCashPermission('otc.correct')
  correctTrade(@Param('id') id: string, @Body() dto: CashOtcCorrectionDto, @CurrentUser() user: CashPrincipal) { return this.otc.correctTrade(id, dto, user); }

  @Post('trades/:id/verify') @RequireCashPermission('otc.verify')
  verifyTrade(@Param('id') id: string, @CurrentUser() user: CashPrincipal) { return this.otc.verifyTrade(id, user); }

  @Post('trades/:id/void') @RequireCashPermission('otc.correct')
  voidTrade(@Param('id') id: string, @Body() body: CashOtcVoidDto, @CurrentUser() user: CashPrincipal) { return this.otc.voidTrade(id, body.reason, user); }

  @Get('trades/:id/audit') @RequireCashPermission('otc.read')
  auditTrail(@Param('id') id: string, @CurrentUser() user: CashPrincipal) { return this.otc.auditTrail(id, user); }

  @Post('payments/:id/verify') @RequireCashPermission('otc.verify')
  verifyPayment(@Param('id') id: string, @CurrentUser() user: CashPrincipal) { return this.otc.verifyPayment(id, user); }

  @Post('payments/:id/void') @RequireCashPermission('otc.correct')
  voidPayment(@Param('id') id: string, @Body() body: CashOtcVoidDto, @CurrentUser() user: CashPrincipal) { return this.otc.voidPayment(id, body.reason, user); }

  @Post('daily-close') @RequireCashPermission('otc.close')
  closeDay(@Body() body: CashOtcCloseDto, @CurrentUser() user: CashPrincipal) { return this.otc.closeDay(body.businessDate, user); }

  @Get('daily-closes') @RequireCashPermission('otc.read')
  dailyCloses(@CurrentUser() user: CashPrincipal) { return this.otc.listCloses(user); }
}
