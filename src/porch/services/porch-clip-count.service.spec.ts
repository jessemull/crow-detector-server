import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PorchClipTotal } from '../entity/porch-clip-total.entity';
import {
  PORCH_CLIP_TOTAL_ID,
  PorchClipCountService,
} from './porch-clip-count.service';

describe('PorchClipCountService', () => {
  let service: PorchClipCountService;
  const findOne = jest.fn();
  const transaction = jest.fn();

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PorchClipCountService,
        {
          provide: getRepositoryToken(PorchClipTotal),
          useValue: { findOne },
        },
        {
          provide: DataSource,
          useValue: { transaction },
        },
      ],
    }).compile();

    service = module.get(PorchClipCountService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns 0 when the total row is missing', async () => {
    findOne.mockResolvedValue(null);
    await expect(service.getTotal()).resolves.toBe(0);
  });

  it('returns the stored total', async () => {
    findOne.mockResolvedValue({ id: PORCH_CLIP_TOTAL_ID, total: 12 });
    await expect(service.getTotal()).resolves.toBe(12);
  });

  it('increments once for a new key', async () => {
    transaction.mockImplementation((work) => {
      const manager = {
        createQueryBuilder: jest.fn().mockReturnValue({
          insert: jest.fn().mockReturnThis(),
          into: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          returning: jest.fn().mockReturnThis(),
          execute: jest
            .fn()
            .mockResolvedValue({ raw: [{ objectKey: 'porch/a.mp4' }] }),
        }),
        query: jest.fn().mockResolvedValue(undefined),
        increment: jest.fn().mockResolvedValue(undefined),
        findOne: jest
          .fn()
          .mockResolvedValue({ id: PORCH_CLIP_TOTAL_ID, total: 3 }),
      };
      return work(manager);
    });

    await expect(service.recordClip('porch/a.mp4')).resolves.toEqual({
      totalCount: 3,
      recorded: true,
    });
  });

  it('leaves the total alone for a duplicate key', async () => {
    const increment = jest.fn();
    transaction.mockImplementation((work) => {
      const manager = {
        createQueryBuilder: jest.fn().mockReturnValue({
          insert: jest.fn().mockReturnThis(),
          into: jest.fn().mockReturnThis(),
          values: jest.fn().mockReturnThis(),
          orIgnore: jest.fn().mockReturnThis(),
          returning: jest.fn().mockReturnThis(),
          execute: jest.fn().mockResolvedValue({ raw: [] }),
        }),
        query: jest.fn(),
        increment,
        findOne: jest
          .fn()
          .mockResolvedValue({ id: PORCH_CLIP_TOTAL_ID, total: 2 }),
      };
      return work(manager);
    });

    await expect(service.recordClip('porch/a.mp4')).resolves.toEqual({
      totalCount: 2,
      recorded: false,
    });
    expect(increment).not.toHaveBeenCalled();
  });
});
