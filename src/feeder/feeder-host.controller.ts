import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { EcdsaAuthGuard } from '../auth/middleware/ecdsa-auth.guard';
import { ClaudeService } from '../detection/services/claude.service';
import { DeviceStatusService } from '../status/services/device-status.service';
import { AnimalAnalysisResult } from 'src/common/types';
import {
  DispenseRequest,
  DispenseStatus,
} from './entity/dispense-request.entity';
import { CompleteDispenseDto } from './dto/complete-dispense.dto';
import { ClassifyFrameDto } from './dto/classify-frame.dto';
import { CreateFeederVisitDto } from './dto/create-feeder-visit.dto';
import { DispenseRequestService } from './services/dispense-request.service';
import { FeederVisitService } from './services/feeder-visit.service';

type DeviceRequest = FastifyRequest & { deviceId?: string };

@Controller('feeder')
@UseGuards(EcdsaAuthGuard)
export class FeederHostController {
  constructor(
    private readonly dispenseRequestService: DispenseRequestService,
    private readonly feederVisitService: FeederVisitService,
    private readonly claudeService: ClaudeService,
    private readonly deviceStatusService: DeviceStatusService,
  ) {}

  @Get('dispense/pending')
  async claimPending(
    @Req() request: DeviceRequest,
  ): Promise<{ request: DispenseRequest | null }> {
    this.assertFeeder(request);
    const claimed = await this.dispenseRequestService.claimNext();
    return { request: claimed };
  }

  @Get('dispense/relay/pending')
  async claimRelayPending(
    @Req() request: DeviceRequest,
  ): Promise<{ request: DispenseRequest | null }> {
    this.assertFeeder(request);

    // The relay polls this route constantly, so it doubles as its check-in.
    this.deviceStatusService.recordRelaySeen();

    const claimed = await this.dispenseRequestService.claimNextRelay();
    return { request: claimed };
  }

  @Patch('dispense/:id')
  async completeDispense(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CompleteDispenseDto,
    @Req() request: DeviceRequest,
  ): Promise<{ id: string; status: DispenseStatus }> {
    this.assertFeeder(request);
    const updated = await this.dispenseRequestService.complete(
      id,
      body.status,
      body.proofKey,
    );
    return { id: updated.id, status: updated.status };
  }

  @Patch('dispense/:id/relay')
  async completeRelay(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: DeviceRequest,
  ): Promise<{ id: string; relayFiredAt: string }> {
    this.assertFeeder(request);
    const updated = await this.dispenseRequestService.completeRelay(id);
    // completeRelay only returns after writing relayFiredAt.
    const relayFiredAt = updated.relayFiredAt as Date;
    return {
      id: updated.id,
      relayFiredAt: relayFiredAt.toISOString(),
    };
  }

  @Post('classify')
  async classify(
    @Body() body: ClassifyFrameDto,
    @Req() request: DeviceRequest,
  ): Promise<AnimalAnalysisResult> {
    this.assertFeeder(request);
    const image = Buffer.from(body.imageBase64, 'base64');
    if (image.length === 0 || image.length > 2_000_000) {
      throw new ForbiddenException('Frame is empty or too large');
    }
    return this.claudeService.analyzeAnimalPhoto(image, body.mediaType);
  }

  @Post('visits')
  async createVisit(
    @Body() body: CreateFeederVisitDto,
    @Req() request: DeviceRequest,
  ): Promise<{ id: string }> {
    this.assertFeeder(request);
    const visit = await this.feederVisitService.create(body);
    return { id: visit.id };
  }

  private assertFeeder(request: DeviceRequest): void {
    if (request.deviceId !== 'pi-feeder' && request.deviceId !== 'dev-mode') {
      throw new ForbiddenException('Only the feeder host can call this route');
    }
  }
}
