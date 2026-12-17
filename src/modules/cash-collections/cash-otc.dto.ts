import { IsDateString, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const METHODS = ['BANK_TRANSFER', 'MOBILE_MONEY', 'CASH', 'CRYPTO', 'OTHER'];

export class CashOtcTradeDto {
  @IsOptional() @IsDateString() tradeDate?: string;
  @IsIn(['BUY', 'SELL']) tradeType!: 'BUY' | 'SELL';
  @IsString() @MinLength(1) @MaxLength(200) counterparty!: string;
  @IsString() @MinLength(1) @MaxLength(32) asset!: string;
  @IsString() @Matches(/^(?=.*[1-9])\d{1,16}(?:\.\d{1,8})?$/) volume!: string;
  @IsString() @Matches(/^(?=.*[1-9])\d{1,16}(?:\.\d{1,4})?$/) rateXaf!: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsString() @Matches(/^\d{1,20}(?:\.\d{1,2})?$/) initialPaymentAmount?: string;
  @IsOptional() @IsIn(METHODS) initialPaymentMethod?: string;
  @IsOptional() @IsString() @MaxLength(200) initialPaymentReference?: string;
  @IsOptional() @IsDateString() initialPaymentDate?: string;
}

export class CashOtcPaymentDto {
  @IsString() @Matches(/^(?=.*[1-9])\d{1,20}(?:\.\d{1,2})?$/) amountXaf!: string;
  @IsIn(METHODS) method!: string;
  @IsOptional() @IsString() @MaxLength(200) transactionReference?: string;
  @IsOptional() @IsDateString() paidAt?: string;
}

export class CashOtcCorrectionDto {
  @IsString() @MinLength(10) @MaxLength(1000) reason!: string;
  @IsOptional() @IsDateString() tradeDate?: string;
  @IsOptional() @IsIn(['BUY', 'SELL']) tradeType?: 'BUY' | 'SELL';
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) counterparty?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(32) asset?: string;
  @IsOptional() @IsString() @Matches(/^(?=.*[1-9])\d{1,16}(?:\.\d{1,8})?$/) volume?: string;
  @IsOptional() @IsString() @Matches(/^(?=.*[1-9])\d{1,16}(?:\.\d{1,4})?$/) rateXaf?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

export class CashOtcVoidDto {
  @IsString() @MinLength(10) @MaxLength(1000) reason!: string;
}

export class CashOtcCloseDto {
  @IsDateString() businessDate!: string;
}
