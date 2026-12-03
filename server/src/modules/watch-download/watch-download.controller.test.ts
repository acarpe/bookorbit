import { mkdtemp, rm, stat, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Readable } from 'stream';

import { fileValidators, type FileValidators } from '../../common/utils/file-range.utils';
import { WatchDownloadController } from './watch-download.controller';

describe('WatchDownloadController.downloadFile', () => {
  const watchDownloads = { authorize: vi.fn() };
  const bookService = { getFileInfo: vi.fn() };
  const controller = new WatchDownloadController(watchDownloads as any, bookService as any, {} as any);

  let directory: string;
  let path: string;
  const size = 10;
  const mtime = new Date(1_700_000_000_000);
  let validators: FileValidators;
  let replies: ReturnType<typeof makeReply>[];

  function makeReply() {
    const reply = { header: vi.fn(), type: vi.fn(), status: vi.fn(), send: vi.fn() };
    reply.header.mockReturnValue(reply);
    reply.status.mockReturnValue(reply);
    replies.push(reply);
    return reply;
  }

  async function sentBytes(reply: ReturnType<typeof makeReply>): Promise<string | undefined> {
    const payload = reply.send.mock.calls.at(-1)?.[0] as Readable | undefined;
    if (!payload) return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of payload) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString();
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    directory = await mkdtemp(join(tmpdir(), 'watch-download-'));
    path = join(directory, 'book.m4b');
    await writeFile(path, '0123456789');
    await utimes(path, mtime, mtime);
    const { mtimeNs, ino } = await stat(path, { bigint: true });
    validators = fileValidators({ id: 41, size, mtimeNs, ino });
    replies = [];
    watchDownloads.authorize.mockResolvedValue({ id: 7 });
    bookService.getFileInfo.mockResolvedValue({ path, size, mtimeMs: mtime.getTime(), format: 'M4B' });
  });

  afterEach(async () => {
    for (const reply of replies) await sentBytes(reply);
    await rm(directory, { recursive: true, force: true });
  });

  it('sends validators so an interrupted download can resume', async () => {
    const reply = makeReply();

    await controller.downloadFile(41, 'Bearer ticket', undefined, reply as any);

    expect(reply.header).toHaveBeenCalledWith('Accept-Ranges', 'bytes');
    expect(reply.header).toHaveBeenCalledWith('ETag', validators.etag);
    expect(reply.header).toHaveBeenCalledWith('Last-Modified', validators.lastModified);
    expect(reply.header).toHaveBeenCalledWith('Content-Length', size);
    expect(reply.type).toHaveBeenCalledWith('audio/mp4');
    expect(reply.status).not.toHaveBeenCalled();
    expect(await sentBytes(reply)).toBe('0123456789');
  });

  it('resumes from the offset when If-Range matches the file', async () => {
    const reply = makeReply();

    await controller.downloadFile(41, 'Bearer ticket', 'bytes=4-', reply as any, validators.etag);

    expect(reply.status).toHaveBeenCalledWith(206);
    expect(reply.header).toHaveBeenCalledWith('Content-Range', 'bytes 4-9/10');
    expect(reply.header).toHaveBeenCalledWith('Content-Length', 6);
    expect(await sentBytes(reply)).toBe('456789');
  });

  it('sends the whole file when If-Range carries a date instead of the ETag', async () => {
    const reply = makeReply();

    await controller.downloadFile(41, 'Bearer ticket', 'bytes=4-', reply as any, validators.lastModified);

    expect(reply.status).not.toHaveBeenCalled();
    expect(await sentBytes(reply)).toBe('0123456789');
  });

  it('sends the whole file when If-Range names an older copy', async () => {
    const reply = makeReply();

    await controller.downloadFile(41, 'Bearer ticket', 'bytes=4-', reply as any, '"an-older-file"');

    expect(reply.status).not.toHaveBeenCalled();
    expect(reply.header).toHaveBeenCalledWith('Content-Length', size);
    expect(reply.header).not.toHaveBeenCalledWith('Content-Range', expect.anything());
  });

  it('still serves a plain Range request from a client that sends no If-Range', async () => {
    const reply = makeReply();

    await controller.downloadFile(41, 'Bearer ticket', 'bytes=0-3', reply as any);

    expect(reply.status).toHaveBeenCalledWith(206);
    expect(reply.header).toHaveBeenCalledWith('Content-Range', 'bytes 0-3/10');
  });

  it('refuses a range past the end of the file', async () => {
    const reply = makeReply();

    await controller.downloadFile(41, 'Bearer ticket', 'bytes=10-', reply as any);

    expect(reply.status).toHaveBeenCalledWith(416);
    expect(reply.header).toHaveBeenCalledWith('Content-Range', 'bytes */10');
  });
});
