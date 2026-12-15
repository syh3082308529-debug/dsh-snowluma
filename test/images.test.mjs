import test from 'node:test';
import assert from 'node:assert/strict';
import { sniffImageMediaType, decodeBase64Uri, isHttpUrl } from '../dist/bridge/images.js';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);
const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

test('识别常见图片格式', () => {
  assert.equal(sniffImageMediaType(png), 'image/png');
  assert.equal(sniffImageMediaType(jpeg), 'image/jpeg');
  assert.equal(sniffImageMediaType(gif), 'image/gif');
  assert.equal(sniffImageMediaType(webp), 'image/webp');
});

test('不认识的格式返回 undefined', () => {
  assert.equal(sniffImageMediaType(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), undefined);
  assert.equal(sniffImageMediaType(new Uint8Array([0x89, 0x50])), undefined);
});

test('解 base64:// 前缀', () => {
  const decoded = decodeBase64Uri('base64://aGVsbG8=');
  assert.ok(decoded instanceof Uint8Array);
  assert.equal(Buffer.from(decoded).toString('utf8'), 'hello');
  assert.equal(decodeBase64Uri('https://x/y.png'), undefined);
});

test('识别 http(s) URL', () => {
  assert.equal(isHttpUrl('https://example.com/a.png'), true);
  assert.equal(isHttpUrl('HTTP://example.com/a.png'), true);
  assert.equal(isHttpUrl('C:\\tmp\\a.png'), false);
  assert.equal(isHttpUrl('base64://abc'), false);
});
