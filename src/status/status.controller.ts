import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { EcdsaAuthGuard } from '../auth/middleware/ecdsa-auth.guard';
import { InMemoryRateLimitGuard } from '../porch/guards/in-memory-rate-limit.guard';
import { ReportStatusDto } from './dto/report-status.dto';
import {
  DeviceStatusService,
  FeederState,
  ShelterState,
} from './services/device-status.service';
import { WeatherService, WeatherSummary } from './services/weather.service';

type DeviceRequest = FastifyRequest & { deviceId?: string };

export interface PublicStatusResponse {
  shelter: { state: ShelterState; lastUploadAt: string | null };
  feeder: { state: FeederState };
  weather: WeatherSummary | null;
}

@Controller('status')
export class StatusController {
  constructor(
    private readonly deviceStatusService: DeviceStatusService,
    private readonly weatherService: WeatherService,
  ) {}

  @Get()
  @UseGuards(InMemoryRateLimitGuard)
  async getStatus(): Promise<PublicStatusResponse> {
    return {
      shelter: this.deviceStatusService.shelter(),
      feeder: this.deviceStatusService.feeder(),
      weather: await this.weatherService.current(),
    };
  }

  @Post('report')
  @HttpCode(200)
  @UseGuards(EcdsaAuthGuard)
  report(
    @Body() body: ReportStatusDto,
    @Req() request: DeviceRequest,
  ): { received: true } {
    if (
      request.deviceId !== 'pi-porch' &&
      request.deviceId !== 'pi-feeder' &&
      request.deviceId !== 'dev-mode'
    ) {
      throw new ForbiddenException('Only a camera host can report status');
    }
    const device = request.deviceId === 'pi-feeder' ? 'pi-feeder' : 'pi-porch';
    this.deviceStatusService.recordReport(device, body);
    return { received: true };
  }
}
