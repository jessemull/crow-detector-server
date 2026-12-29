import { IsBoolean, IsISO8601, IsOptional, Matches } from 'class-validator';

/** A full UTC time, as the recorders send it. */
const UTC_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export class ReportStatusDto {
  @IsBoolean()
  cameraStreaming!: boolean;

  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(UTC_TIME_PATTERN)
  lastUploadAt?: string;

  @IsOptional()
  @IsBoolean()
  lastUploadOk?: boolean;
}
