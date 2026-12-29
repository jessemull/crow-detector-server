import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Repository } from 'typeorm';
import {
  DispenseRequest,
  DispenseStatus,
} from '../entity/dispense-request.entity';
import {
  cooldownEndsAtFrom,
  DispenseRequestService,
} from './dispense-request.service';
import { DeviceStatusService } from '../../status/services/device-status.service';

describe('DispenseRequestService', () => {
  const findOne = jest.fn();
  const find = jest.fn();
  const create = jest.fn((_entity, value) => value);
  const save = jest.fn((value) => ({
    id: 'req-1',
    createdAt: new Date('2026-11-22T20:00:00.000Z'),
    ...value,
  }));
  const query = jest.fn();
  const update = jest.fn();
  const rows: Array<DispenseRequest | null> = [];
  const queryBuilder = {
    setLock: jest.fn().mockReturnThis(),
    setOnLocked: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn(() => Promise.resolve(rows.shift() ?? null)),
  };
  type DispenseManager = {
    query: typeof query;
    findOne: typeof findOne;
    create: typeof create;
    save: typeof save;
    update: typeof update;
    createQueryBuilder: () => typeof queryBuilder;
    transaction: (
      work: (value: DispenseManager) => Promise<unknown>,
    ) => Promise<unknown>;
  };
  const manager: DispenseManager = {
    query,
    findOne,
    create,
    save,
    update,
    createQueryBuilder: jest.fn(() => queryBuilder),
    transaction: (work) => work(manager),
  };
  const repositoryUpdate = jest.fn();
  const repositoryUpdateBuilder = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    execute: jest.fn(),
  };
  const repository = {
    findOne,
    find,
    save,
    update: repositoryUpdate,
    createQueryBuilder: jest.fn(() => repositoryUpdateBuilder),
    manager,
  } as unknown as Repository<DispenseRequest>;

  const deviceStatusService = { feeder: jest.fn() };
  const build = () =>
    new DispenseRequestService(
      repository,
      deviceStatusService as unknown as DeviceStatusService,
    );
  const service = build();
  const gated = () => {
    process.env.FEEDER_GATE_ENABLED = 'true';
    const built = build();
    delete process.env.FEEDER_GATE_ENABLED;
    return built;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    rows.length = 0;
    queryBuilder.setLock.mockReturnThis();
    queryBuilder.setOnLocked.mockReturnThis();
    queryBuilder.where.mockReturnThis();
    queryBuilder.andWhere.mockReturnThis();
    queryBuilder.orderBy.mockReturnThis();
    repositoryUpdateBuilder.update.mockReturnThis();
    repositoryUpdateBuilder.set.mockReturnThis();
    repositoryUpdateBuilder.where.mockReturnThis();
    repositoryUpdateBuilder.andWhere.mockReturnThis();
    (manager.createQueryBuilder as jest.Mock).mockImplementation(
      () => queryBuilder,
    );
    (repository.createQueryBuilder as jest.Mock).mockImplementation(
      () => repositoryUpdateBuilder,
    );
  });

  it.each(['closed', 'offline', 'button-down', 'checking'])(
    'refuses to feed a %s feeder while the gate is on',
    async (state) => {
      findOne.mockResolvedValue(null);
      deviceStatusService.feeder.mockReturnValue({ state });

      await expect(gated().create()).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'FEEDER_NOT_READY' }),
      });
      expect(save).not.toHaveBeenCalled();
    },
  );

  it('feeds a ready feeder while the gate is on', async () => {
    findOne.mockResolvedValue(null);
    save.mockResolvedValueOnce({ id: 'new' });
    deviceStatusService.feeder.mockReturnValue({ state: 'ready' });

    await expect(gated().create()).resolves.toEqual({ id: 'new' });
  });

  it('reports the cooldown first, whatever the feeder is doing', async () => {
    findOne.mockResolvedValue({ id: 'recent', createdAt: new Date() });
    deviceStatusService.feeder.mockReturnValue({ state: 'closed' });

    await expect(gated().create()).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects a second request inside the cooldown', async () => {
    const createdAt = new Date('2026-11-22T20:00:00.000Z');
    findOne.mockResolvedValue({ id: 'recent', createdAt });
    const rejection = service.create();
    await expect(rejection).rejects.toBeInstanceOf(ConflictException);
    await expect(rejection).rejects.toMatchObject({
      response: expect.objectContaining({
        cooldownEndsAt: cooldownEndsAtFrom(createdAt).toISOString(),
        message: 'Feed cooldown active. Try again in a few minutes.',
      }),
    });
    expect(save).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(
      "SELECT pg_advisory_xact_lock(hashtext('dispense_cooldown'))",
    );
  });

  it('reports public status while cooling down', async () => {
    const createdAt = new Date(Date.now() - 60_000);
    const readyAt = new Date(Date.now() - 120_000);
    find.mockResolvedValueOnce([
      {
        id: 'newest',
        status: DispenseStatus.REQUESTED,
        createdAt,
      },
      {
        id: 'ready-1',
        status: DispenseStatus.READY,
        createdAt: readyAt,
      },
    ]);

    await expect(service.getPublicStatus()).resolves.toEqual({
      canFeed: false,
      cooldownEndsAt: cooldownEndsAtFrom(createdAt).toISOString(),
      lastFeedAt: readyAt.toISOString(),
      lastFeedId: 'ready-1',
    });
  });

  it('reports canFeed when there are no dispense rows', async () => {
    find.mockResolvedValueOnce([]);

    await expect(service.getPublicStatus()).resolves.toEqual({
      canFeed: true,
      cooldownEndsAt: null,
      lastFeedAt: null,
      lastFeedId: null,
    });
  });

  it('reports canFeed at the cooldown boundary', async () => {
    const createdAt = new Date(Date.now() - 10 * 60 * 1000);
    find.mockResolvedValueOnce([
      {
        id: 'newest',
        status: DispenseStatus.READY,
        createdAt,
      },
    ]);

    await expect(
      service.getPublicStatus(createdAt.getTime() + 10 * 60 * 1000),
    ).resolves.toEqual({
      canFeed: true,
      cooldownEndsAt: null,
      lastFeedAt: createdAt.toISOString(),
      lastFeedId: 'newest',
    });
  });

  it('omits lastFeed when the newest READY is past retention', async () => {
    const createdAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    find.mockResolvedValueOnce([
      {
        id: 'old-ready',
        status: DispenseStatus.READY,
        createdAt,
      },
    ]);

    await expect(service.getPublicStatus()).resolves.toEqual({
      canFeed: true,
      cooldownEndsAt: null,
      lastFeedAt: null,
      lastFeedId: null,
    });
  });

  it('lists ready feeds inside retention newest-first with a take cap', async () => {
    find.mockResolvedValueOnce([]);

    await service.listReadyForFeeds(1_700_000_000_000);

    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: DispenseStatus.READY,
        }),
        order: { createdAt: 'DESC' },
        take: 20,
      }),
    );
  });

  it('fails closed when the cooldown query throws', async () => {
    findOne.mockRejectedValue(new Error('db down'));
    await expect(service.create()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('stores a requested dispense when the cooldown is clear', async () => {
    findOne.mockResolvedValue(null);
    const result = await service.create();
    expect(result.status).toBe(DispenseStatus.REQUESTED);
    expect(save).toHaveBeenCalled();
  });

  it('claims a requested row only while that status still matches', async () => {
    rows.push({
      id: 'req-1',
      status: DispenseStatus.REQUESTED,
    } as DispenseRequest);
    update.mockResolvedValue({ affected: 1 });

    const result = await service.claimNext();

    expect(result?.status).toBe(DispenseStatus.RECORDING);
    expect(queryBuilder.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(queryBuilder.setOnLocked).toHaveBeenCalledWith('skip_locked');
    expect(update).toHaveBeenCalledWith(
      DispenseRequest,
      { id: 'req-1', status: DispenseStatus.REQUESTED },
      expect.objectContaining({ status: DispenseStatus.RECORDING }),
    );
  });

  it('does not claim a row that another host already took', async () => {
    rows.push(
      { id: 'req-1', status: DispenseStatus.REQUESTED } as DispenseRequest,
      null,
    );
    update.mockResolvedValue({ affected: 0 });

    await expect(service.claimNext()).resolves.toBeNull();
  });

  it('reclaims a recording row left behind by a crashed host', async () => {
    rows.push(null, {
      id: 'stuck',
      status: DispenseStatus.RECORDING,
    } as DispenseRequest);
    update.mockResolvedValue({ affected: 1 });

    const result = await service.claimNext();

    expect(result?.id).toBe('stuck');
    expect(queryBuilder.andWhere).toHaveBeenCalled();
  });

  it('returns null when nothing is waiting', async () => {
    rows.push(null, null);
    await expect(service.claimNext()).resolves.toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('completes a recording proof', async () => {
    repositoryUpdate.mockResolvedValue({ affected: 1 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.READY,
      proofKey: 'feeder/proof.mp4',
    });

    const result = await service.complete(
      'req-1',
      DispenseStatus.READY,
      'feeder/proof.mp4',
    );

    expect(result.status).toBe(DispenseStatus.READY);
    expect(result.proofKey).toBe('feeder/proof.mp4');
    expect(repositoryUpdate).toHaveBeenCalledWith(
      { id: 'req-1', status: DispenseStatus.RECORDING },
      expect.objectContaining({
        status: DispenseStatus.READY,
        proofKey: 'feeder/proof.mp4',
      }),
    );
  });

  it('marks a recording dispense failed without a proof key', async () => {
    repositoryUpdate.mockResolvedValue({ affected: 1 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.FAILED,
    });

    const result = await service.complete('req-1', DispenseStatus.FAILED);

    expect(result.status).toBe(DispenseStatus.FAILED);
    expect(repositoryUpdate).toHaveBeenCalledWith(
      { id: 'req-1', status: DispenseStatus.RECORDING },
      expect.objectContaining({ status: DispenseStatus.FAILED }),
    );
  });

  it('rejects completion before the row is claimed', async () => {
    repositoryUpdate.mockResolvedValue({ affected: 0 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.REQUESTED,
    });

    await expect(
      service.complete('req-1', DispenseStatus.READY, 'feeder/proof.mp4'),
    ).rejects.toThrow('Dispense request is not recording');
    expect(save).not.toHaveBeenCalled();
  });

  it('rejects a ready proof that has no key', async () => {
    await expect(
      service.complete('req-1', DispenseStatus.READY),
    ).rejects.toThrow('A feeder proof key is required');
    expect(repositoryUpdate).not.toHaveBeenCalled();
  });

  it('rejects a missing dispense when completing', async () => {
    repositoryUpdate.mockResolvedValue({ affected: 0 });
    findOne.mockResolvedValue(null);

    await expect(
      service.complete('missing', DispenseStatus.FAILED),
    ).rejects.toThrow('Dispense request not found');
  });

  it('rejects a proof key that is not a bounded feeder mp4', async () => {
    await expect(
      service.complete(
        'req-1',
        DispenseStatus.READY,
        `feeder/${'a'.repeat(1100)}.mp4`,
      ),
    ).rejects.toThrow('Proof key must be a feeder mp4');
    expect(repositoryUpdate).not.toHaveBeenCalled();
  });

  it('rejects a proof key that escapes the feeder prefix', async () => {
    await expect(
      service.complete(
        'req-1',
        DispenseStatus.READY,
        'feeder/../secrets/not-a-clip.mp4',
      ),
    ).rejects.toThrow('Proof key must be a feeder mp4');
    expect(repositoryUpdate).not.toHaveBeenCalled();
  });

  it('claims relay work without changing proof status', async () => {
    rows.push({
      id: 'req-1',
      status: DispenseStatus.REQUESTED,
      relayFiredAt: null,
      relayClaimedAt: null,
    } as DispenseRequest);
    const execute = jest.fn().mockResolvedValue({ affected: 1 });
    const updateBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute,
    };
    (manager.createQueryBuilder as jest.Mock)
      .mockReturnValueOnce(queryBuilder)
      .mockReturnValueOnce(updateBuilder);

    const result = await service.claimNextRelay();

    expect(result?.id).toBe('req-1');
    expect(result?.status).toBe(DispenseStatus.REQUESTED);
    expect(result?.relayClaimedAt).toBeInstanceOf(Date);
    expect(queryBuilder.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(queryBuilder.setOnLocked).toHaveBeenCalledWith('skip_locked');
    expect(queryBuilder.where).toHaveBeenCalledWith(
      'request.relayFiredAt IS NULL',
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      'request.createdAt > :createdAfter',
      expect.objectContaining({ createdAfter: expect.any(Date) }),
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      '(request.relayClaimedAt IS NULL OR request.relayClaimedAt < :staleBefore)',
      expect.objectContaining({ staleBefore: expect.any(Date) }),
    );
    expect(execute).toHaveBeenCalled();
  });

  it('reclaims a stale relay claim that never fired', async () => {
    rows.push({
      id: 'stale-relay',
      status: DispenseStatus.RECORDING,
      relayFiredAt: null,
      relayClaimedAt: new Date(Date.now() - 10 * 60 * 1000),
    } as DispenseRequest);
    const execute = jest.fn().mockResolvedValue({ affected: 1 });
    const updateBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute,
    };
    (manager.createQueryBuilder as jest.Mock)
      .mockReturnValueOnce(queryBuilder)
      .mockReturnValueOnce(updateBuilder);

    const result = await service.claimNextRelay();

    expect(result?.id).toBe('stale-relay');
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      '(request.relayClaimedAt IS NULL OR request.relayClaimedAt < :staleBefore)',
      expect.objectContaining({ staleBefore: expect.any(Date) }),
    );
  });

  it('returns null when no relay work is waiting', async () => {
    rows.push(null);
    await expect(service.claimNextRelay()).resolves.toBeNull();
  });

  it('returns null when a concurrent relay fire beats the claim write', async () => {
    rows.push({
      id: 'req-1',
      status: DispenseStatus.READY,
      relayFiredAt: null,
    } as DispenseRequest);
    const execute = jest.fn().mockResolvedValue({ affected: 0 });
    const updateBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute,
    };
    (manager.createQueryBuilder as jest.Mock)
      .mockReturnValueOnce(queryBuilder)
      .mockReturnValueOnce(updateBuilder);

    await expect(service.claimNextRelay()).resolves.toBeNull();
  });

  it('acks a claimed relay pulse', async () => {
    const firedAt = new Date('2026-11-29T20:00:00.000Z');
    repositoryUpdateBuilder.execute.mockResolvedValue({ affected: 1 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.RECORDING,
      relayClaimedAt: new Date('2026-11-29T19:59:00.000Z'),
      relayFiredAt: firedAt,
    });

    const result = await service.completeRelay('req-1');

    expect(result.relayFiredAt).toEqual(firedAt);
    expect(repositoryUpdateBuilder.execute).toHaveBeenCalled();
  });

  it('rejects relay ack when the row was never claimed', async () => {
    repositoryUpdateBuilder.execute.mockResolvedValue({ affected: 0 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.REQUESTED,
      relayClaimedAt: null,
      relayFiredAt: null,
    });

    await expect(service.completeRelay('req-1')).rejects.toThrow(
      'Dispense relay was not claimed',
    );
  });

  it('rejects relay ack when already fired', async () => {
    repositoryUpdateBuilder.execute.mockResolvedValue({ affected: 0 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.READY,
      relayClaimedAt: new Date(),
      relayFiredAt: new Date(),
    });

    await expect(service.completeRelay('req-1')).rejects.toThrow(
      'Relay already fired for this dispense',
    );
  });

  it('rejects relay ack after the eligibility window expires', async () => {
    repositoryUpdateBuilder.execute.mockResolvedValue({ affected: 0 });
    findOne.mockResolvedValue({
      id: 'req-1',
      status: DispenseStatus.READY,
      relayClaimedAt: new Date(),
      relayFiredAt: null,
      createdAt: new Date(Date.now() - 10 * 60 * 1000),
    });

    await expect(service.completeRelay('req-1')).rejects.toThrow(
      'Dispense relay eligibility window expired',
    );
    expect(repositoryUpdateBuilder.andWhere).toHaveBeenCalledWith(
      'createdAt > :createdAfter',
      expect.objectContaining({ createdAfter: expect.any(Date) }),
    );
  });
});
