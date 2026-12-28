import { FastifyRequest } from 'fastify';

/** A request after the ECDSA guard has named the calling device. */
export type DeviceRequest = FastifyRequest & { deviceId?: string };
