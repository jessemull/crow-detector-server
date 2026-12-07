import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PorchController } from './porch.controller';
import { PorchClipSeen } from './entity/porch-clip-seen.entity';
import { PorchClipTotal } from './entity/porch-clip-total.entity';
import { InMemoryRateLimitGuard } from './guards/in-memory-rate-limit.guard';
import { PorchClipCountService } from './services/porch-clip-count.service';
import { PorchClipsService } from './services/porch-clips.service';

@Module({
  imports: [TypeOrmModule.forFeature([PorchClipTotal, PorchClipSeen])],
  controllers: [PorchController],
  providers: [PorchClipsService, PorchClipCountService, InMemoryRateLimitGuard],
  exports: [InMemoryRateLimitGuard],
})
export class PorchModule {}
