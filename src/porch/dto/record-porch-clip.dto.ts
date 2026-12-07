import { IsString, Matches, MaxLength } from 'class-validator';

/** S3 object keys are limited to 1024 bytes. */
export const PORCH_OBJECT_KEY_MAX_LENGTH = 1024;

/** Porch object key: porch/<safe-path>.mp4 without ".." segments. */
export const PORCH_MP4_KEY_PATTERN = /^porch\/(?!.*\.\.)[A-Za-z0-9._/-]+\.mp4$/;

export class RecordPorchClipDto {
  @IsString()
  @MaxLength(PORCH_OBJECT_KEY_MAX_LENGTH)
  @Matches(PORCH_MP4_KEY_PATTERN)
  key!: string;
}
