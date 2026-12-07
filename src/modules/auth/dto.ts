import { IsEmail, IsEnum, IsOptional, IsString, MinLength } from 'class-validator';
import { RoleName } from '../../enums';

export class LoginDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(8)
  password!: string;

  @IsOptional()
  @IsEnum(RoleName)
  role?: RoleName;
}

export class RefreshDto {
  @IsString()
  refreshToken!: string;
}
