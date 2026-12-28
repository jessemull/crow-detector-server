import { Injectable } from '@nestjs/common';
import { ReportStatusDto } from '../dto/report-status.dto';

export const STATUS_STALE_MS = 3 * 60 * 1000;

export type ReportingDevice = 'pi-porch' | 'pi-feeder';

export type ShelterState =
  'checking' | 'online' | 'offline' | 'camera-down' | 'upload-failing';

export type FeederState =
  'checking' | 'offline' | 'closed' | 'button-down' | 'ready';

interface Report extends ReportStatusDto {
  receivedAt: number;
}

/**
 * Last check-in per device, held in memory. One ECS task serves the API, and
 * each recorder resends its whole state every minute, so a restart is reported
 * as "checking" until then.
 */
@Injectable()
export class DeviceStatusService {
  private readonly reports = new Map<ReportingDevice, Report>();
  private readonly startedAt = Date.now();
  private relaySeenAt: number | null = null;

  recordReport(
    device: ReportingDevice,
    report: ReportStatusDto,
    now = Date.now(),
  ): void {
    this.reports.set(device, { ...report, receivedAt: now });
  }

  recordRelaySeen(now = Date.now()): void {
    this.relaySeenAt = now;
  }

  shelter(now = Date.now()): {
    state: ShelterState;
    lastUploadAt: string | null;
  } {
    const report = this.reports.get('pi-porch');
    const lastUploadAt = report?.lastUploadAt ?? null;

    if (!report || !this.isFresh(report.receivedAt, now)) {
      const state = !report && this.isStarting(now) ? 'checking' : 'offline';
      return { state, lastUploadAt };
    }
    if (!report.cameraStreaming) {
      return { state: 'camera-down', lastUploadAt };
    }
    if (report.lastUploadOk === false) {
      return { state: 'upload-failing', lastUploadAt };
    }
    return { state: 'online', lastUploadAt };
  }

  feeder(now = Date.now()): { state: FeederState } {
    const report = this.reports.get('pi-feeder');

    if (!report || !this.isFresh(report.receivedAt, now)) {
      return {
        state: !report && this.isStarting(now) ? 'checking' : 'offline',
      };
    }
    if (!report.cameraStreaming) {
      return { state: 'closed' };
    }
    if (this.relaySeenAt === null && this.isStarting(now)) {
      return { state: 'checking' };
    }
    if (this.relaySeenAt === null || !this.isFresh(this.relaySeenAt, now)) {
      return { state: 'button-down' };
    }
    return { state: 'ready' };
  }

  private isFresh(seenAt: number, now: number): boolean {
    return now - seenAt <= STATUS_STALE_MS;
  }

  private isStarting(now: number): boolean {
    return now - this.startedAt <= STATUS_STALE_MS;
  }
}
