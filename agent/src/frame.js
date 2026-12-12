'use strict';

// Binary streaming frame protocol v1 shared verbatim between relay/ and agent/.
// Header layout (10 bytes, big-endian):
//   byte 0     : uint8  version (0x01)
//   byte 1     : uint8  frameType
//   bytes 2..5 : uint32 streamId (1..0xffffffff)
//   bytes 6..9 : uint32 payloadLength
//   bytes 10.. : raw payload bytes

const FRAME_VERSION = 1;
const HEADER_SIZE = 10;
const CHUNK_SIZE = 32 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;

const FRAME_TYPE = Object.freeze({
  HTTP_HEAD: 0x01,
  HTTP_BODY: 0x02,
  HTTP_END: 0x03,
  HTTP_ABORT: 0x04,
});

const EMPTY_BUFFER = Buffer.alloc(0);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function encodeFrame(frameType, streamId, payload) {
  const body =
    payload == null
      ? EMPTY_BUFFER
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload);

  const frame = Buffer.allocUnsafe(HEADER_SIZE + body.length);
  frame.writeUInt8(FRAME_VERSION, 0);
  frame.writeUInt8(frameType, 1);
  frame.writeUInt32BE(streamId >>> 0, 2);
  frame.writeUInt32BE(body.length >>> 0, 6);
  if (body.length > 0) {
    body.copy(frame, HEADER_SIZE);
  }
  return frame;
}

function encodeHeadFrame(streamId, meta) {
  const payload = Buffer.from(JSON.stringify(meta), 'utf8');
  if (payload.length > MAX_HEAD_BYTES) {
    throw new Error(`HTTP_HEAD metadata exceeds ${MAX_HEAD_BYTES} bytes`);
  }
  return encodeFrame(FRAME_TYPE.HTTP_HEAD, streamId, payload);
}

function encodeAbortFrame(streamId, reason) {
  const text = reason ? String(reason).slice(0, 256) : '';
  return encodeFrame(FRAME_TYPE.HTTP_ABORT, streamId, text ? Buffer.from(text, 'utf8') : EMPTY_BUFFER);
}

function decodeFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < HEADER_SIZE) {
    throw new Error('Truncated tunnel frame header');
  }
  const version = buf.readUInt8(0);
  if (version !== FRAME_VERSION) {
    throw new Error(`Unsupported tunnel frame version: ${version}`);
  }
  const frameType = buf.readUInt8(1);
  const streamId = buf.readUInt32BE(2);
  const payloadLength = buf.readUInt32BE(6);
  if (buf.length !== HEADER_SIZE + payloadLength) {
    throw new Error('Tunnel frame payload length mismatch');
  }
  return {
    version,
    frameType,
    streamId,
    payload: payloadLength > 0 ? buf.subarray(HEADER_SIZE) : EMPTY_BUFFER,
  };
}

function decodeHeadPayload(payload) {
  if (payload.length > MAX_HEAD_BYTES) {
    throw new Error(`HTTP_HEAD metadata exceeds ${MAX_HEAD_BYTES} bytes`);
  }
  const meta = JSON.parse(payload.toString('utf8'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('Invalid HTTP_HEAD metadata');
  }
  return meta;
}

function filterHeaders(rawHeaders, stripExtra = []) {
  const extra = new Set(stripExtra.map((h) => h.toLowerCase()));
  const connectionHeader = rawHeaders && rawHeaders.connection;
  if (typeof connectionHeader === 'string') {
    for (const token of connectionHeader.split(',')) {
      const name = token.trim().toLowerCase();
      if (name) extra.add(name);
    }
  }
  const out = {};
  if (!rawHeaders) return out;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extra.has(lower)) continue;
    out[lower] = value;
  }
  return out;
}

module.exports = {
  CHUNK_SIZE,
  EMPTY_BUFFER,
  FRAME_TYPE,
  FRAME_VERSION,
  HEADER_SIZE,
  MAX_HEAD_BYTES,
  decodeFrame,
  decodeHeadPayload,
  encodeAbortFrame,
  encodeFrame,
  encodeHeadFrame,
  filterHeaders,
};
