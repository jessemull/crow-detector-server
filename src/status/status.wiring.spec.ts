import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EcdsaAuthGuard } from '../auth/middleware/ecdsa-auth.guard';
import { FeederModule } from '../feeder/feeder.module';
import { InMemoryRateLimitGuard } from '../porch/guards/in-memory-rate-limit.guard';
import { ReportStatusDto } from './dto/report-status.dto';
import { DeviceStatusService } from './services/device-status.service';
import { StatusController } from './status.controller';
import { StatusModule } from './status.module';

describe('status wiring', () => {
  const guards = (handler: object): unknown =>
    Reflect.getMetadata('__guards__', handler);

  it('requires a device signature to report', () => {
    expect(guards(StatusController.prototype.report)).toEqual([EcdsaAuthGuard]);
  });

  it('rate limits the public status', () => {
    expect(guards(StatusController.prototype.getStatus)).toEqual([
      InMemoryRateLimitGuard,
    ]);
  });

  it('shares one device status between reports and feeding', () => {
    expect(Reflect.getMetadata('imports', FeederModule)).toContain(
      StatusModule,
    );
    expect(Reflect.getMetadata('providers', FeederModule)).not.toContain(
      DeviceStatusService,
    );
  });

  it.each([
    [{ cameraStreaming: true }, 0],
    [{ cameraStreaming: true, lastUploadAt: '2026-12-28T18:36:00Z' }, 0],
    [{ cameraStreaming: 'yes' }, 1],
    [{ cameraStreaming: true, lastUploadAt: '2026' }, 1],
    [{ cameraStreaming: true, lastUploadAt: '2026-13-45T18:36:00Z' }, 1],
  ])('validates a report %o', async (body, errors) => {
    await expect(
      validate(plainToInstance(ReportStatusDto, body)),
    ).resolves.toHaveLength(errors);
  });
});
