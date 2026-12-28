import { IsBoolean, IsISO8601, IsOptional } from 'class-validator';

export class ReportStatusDto {
  @IsBoolean()
  cameraStreaming!: boolean;

  @IsOptional()
  @IsISO8601()
  lastUploadAt?: string;

  @IsOptional()
  @IsBoolean()
  lastUploadOk?: boolean;
}
