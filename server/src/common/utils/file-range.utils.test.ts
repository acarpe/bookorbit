import { NotFoundException } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { mkdtemp, rename, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MTIME_SETTLE_MS,
  fileValidators,
  openFileForResponse,
  parseSingleByteRange,
  planFileResponse,
  requestConditionalHeaders,
  sendFileResponse,
  sendOpenedFile,
  type FileIdentity,
} from './file-range.utils';

const SIZE = 1000;
const MTIME_MS = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
const MTIME_NS = BigInt(MTIME_MS) * 1_000_000n + 123_456n;
const SETTLED = MTIME_MS + 60_000;
const IDENTITY: FileIdentity = { id: 42, size: SIZE, mtimeNs: MTIME_NS, ino: 9_007_199_254_740_993n };
const validators = fileValidators(IDENTITY, SETTLED);

describe('fileValidators', () => {
  it('builds a strong quoted ETag and an HTTP-date Last-Modified once the file has settled', () => {
    expect(validators.etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(validators.lastModified).toBe('Fri, 02 Jan 2026 03:04:05 GMT');
  });

  it('is stable for the same file and changes with its id, size, mtime to the nanosecond, or inode', () => {
    expect(fileValidators({ ...IDENTITY }, SETTLED + 1).etag).toBe(validators.etag);
    expect(fileValidators({ ...IDENTITY, id: 43 }, SETTLED).etag).not.toBe(validators.etag);
    expect(fileValidators({ ...IDENTITY, size: SIZE + 1 }, SETTLED).etag).not.toBe(validators.etag);
    expect(fileValidators({ ...IDENTITY, mtimeNs: MTIME_NS + 1n }, SETTLED).etag).not.toBe(validators.etag);
    expect(fileValidators({ ...IDENTITY, ino: IDENTITY.ino + 1n }, SETTLED).etag).not.toBe(validators.etag);
  });

  it('mints a weak tag within MTIME_SETTLE_MS of the write, distinct from the tag the file settles into', () => {
    const unsettled = fileValidators(IDENTITY, MTIME_MS + MTIME_SETTLE_MS - 1);
    expect(unsettled.etag).toMatch(/^W\/"[0-9a-f]{64}-unsettled"$/);
    expect(unsettled.etag.slice(2)).not.toBe(validators.etag);
    expect(fileValidators(IDENTITY, MTIME_MS + MTIME_SETTLE_MS).etag).toBe(validators.etag);
  });
});

describe('parseSingleByteRange', () => {
  it('serves a closed range', () => {
    expect(parseSingleByteRange('bytes=10-19', SIZE)).toEqual({ kind: 'partial', start: 10, end: 19 });
  });

  it('serves an open-ended range to the last byte', () => {
    expect(parseSingleByteRange('bytes=900-', SIZE)).toEqual({ kind: 'partial', start: 900, end: 999 });
  });

  it('clamps an end past the file instead of rejecting it', () => {
    expect(parseSingleByteRange('bytes=900-5000', SIZE)).toEqual({ kind: 'partial', start: 900, end: 999 });
    expect(parseSingleByteRange('bytes=0-999', SIZE)).toEqual({ kind: 'partial', start: 0, end: 999 });
  });

  it('serves suffix ranges as the last N bytes', () => {
    expect(parseSingleByteRange('bytes=-100', SIZE)).toEqual({ kind: 'partial', start: 900, end: 999 });
    expect(parseSingleByteRange('bytes=-5000', SIZE)).toEqual({ kind: 'partial', start: 0, end: 999 });
  });

  it('rejects ranges that start at or past the end, and an empty suffix', () => {
    expect(parseSingleByteRange('bytes=1000-', SIZE)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=1000-1200', SIZE)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=-0', SIZE)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(parseSingleByteRange('bytes=-10', 0)).toEqual({ kind: 'unsatisfiable' });
  });

  it('ignores malformed, inverted, multi-range and foreign-unit headers', () => {
    for (const header of ['bytes=', 'bytes=-', 'bytes=abc-', 'bytes=20-10', 'bytes=0-1,5-6', 'items=0-1', 'pages 0-1', 'xbytes=0-1']) {
      expect(parseSingleByteRange(header, SIZE)).toBeNull();
    }
  });

  it('accepts the unit case-insensitively and tolerates surrounding whitespace', () => {
    expect(parseSingleByteRange(' Bytes=0-0 ', SIZE)).toEqual({ kind: 'partial', start: 0, end: 0 });
  });
});

describe('planFileResponse', () => {
  const unsettled = fileValidators(IDENTITY, MTIME_MS + 500);

  it('sends the whole file when no range is asked for', () => {
    expect(planFileResponse(SIZE, validators, {})).toEqual({ kind: 'full' });
    expect(planFileResponse(SIZE, validators, { range: '' })).toEqual({ kind: 'full' });
  });

  it('serves a range without If-Range', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-' })).toEqual({ kind: 'partial', start: 500, end: 999 });
  });

  it('resumes when If-Range carries the current ETag', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-', ifRange: validators.etag })).toEqual({
      kind: 'partial',
      start: 500,
      end: 999,
    });
  });

  it('never resumes from an HTTP date, not even the current Last-Modified', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-', ifRange: validators.lastModified })).toEqual({ kind: 'full' });
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-', ifRange: 'not a date' })).toEqual({ kind: 'full' });
  });

  it('sends the whole file when If-Range names an older ETag', () => {
    const older = fileValidators({ ...IDENTITY, mtimeNs: MTIME_NS - 60_000_000_000n }, SETTLED);
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-', ifRange: older.etag })).toEqual({ kind: 'full' });
  });

  it('never resumes from a weak If-Range tag', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-', ifRange: `W/${validators.etag}` })).toEqual({ kind: 'full' });
  });

  it('never resumes a file that has not settled, even from the tag it was just given', () => {
    expect(planFileResponse(SIZE, unsettled, { range: 'bytes=500-', ifRange: unsettled.etag })).toEqual({ kind: 'full' });
  });

  it('treats a repeated If-Range, joined by a comma, as unmet', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=500-', ifRange: `${validators.etag}, ${validators.etag}` })).toEqual({
      kind: 'full',
    });
  });

  it('sends the whole file rather than 416 when a stale If-Range resumes past the new end', () => {
    const older = fileValidators({ ...IDENTITY, size: 5000 }, SETTLED);
    expect(planFileResponse(SIZE, validators, { range: 'bytes=4000-', ifRange: older.etag })).toEqual({ kind: 'full' });
  });

  it('answers 416 for an unsatisfiable range that If-Range still validates', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=4000-', ifRange: validators.etag })).toEqual({ kind: 'unsatisfiable' });
  });

  it('sends the whole file for a range it ignores', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=0-1,5-6' })).toEqual({ kind: 'full' });
  });

  it('answers 304 when If-None-Match lists the current ETag on a plain GET', () => {
    expect(planFileResponse(SIZE, validators, { ifNoneMatch: validators.etag })).toEqual({ kind: 'not-modified' });
    expect(planFileResponse(SIZE, validators, { ifNoneMatch: `"other", W/${validators.etag}` })).toEqual({ kind: 'not-modified' });
    expect(planFileResponse(SIZE, validators, { ifNoneMatch: '*' })).toEqual({ kind: 'not-modified' });
  });

  it('sends the file when If-None-Match does not match', () => {
    expect(planFileResponse(SIZE, validators, { ifNoneMatch: '"other"' })).toEqual({ kind: 'full' });
  });

  it('never answers 304 for a file that has not settled', () => {
    expect(planFileResponse(SIZE, unsettled, { ifNoneMatch: unsettled.etag })).toEqual({ kind: 'full' });
    expect(planFileResponse(SIZE, unsettled, { ifNoneMatch: '*' })).toEqual({ kind: 'full' });
  });

  it('does not revalidate a copy fetched before the file settled', () => {
    expect(planFileResponse(SIZE, validators, { ifNoneMatch: unsettled.etag })).toEqual({ kind: 'full' });
  });

  it('keeps serving ranges when If-None-Match accompanies a Range header', () => {
    expect(planFileResponse(SIZE, validators, { range: 'bytes=0-9', ifNoneMatch: validators.etag })).toEqual({
      kind: 'partial',
      start: 0,
      end: 9,
    });
  });

  it('ignores If-Range without a Range header', () => {
    expect(planFileResponse(SIZE, validators, { ifRange: '"stale"' })).toEqual({ kind: 'full' });
  });
});

