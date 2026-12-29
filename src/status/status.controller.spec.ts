import { ForbiddenException } from '@nestjs/common';
import { DeviceStatusService } from './services/device-status.service';
import { WeatherService } from './services/weather.service';
import { StatusController } from './status.controller';

describe('StatusController', () => {
  const deviceStatusService = {
    recordReport: jest.fn(),
    shelter: jest.fn(),
    feeder: jest.fn(),
  };
  const weatherService = { current: jest.fn() };
  const controller = new StatusController(
    deviceStatusService as unknown as DeviceStatusService,
    weatherService as unknown as WeatherService,
  );
  const body = { cameraStreaming: true };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the states and weather', async () => {
    const shelter = { state: 'online', lastUploadAt: null };
    deviceStatusService.shelter.mockReturnValue(shelter);
    deviceStatusService.feeder.mockReturnValue({ state: 'closed' });
    weatherService.current.mockResolvedValue(null);

    await expect(controller.getStatus()).resolves.toEqual({
      shelter,
      feeder: { state: 'closed' },
      weather: null,
    });
  });

  it.each([
    ['pi-porch', 'pi-porch'],
    ['pi-feeder', 'pi-feeder'],
    ['dev-mode', 'pi-porch'],
  ])('records a report from %s', (deviceId, device) => {
    controller.report(body, { deviceId } as never);

    expect(deviceStatusService.recordReport).toHaveBeenCalledWith(device, body);
  });

  it('refuses other devices', () => {
    expect(() =>
      controller.report(body, { deviceId: 'pi-user' } as never),
    ).toThrow(ForbiddenException);
  });
});
