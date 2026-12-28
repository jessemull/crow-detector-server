import { Module } from '@nestjs/common';
import { PorchModule } from '../porch/porch.module';
import { DeviceStatusService } from './services/device-status.service';
import { WeatherService } from './services/weather.service';
import { StatusController } from './status.controller';

@Module({
  imports: [PorchModule],
  controllers: [StatusController],
  providers: [DeviceStatusService, WeatherService],
  exports: [DeviceStatusService],
})
export class StatusModule {}
