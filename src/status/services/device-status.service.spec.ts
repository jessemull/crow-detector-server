import { DeviceStatusService, STATUS_STALE_MS } from './device-status.service';

describe('DeviceStatusService', () => {
  let service: DeviceStatusService;
  let start: number;
  let later: number;

  beforeEach(() => {
    service = new DeviceStatusService();
    start = Date.now();
    later = start + STATUS_STALE_MS + 1_000;
  });

  it('says checking just after a restart, then offline', () => {
    expect(service.shelter(start).state).toBe('checking');
    expect(service.feeder(start).state).toBe('checking');
    expect(service.shelter(later).state).toBe('offline');
    expect(service.feeder(later).state).toBe('offline');
  });

  it('reports each shelter condition', () => {
    const lastUploadAt = '2026-12-28T18:36:00.000Z';
    service.recordReport('pi-porch', { cameraStreaming: true }, later);
    expect(service.shelter(later)).toEqual({
      state: 'online',
      lastUploadAt: null,
    });

    service.recordReport(
      'pi-porch',
      { cameraStreaming: true, lastUploadAt, lastUploadOk: false },
      later,
    );
    expect(service.shelter(later)).toEqual({
      state: 'upload-failing',
      lastUploadAt,
    });

    service.recordReport('pi-porch', { cameraStreaming: false }, later);
    expect(service.shelter(later).state).toBe('camera-down');
    expect(service.shelter(later + STATUS_STALE_MS + 1).state).toBe('offline');
  });

  it('is closed when the feeder camera is not streaming', () => {
    service.recordReport('pi-feeder', { cameraStreaming: false }, later);
    expect(service.feeder(later).state).toBe('closed');
  });

  it('needs both the camera and the relay to be ready', () => {
    service.recordReport('pi-feeder', { cameraStreaming: true }, start);
    expect(service.feeder(start).state).toBe('checking');

    service.recordReport('pi-feeder', { cameraStreaming: true }, later);
    expect(service.feeder(later).state).toBe('button-down');

    service.recordRelaySeen(later);
    expect(service.feeder(later).state).toBe('ready');

    const muchLater = later + STATUS_STALE_MS + 1;
    service.recordReport('pi-feeder', { cameraStreaming: true }, muchLater);
    expect(service.feeder(muchLater).state).toBe('button-down');
  });
});
