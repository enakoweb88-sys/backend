import { Body, Controller, Get, Header, Post, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { CurrentUser } from '../../common/current-user.decorator';
import { CashPrincipal, RequireCashPermission } from './cash-access';
import { CashAccessGuard } from './cash-access.guard';
import { CashAuthService } from './cash-auth.service';
import { CashResponseInterceptor } from './cash-response.interceptor';

export class CashLoginDto {
  @IsString() @MinLength(1) @MaxLength(254) identifier!: string;
  @IsString() @MinLength(1) @MaxLength(72) password!: string;
}
export class CashOtpRequestDto { @IsEmail() @MaxLength(254) email!: string; }
export class CashOtpVerifyDto { @IsEmail() @MaxLength(254) email!: string; @IsString() @Matches(/^\d{6}$/) code!: string; }
export class CashPasswordResetDto extends CashOtpVerifyDto { @IsString() @MinLength(12) @MaxLength(72) newPassword!: string; }

@Controller('cash-auth')
@UseInterceptors(CashResponseInterceptor)
export class CashAuthController {
  constructor(private readonly auth: CashAuthService) {}

  @Get('login-hint')
  @Header('Cache-Control', 'private, no-store')
  loginHint(@Req() request: any) { return this.auth.loginHint(request.gatewayIdentity?.email); }

  @Post('login')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  login(@Body() body: CashLoginDto, @Req() request: any) { return this.auth.login(body.identifier, body.password, request.gatewayIdentity?.email); }

  @Post('request-otp')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  requestOtp(@Body() body: CashOtpRequestDto, @Req() request: any) { return this.auth.requestLoginCode(body.email, request.gatewayIdentity?.email); }

  @Post('request-password-reset')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  requestPasswordReset(@Body() body: CashOtpRequestDto, @Req() request: any) { return this.auth.requestPasswordResetCode(body.email, request.gatewayIdentity?.email); }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  resetPassword(@Body() body: CashPasswordResetDto, @Req() request: any) { return this.auth.resetPassword(body.email, body.code, body.newPassword, request.gatewayIdentity?.email); }

  @Post('verify-otp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  verifyOtp(@Body() body: CashOtpVerifyDto, @Req() request: any) { return this.auth.verifyLoginCode(body.email, body.code, request.gatewayIdentity?.email); }

  @Get('me')
  @UseGuards(CashAccessGuard)
  @RequireCashPermission('session')
  me(@CurrentUser() user: CashPrincipal) { return this.auth.me(user); }

  @Post('logout')
  @UseGuards(CashAccessGuard)
  @RequireCashPermission('session')
  logout(@CurrentUser() user: CashPrincipal) { return this.auth.logout(user); }
}
