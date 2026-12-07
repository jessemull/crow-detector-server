import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { EcdsaAuthGuard } from '../auth/middleware/ecdsa-auth.guard';
import { InMemoryRateLimitGuard } from './guards/in-memory-rate-limit.guard';
import { RecordPorchClipDto } from './dto/record-porch-clip.dto';
import { PorchClipCountService } from './services/porch-clip-count.service';
import {
  PorchClipsResponse,
  PorchClipsService,
} from './services/porch-clips.service';

type DeviceRequest = FastifyRequest & { deviceId?: string };

@Controller('porch')
export class PorchController {
  constructor(
    private readonly porchClipsService: PorchClipsService,
    private readonly porchClipCountService: PorchClipCountService,
  ) {}

  @Get('clips')
  @UseGuards(InMemoryRateLimitGuard)
  async listClips(): Promise<PorchClipsResponse> {
    return this.porchClipsService.listClips();
  }

  @Post('clips/recorded')
  @UseGuards(EcdsaAuthGuard)
  async recordClip(
    @Body() body: RecordPorchClipDto,
    @Req() request: DeviceRequest,
  ): Promise<{ totalCount: number; recorded: boolean }> {
    if (request.deviceId !== 'pi-porch' && request.deviceId !== 'dev-mode') {
      throw new ForbiddenException(
        'Only the porch camera can report recorded clips',
      );
    }
    return this.porchClipCountService.recordClip(body.key);
  }
}
