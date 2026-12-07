import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EcdsaAuthGuard } from '../auth/middleware/ecdsa-auth.guard';
import { PorchController } from './porch.controller';
import { PorchClipCountService } from './services/porch-clip-count.service';
import { PorchClipsService } from './services/porch-clips.service';
import { InMemoryRateLimitGuard } from './guards/in-memory-rate-limit.guard';

describe('PorchController', () => {
  let controller: PorchController;
  const listClips = jest.fn();
  const recordClip = jest.fn();

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PorchController],
      providers: [
        {
          provide: PorchClipsService,
          useValue: { listClips },
        },
        {
          provide: PorchClipCountService,
          useValue: { recordClip },
        },
      ],
    })
      .overrideGuard(InMemoryRateLimitGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(EcdsaAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(PorchController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns the clip list from the service', async () => {
    const response = {
      clips: [
        {
          name: 'clip.mp4',
          recordedAt: '2026-11-14T00:00:00.000Z',
          playbackUrl: 'https://example.com/clip.mp4?sig=1',
          expiresAt: '2026-11-14T00:05:00.000Z',
        },
      ],
      totalCount: 12,
    };
    listClips.mockResolvedValue(response);

    await expect(controller.listClips()).resolves.toEqual(response);
    expect(listClips).toHaveBeenCalledTimes(1);
  });

  it('records a clip for the porch device', async () => {
    recordClip.mockResolvedValue({ totalCount: 13, recorded: true });
    await expect(
      controller.recordClip({ key: 'porch/clip.mp4' }, {
        deviceId: 'pi-porch',
      } as never),
    ).resolves.toEqual({ totalCount: 13, recorded: true });
    expect(recordClip).toHaveBeenCalledWith('porch/clip.mp4');
  });

  it('rejects a non-porch device', async () => {
    await expect(
      controller.recordClip({ key: 'porch/clip.mp4' }, {
        deviceId: 'pi-feeder',
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(recordClip).not.toHaveBeenCalled();
  });
});
