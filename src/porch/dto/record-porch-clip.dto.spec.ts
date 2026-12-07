import { validate } from 'class-validator';
import { RecordPorchClipDto } from './record-porch-clip.dto';

describe('RecordPorchClipDto', () => {
  it('accepts a porch mp4 object key', async () => {
    const dto = new RecordPorchClipDto();
    dto.key = 'porch/1731628800000-clip-20261114-210000.mp4';

    expect(await validate(dto)).toHaveLength(0);
  });

  it('requires a key', async () => {
    const dto = new RecordPorchClipDto();
    const errors = await validate(dto);
    expect(errors.some((error) => error.property === 'key')).toBe(true);
  });

  it('rejects keys outside porch/ or without .mp4', async () => {
    const dto = new RecordPorchClipDto();
    dto.key = 'feeder/clip.mp4';
    const errors = await validate(dto);
    expect(errors.some((error) => error.property === 'key')).toBe(true);
  });

  it('rejects path traversal segments', async () => {
    const dto = new RecordPorchClipDto();
    dto.key = 'porch/../secret.mp4';
    const errors = await validate(dto);
    expect(errors.some((error) => error.property === 'key')).toBe(true);
  });
});
