import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum DispenseStatus {
  REQUESTED = 'requested',
  RECORDING = 'recording',
  READY = 'ready',
  FAILED = 'failed',
}

@Entity('dispense_request')
export class DispenseRequest {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({
    enum: DispenseStatus,
    type: 'enum',
    default: DispenseStatus.REQUESTED,
  })
  status!: DispenseStatus;

  @Column({ nullable: true })
  proofKey?: string;

  /** Set when the relay Pi claims motor work. Independent of proof status. */
  @Column({ type: 'timestamptz', nullable: true })
  relayClaimedAt?: Date | null;

  /** Set when the relay Pi finishes the GPIO pulse. */
  @Column({ type: 'timestamptz', nullable: true })
  relayFiredAt?: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
