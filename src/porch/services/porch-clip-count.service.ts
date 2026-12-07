import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { PorchClipSeen } from '../entity/porch-clip-seen.entity';
import { PorchClipTotal } from '../entity/porch-clip-total.entity';

export const PORCH_CLIP_TOTAL_ID = 1;

@Injectable()
export class PorchClipCountService {
  constructor(
    @InjectRepository(PorchClipTotal)
    private readonly totalRepository: Repository<PorchClipTotal>,
    private readonly dataSource: DataSource,
  ) {}

  async getTotal(): Promise<number> {
    const row = await this.totalRepository.findOne({
      where: { id: PORCH_CLIP_TOTAL_ID },
    });
    return row?.total ?? 0;
  }

  /**
   * Count a porch object once. A repeated key leaves the total unchanged.
   * Returns the total after the call.
   */
  async recordClip(objectKey: string): Promise<{
    totalCount: number;
    recorded: boolean;
  }> {
    return this.dataSource.transaction(async (manager) => {
      const insertResult = await manager
        .createQueryBuilder()
        .insert()
        .into(PorchClipSeen)
        .values({ objectKey })
        .orIgnore()
        .returning('"objectKey"')
        .execute();

      const inserted =
        Array.isArray(insertResult.raw) && insertResult.raw.length > 0;

      if (inserted) {
        await manager.query(
          `INSERT INTO porch_clip_total (id, total) VALUES ($1, 0)
           ON CONFLICT (id) DO NOTHING`,
          [PORCH_CLIP_TOTAL_ID],
        );
        await manager.increment(
          PorchClipTotal,
          { id: PORCH_CLIP_TOTAL_ID },
          'total',
          1,
        );
      }

      const row = await manager.findOne(PorchClipTotal, {
        where: { id: PORCH_CLIP_TOTAL_ID },
      });
      return {
        totalCount: row?.total ?? 0,
        recorded: inserted,
      };
    });
  }
}
