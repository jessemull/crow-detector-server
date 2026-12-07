import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
  _Object,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { s3ClientOptions } from 'src/common/aws/client-options';
import { logger } from 'src/common/logger/logger.config';
import { PorchClipCountService } from './porch-clip-count.service';

export type PorchClipListItem = {
  name: string;
  recordedAt: string;
  playbackUrl: string;
  expiresAt: string;
};

export type PorchClipsResponse = {
  clips: PorchClipListItem[];
  totalCount: number;
};

const PLAYBACK_EXPIRES_SECONDS = 300;
const MAX_CLIPS = 50;
const PORCH_PREFIX = 'porch/';
/** Matches DeleteOldPorchClips (30 days) plus one day of clock skew. */
const PORCH_LIST_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

@Injectable()
export class PorchClipsService {
  private readonly s3Client: S3Client;
  private readonly bucketName: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly porchClipCountService: PorchClipCountService,
  ) {
    this.s3Client = new S3Client(
      s3ClientOptions(
        this.configService.get<string>('awsRegion') || 'us-west-2',
      ),
    );

    const bucketName = this.configService.get<string>('s3BucketName');
    if (!bucketName) {
      throw new Error('s3BucketName (S3_BUCKET_NAME) is required');
    }
    this.bucketName = bucketName;
  }

  async listClips(): Promise<PorchClipsResponse> {
    try {
      // Keys are porch/{timestamp}-… so ascending list order is oldest→newest.
      // Keep only the trailing window instead of buffering the whole prefix.
      const newest = await this.listNewestPorchObjects();
      const [clips, totalCount] = await Promise.all([
        Promise.all(
          [...newest].reverse().map((object) => this.toListItem(object)),
        ),
        this.porchClipCountService.getTotal(),
      ]);
      return { clips, totalCount };
    } catch (error) {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to list porch clips',
      );
      throw new InternalServerErrorException('Failed to list porch clips');
    }
  }

  private async listNewestPorchObjects(): Promise<_Object[]> {
    const newest: _Object[] = [];
    let continuationToken: string | undefined;

    do {
      const response = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: PORCH_PREFIX,
          StartAfter: `${PORCH_PREFIX}${Date.now() - PORCH_LIST_WINDOW_MS}`,
          ContinuationToken: continuationToken,
          MaxKeys: 1000,
        }),
      );

      for (const object of response.Contents || []) {
        if (!this.isMp4(object.Key)) {
          continue;
        }
        newest.push(object);
        if (newest.length > MAX_CLIPS) {
          newest.shift();
        }
      }

      continuationToken = response.IsTruncated
        ? response.NextContinuationToken
        : undefined;
    } while (continuationToken);

    return newest;
  }

  private async toListItem(object: _Object): Promise<PorchClipListItem> {
    const key = object.Key as string;
    const expiresAt = new Date(
      Date.now() + PLAYBACK_EXPIRES_SECONDS * 1000,
    ).toISOString();
    const playbackUrl = await getSignedUrl(
      this.s3Client,
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
      { expiresIn: PLAYBACK_EXPIRES_SECONDS },
    );

    return {
      name: key.slice(PORCH_PREFIX.length),
      recordedAt: (object.LastModified || new Date()).toISOString(),
      playbackUrl,
      expiresAt,
    };
  }

  private isMp4(key: string | undefined): key is string {
    return typeof key === 'string' && key.toLowerCase().endsWith('.mp4');
  }
}
