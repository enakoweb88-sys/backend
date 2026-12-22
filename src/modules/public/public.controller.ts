import { PublicApi } from '../../common/gateway-access';
import { Controller, Get, Header, NotFoundException, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { recoveryPage } from './recovery-page';
import { PublicService } from './public.service';

@PublicApi()
@Controller('public')
export class PublicController {
  constructor(private readonly publicService: PublicService) {}

  @Get('devices/:id')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  @Header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
  async recovery(@Param('id', ParseUUIDPipe) id: string) {
    const device = await this.publicService.recoveryDevice(id);
    if (!device) throw new NotFoundException('Device not found');
    return recoveryPage(id, device);
  }

  @Get('impact')
  async getImpactData() {
    return this.publicService.getImpactData();
  }

  @Get('scholarships')
  async getScholarships() {
    return this.publicService.getScholarships();
  }

  @Get('scholarships/:id')
  async getScholarshipById(@Param('id') id: string) {
    return this.publicService.getScholarshipById(id);
  }

  @Get('events')
  async getEvents(@Query('type') type?: string) {
    return this.publicService.getEvents(type);
  }

  @Get('events/:id')
  async getEventById(@Param('id') id: string) {
    return this.publicService.getEventById(id);
  }
}
