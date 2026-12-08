import { BadRequestException, Controller, Delete, Get, HttpCode, Post, Body, Patch, Param, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { uploadLimits } from '../files/secure-files.service';
import { SubscriptionsService } from './subscriptions.service';
import { JwtAuthGuard } from '../../common/jwt-auth.guard';
import { RolesGuard } from '../../common/roles.guard';
import { Roles } from '../../common/roles.decorator';
import { CurrentUser, JwtUser } from '../../common/current-user.decorator';
import { CreateSubscriptionDto, UpdateSubscriptionDto } from '../../common/dtos';

const receiptUpload = FileInterceptor('receipt', {
  storage: memoryStorage(),
  limits: { ...uploadLimits, files: 1 },
});

@Controller('subscriptions')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SubscriptionsController {
  constructor(private readonly subscriptionsService: SubscriptionsService) {}

  @Get()
  list(@CurrentUser() user: JwtUser) {
    return this.subscriptionsService.list(user);
  }

  @Post()
  @UseInterceptors(receiptUpload)
  create(@Body() dto: CreateSubscriptionDto, @CurrentUser() user: JwtUser, @UploadedFile() receipt?: Express.Multer.File) {
    return this.subscriptionsService.create(dto, user, receipt);
  }

  @Post(':id/receipt')
  @Roles('CEO', 'MANAGER')
  @UseInterceptors(receiptUpload)
  attachReceipt(@Param('id') id: string, @CurrentUser() user: JwtUser, @UploadedFile() receipt?: Express.Multer.File) {
    if (!receipt) throw new BadRequestException('Choose a receipt to upload');
    return this.subscriptionsService.attachReceipt(id, user, receipt);
  }

  @Patch(':id')
  @Roles('CEO', 'MANAGER')
  update(@Param('id') id: string, @Body() dto: UpdateSubscriptionDto) {
    return this.subscriptionsService.update(id, dto);
  }

  @Delete(':id')
  @Roles('CTO')
  @HttpCode(204)
  remove(@Param('id') id: string, @CurrentUser() user: JwtUser) {
    return this.subscriptionsService.removeOwn(id, user.sub);
  }
}
