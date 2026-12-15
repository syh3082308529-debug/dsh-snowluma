import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSpeechText } from '../dist/bridge/tts.js';

test('去掉标记与多余空白', () => {
  assert.equal(normalizeSpeechText('你好[sticker:笑死] 今天  怎么样', 100), '你好 今天 怎么样');
  assert.equal(normalizeSpeechText('喂[voice:在吗]', 100), '喂');
});

test('超长截断并加省略号', () => {
  const out = normalizeSpeechText('啊'.repeat(200), 10);
  assert.equal(out.length, 11);
  assert.ok(out.endsWith('…'));
});

test('纯标记返回空串', () => {
  assert.equal(normalizeSpeechText('[sticker:x]', 100), '');
});
