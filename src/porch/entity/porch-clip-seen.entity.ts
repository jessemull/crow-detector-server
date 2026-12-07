import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** Object keys already counted toward porch_clip_total. */
@Entity('porch_clip_seen')
export class PorchClipSeen {
  @PrimaryColumn()
  objectKey!: string;

  @CreateDateColumn()
  createdAt!: Date;
}