describe('requestConditionalHeaders', () => {
  it('reads Range, If-Range and If-None-Match and joins a repeated header', () => {
    const reply = { request: { headers: { range: 'bytes=0-', 'if-range': ['"a"', '"a"'], 'if-none-match': '"b"' } } } as unknown as FastifyReply;
    expect(requestConditionalHeaders(reply)).toEqual({ range: 'bytes=0-', ifRange: '"a", "a"', ifNoneMatch: '"b"' });
  });
});

interface FakeReply {
  statusCode: number;
  headers: Record<string, unknown>;
  body: Promise<Buffer | undefined>;
}

function fakeReply(requestHeaders: Record<string, string> = {}): { reply: FastifyReply; state: FakeReply } {
  const state: FakeReply = { statusCode: 200, headers: {}, body: Promise.resolve(undefined) };
  const reply = {
    request: { headers: requestHeaders },
    header(name: string, value: unknown) {
      state.headers[name] = value;
      return reply;
    },
    status(code: number) {
      state.statusCode = code;
      return reply;
    },
    send(payload?: Readable) {
      state.body = payload ? readAll(payload) : Promise.resolve(undefined);
      return reply;
    },
  };
  return { reply: reply as unknown as FastifyReply, state };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

describe('sending a file', () => {
  const content = Buffer.from('0123456789abcdefghij');
  let root: string;
  let path: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'file-range-'));
    path = join(root, 'book.epub');
    await writeFile(path, content);
    const past = new Date(Date.now() - 60_000);
    await utimes(path, past, past);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('streams the whole file with validators and its length', async () => {
    const { reply, state } = fakeReply();
    await expect(sendFileResponse(reply, { id: 7, path }, {})).resolves.toEqual({ status: 200, size: content.length });
    expect(state.headers).toMatchObject({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache', 'Content-Length': content.length });
    expect(state.headers.ETag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(await state.body).toEqual(content);
  });

  it('serves a validated range from the same descriptor', async () => {
    const first = fakeReply();
    await sendFileResponse(first.reply, { id: 7, path }, {});
    await first.state.body;
    const etag = first.state.headers.ETag as string;

    const { reply, state } = fakeReply();
    await expect(sendFileResponse(reply, { id: 7, path }, { range: 'bytes=10-', ifRange: etag })).resolves.toEqual({
      status: 206,
      size: content.length,
    });
    expect(state.statusCode).toBe(206);
    expect(state.headers).toMatchObject({ 'Content-Range': `bytes 10-19/${content.length}`, 'Content-Length': 10, ETag: etag });
    expect(await state.body).toEqual(content.subarray(10));
  });

  it('serves the file it opened, with that file validators, after the path is replaced', async () => {
    const opened = await openFileForResponse(7, path);
    await rename(path, join(root, 'old.epub'));
    await writeFile(path, Buffer.from('a replacement of a different length'));

    const { reply, state } = fakeReply();
    await sendOpenedFile(reply, opened, {});
    expect(state.headers['Content-Length']).toBe(content.length);
    expect(await state.body).toEqual(content);

    const replaced = fakeReply();
    await sendFileResponse(replaced.reply, { id: 7, path }, {});
    await replaced.state.body;
    expect(replaced.state.headers.ETag).not.toBe(state.headers.ETag);
  });

  it('closes the descriptor and runs onClose when no body goes out', async () => {
    const opened = await openFileForResponse(7, path);
    const close = vi.spyOn(opened.handle, 'close');
    const onClose = vi.fn();
    const { reply, state } = fakeReply();
    await expect(sendOpenedFile(reply, opened, { range: 'bytes=500-' }, onClose)).resolves.toEqual({ status: 416, size: content.length });
    expect(state.headers['Content-Range']).toBe(`bytes */${content.length}`);
    expect(close).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('runs onClose once the body stream has been read', async () => {
    const onClose = vi.fn();
    const { reply, state } = fakeReply();
    await sendOpenedFile(reply, await openFileForResponse(7, path), {}, onClose);
    expect(onClose).not.toHaveBeenCalled();
    await state.body;
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('sends the whole file without validators when ranges are not on offer', async () => {
    const { reply, state } = fakeReply();
    await expect(sendOpenedFile(reply, await openFileForResponse(7, path), null)).resolves.toEqual({ status: 200, size: content.length });
    expect(state.headers).toEqual({ 'Accept-Ranges': 'none', 'Content-Length': content.length });
    expect(await state.body).toEqual(content);
  });

  it('answers 404 for a file missing on disk', async () => {
    await expect(sendFileResponse(fakeReply().reply, { id: 7, path: join(root, 'missing.epub') }, {})).rejects.toBeInstanceOf(NotFoundException);
  });
});
