import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Single-row running total of shelter-cam clips ever recorded. */
@Entity('porch_clip_total')
export class PorchClipTotal {
  @PrimaryColumn({ type: 'int' })
  id!: number;

  @Column({ type: 'int', default: 0 })
  total!: number;
}
