import { NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import type { FastifyReply } from 'fastify';

export interface FileValidators {
  etag: string;
  lastModified: string;
}

export interface FileConditionalHeaders {
  range?: string;
  ifRange?: string;
  ifNoneMatch?: string;
}

export type FileResponsePlan =
  { kind: 'full' } | { kind: 'partial'; start: number; end: number } | { kind: 'not-modified' } | { kind: 'unsatisfiable' };

/**
 * What the validators are built from: one `stat({ bigint: true })` of the descriptor being served.
 * Nanosecond mtimes are past `Number.MAX_SAFE_INTEGER`, so they and the inode stay bigint.
 */
export interface FileIdentity {
  id: number;
  size: number;
  mtimeNs: bigint;
  ino: bigint;
}

export interface OpenedFile {
  handle: FileHandle;
  identity: FileIdentity;
}

export interface FileResponseOutcome {
  status: 200 | 206 | 304 | 416;
  size: number;
}

/**
 * Many mounts record mtime in whole seconds, FAT and exFAT in two, so a same-size rewrite inside
 * that tick keeps the mtime an earlier read saw.
 */
export const MTIME_SETTLE_MS = 2000;

const SINGLE_BYTE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * Range responses and resumed downloads splice byte offsets, so the tag must change whenever the
 * bytes can. Size and mtime both survive a same-length rewrite within one tick; the inode moves with
 * every atomic replace. The tick guard has to run when the tag is minted: a resume seconds after a
 * same-tick rewrite would pass any check made when comparing. So a file written in the last
 * MTIME_SETTLE_MS gets a weak tag that never validates anything, not even the strong tag it settles into.
 */
export function fileValidators(file: FileIdentity, now: number = Date.now()): FileValidators {
  const mtimeMs = Number(file.mtimeNs / 1_000_000n);
  const digest = createHash('sha256').update(`${file.id}:${file.size}:${file.mtimeNs}:${file.ino}`).digest('hex');
  return {
    etag: now - mtimeMs >= MTIME_SETTLE_MS ? `"${digest}"` : `W/"${digest}-unsettled"`,
    lastModified: new Date(mtimeMs).toUTCString(),
  };
}

export function planFileResponse(size: number, validators: FileValidators, headers: FileConditionalHeaders): FileResponsePlan {
  const range = headers.range?.trim();
  if (!range) {
    return isStrong(validators.etag) && headers.ifNoneMatch !== undefined && matchesAnyEntityTag(headers.ifNoneMatch, validators.etag)
      ? { kind: 'not-modified' }
      : { kind: 'full' };
  }
  // A stale If-Range means the client's partial copy belongs to an older file: send all of it.
  if (headers.ifRange !== undefined && !ifRangeMatches(headers.ifRange, validators)) return { kind: 'full' };
  return parseSingleByteRange(range, size) ?? { kind: 'full' };
}

/**
 * RFC 9110 single byte range. Returns null for anything this server chooses to ignore (other units,
 * multiple ranges, malformed or inverted specs), which the caller answers with the whole file.
 */
export function parseSingleByteRange(header: string, size: number): FileResponsePlan | null {
  const match = SINGLE_BYTE_RANGE.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match;
  if (!first && !last) return null;

  if (!first) {
    const suffixLength = Number(last);
    if (suffixLength === 0 || size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'partial', start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number(first);
  const end = last ? Number(last) : size - 1;
  if (last && end < start) return null;
  if (start >= size) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end: Math.min(end, size - 1) };
}

/**
 * The conditional headers of the request a reply answers. Node joins a repeated header with a comma,
 * which no single tag or range spec matches, so a repeated If-Range reads as unmet, never as absent.
 */
export function requestConditionalHeaders(reply: FastifyReply): FileConditionalHeaders {
  const headers = reply.request?.headers ?? {};
  return {
    range: singleHeader(headers.range),
    ifRange: singleHeader(headers['if-range']),
    ifNoneMatch: singleHeader(headers['if-none-match']),
  };
}

/**
 * Opens the file once. Both the validators and the body hang off this descriptor: statting the path
 * and opening it again leaves a window in which a rewrite swaps the file, and the response would
 * then advertise the old ETag and length while streaming the new bytes.
 */
export async function openFileForResponse(id: number, path: string): Promise<OpenedFile> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundException('File not found on disk');
    throw err;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    return { handle, identity: { id, size: Number(stats.size), mtimeNs: stats.mtimeNs, ino: stats.ino } };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

/**
 * Answers with an opened file and takes ownership of its descriptor: the body stream closes it, or
 * it is closed here when no body goes out. `onClose` runs once the response is done with the file,
 * which is when a temporary copy can be deleted. Null `headers` sends the whole file with no
 * validators, for bytes that are not the ones a Range on the same URL would have addressed.
 */
export async function sendOpenedFile(
  reply: FastifyReply,
  opened: OpenedFile,
  headers: FileConditionalHeaders | null,
  onClose?: () => void,
): Promise<FileResponseOutcome> {
  const { handle, identity } = opened;
  const { size } = identity;
  let handedOff = false;
  const stream = (start: number, end?: number) => {
    // `start` is explicit even for the whole file: a descriptor that was read first (to hash it, say)
    // would otherwise stream from wherever that read left it.
    const body = handle.createReadStream({ start, end });
    handedOff = true;
    if (onClose) body.once('close', onClose);
    try {
      reply.send(body);
    } catch (err) {
      body.destroy();
      throw err;
    }
  };
  try {
    if (headers === null) {
      reply.header('Accept-Ranges', 'none');
      reply.header('Content-Length', size);
      stream(0);
      return { status: 200, size };
    }

    const validators = fileValidators(identity);
    reply.header('Accept-Ranges', 'bytes');
    reply.header('ETag', validators.etag);
    reply.header('Last-Modified', validators.lastModified);
    reply.header('Cache-Control', 'private, no-cache');

    const plan = planFileResponse(size, validators, headers);
    if (plan.kind === 'not-modified') {
      reply.status(304).send();
      return { status: 304, size };
    }
    if (plan.kind === 'unsatisfiable') {
      reply.status(416).header('Content-Range', `bytes */${size}`).send();
      return { status: 416, size };
    }
    if (plan.kind === 'partial') {
      reply.status(206);
      reply.header('Content-Range', `bytes ${plan.start}-${plan.end}/${size}`);
      reply.header('Content-Length', plan.end - plan.start + 1);
      stream(plan.start, plan.end);
      return { status: 206, size };
    }
    reply.header('Content-Length', size);
    stream(0);
    return { status: 200, size };
  } finally {
    if (!handedOff) {
      await handle.close().catch(() => undefined);
      onClose?.();
    }
  }
}

export async function sendFileResponse(
  reply: FastifyReply,
  file: { id: number; path: string },
  headers: FileConditionalHeaders,
): Promise<FileResponseOutcome> {
  return sendOpenedFile(reply, await openFileForResponse(file.id, file.path), headers);
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(', ') : value;
}

/**
 * RFC 9110 strong comparison, so a weak tag on either side never matches. An HTTP date is refused
 * outright: it is only allowed where the date is itself a strong validator, and a filesystem second is not.
 */
function ifRangeMatches(ifRange: string, validators: FileValidators): boolean {
  return isStrong(validators.etag) && ifRange.trim() === validators.etag;
}

function isStrong(etag: string): boolean {
  return !etag.startsWith('W/');
}

function matchesAnyEntityTag(header: string, etag: string): boolean {
  const value = header.trim();
  if (value === '*') return true;
  const opaque = stripWeakPrefix(etag);
  return value.split(',').some((candidate) => stripWeakPrefix(candidate.trim()) === opaque);
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}
