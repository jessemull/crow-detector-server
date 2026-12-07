#!/usr/bin/env ts-node
/**
 * One-time seed of porch_clip_total from every porch/*.mp4 currently in S3.
 * No-ops when the total row already exists. Apply porch-clip-count.sql first.
 *
 * Usage (through the bastion tunnel, with env for that database + bucket):
 *   S3_BUCKET_NAME=crow-detector-images-prod npm run db:seed-porch-count
 */
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { config } from 'dotenv';
import { DataSource } from 'typeorm';
import { s3ClientOptions } from '../../src/common/aws/client-options';
import { createLogger } from '../../src/common/logger/logger.config';
import { buildRdsSslOptions } from '../../src/config/rds-ca';
import { PorchClipSeen } from '../../src/porch/entity/porch-clip-seen.entity';
import { PorchClipTotal } from '../../src/porch/entity/porch-clip-total.entity';
import { PORCH_CLIP_TOTAL_ID } from '../../src/porch/services/porch-clip-count.service';

config();

const PORCH_PREFIX = 'porch/';

function postgresSsl(): { rejectUnauthorized: boolean; ca?: string } {
  const isProdLike =
    process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'prod';
  return buildRdsSslOptions(
    isProdLike || process.env.SSL_REJECT_UNAUTHORIZED !== 'false',
  );
}

async function listPorchMp4Keys(
  bucket: string,
  region: string,
): Promise<string[]> {
  const client = new S3Client(s3ClientOptions(region));
  const keys: string[] = [];
  let continuationToken: string | undefined;

  do {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: PORCH_PREFIX,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      }),
    );
    for (const object of response.Contents || []) {
      const key = object.Key;
      if (typeof key === 'string' && key.toLowerCase().endsWith('.mp4')) {
        keys.push(key);
      }
    }
    continuationToken = response.IsTruncated
      ? response.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return keys;
}

async function seedPorchClipCount(): Promise<void> {
  const logger = createLogger('SeedPorchClipCount');
  const bucket = process.env.S3_BUCKET_NAME;
  const region = process.env.AWS_REGION || 'us-west-2';

  if (!bucket) {
    throw new Error('S3_BUCKET_NAME is required');
  }

  const dataSource = new DataSource({
    type: 'postgres',
    host: process.env.RDS_HOST,
    port: parseInt(process.env.RDS_PORT || '5432', 10),
    username: process.env.RDS_USERNAME,
    password: process.env.RDS_PASSWORD,
    database: process.env.RDS_DATABASE,
    entities: [PorchClipTotal, PorchClipSeen],
    synchronize: false,
    ssl: postgresSsl(),
  });

  await dataSource.initialize();
  try {
    const existing = await dataSource.getRepository(PorchClipTotal).findOne({
      where: { id: PORCH_CLIP_TOTAL_ID },
    });
    if (existing) {
      logger.info(
        { total: existing.total, bucket },
        'porch_clip_total already exists; leaving it alone',
      );
      return;
    }

    const keys = await listPorchMp4Keys(bucket, region);
    logger.info({ bucket, keyCount: keys.length }, 'Listed porch mp4 objects');

    await dataSource.transaction(async (manager) => {
      if (keys.length > 0) {
        await manager
          .createQueryBuilder()
          .insert()
          .into(PorchClipSeen)
          .values(keys.map((objectKey) => ({ objectKey })))
          .orIgnore()
          .execute();
      }
      await manager.insert(PorchClipTotal, {
        id: PORCH_CLIP_TOTAL_ID,
        total: keys.length,
      });
    });

    logger.info(
      { bucket, total: keys.length },
      'Seeded porch_clip_total from S3',
    );
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
}

if (require.main === module) {
  seedPorchClipCount().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
