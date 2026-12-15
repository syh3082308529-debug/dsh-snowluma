import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutboundHandler } from '../dist/bridge/outbound.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = { textChunkLimit: 1500 };

function harness(resolve) {
  const sent = { text: [], stickers: [] };
  const record = { scope: 'group', peerId: '8888' };
  const bridge = { findBySessionId: (id) => (id === 's1' ? record : undefined) };
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge,
    send: async (scope, peerId, text) => sent.text.push({ scope, peerId, text }),
    sendSticker: async (scope, peerId, path) => sent.stickers.push({ scope, peerId, path }),
    stickers: { resolve, maxPerMessage: 1 },
  });
  return { handler, sent };
}

const assistant = (text) => ({
  id: 's1',
  event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } },
});

const tick = () => new Promise((r) => setTimeout(r, 20));

test('表情包标记：文本先发，图片后发', async () => {
  const { handler, sent } = harness((name) => (name === '笑死' ? '/tmp/xiao.png' : undefined));
  const { id, event } = assistant('行吧[sticker:笑死]那你说');
  handler({ id }, event);
  await tick();
  assert.deepEqual(sent.text.map((t) => t.text), ['行吧', '那你说']);
  assert.deepEqual(sent.stickers.map((s) => s.path), ['/tmp/xiao.png']);
});

test('last 由 resolver 决定', async () => {
  const { handler, sent } = harness((name, scope, peerId) =>
    name === 'last' && scope === 'group' && peerId === '8888' ? '/tmp/last.png' : undefined,
  );
  const { id, event } = assistant('[sticker:last]');
  handler({ id }, event);
  await tick();
  assert.deepEqual(sent.stickers.map((s) => s.path), ['/tmp/last.png']);
});

test('单条消息最多发 maxPerMessage 张', async () => {
  const { handler, sent } = harness(() => '/tmp/x.png');
  const { id, event } = assistant('[sticker:a][sticker:b]');
  handler({ id }, event);
  await tick();
  assert.equal(sent.stickers.length, 1);
});

test('不认识的标记被丢弃，不会漏成文字', async () => {
  const { handler, sent } = harness(() => undefined);
  const { id, event } = assistant('看看[sticker:不存在]这个');
  handler({ id }, event);
  await tick();
  assert.deepEqual(sent.text.map((t) => t.text), ['看看', '这个']);
  assert.equal(sent.stickers.length, 0);
});

test('空间点赞/评论标记：派发到对应动作', async () => {
  const calls = [];
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge: { findBySessionId: () => ({ scope: 'group', peerId: '8888' }) },
    send: async () => {},
    sendSticker: async () => {},
    sendQzone: async () => true,
    qzoneLike: async (tid) => {
      calls.push(['like', tid]);
      return true;
    },
    qzoneComment: async (tid, content) => {
      calls.push(['comment', tid, content]);
      return true;
    },
  });
  handler({ id: 's1' }, assistant('好[qzone_like:last][qzone_comment:t1|不错]').event);
  await tick();
  assert.deepEqual(calls, [
    ['like', 'last'],
    ['comment', 't1', '不错'],
  ]);
});

test('空间动态标记：触发发说说', async () => {
  const posted = [];
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge: { findBySessionId: () => ({ scope: 'group', peerId: '8888' }) },
    send: async () => {},
    sendSticker: async () => {},
    sendQzone: async (text) => {
      posted.push(text);
      return true;
    },
  });
  handler({ id: 's1' }, assistant('发好了[qzone:今天心情不错]').event);
  await tick();
  assert.deepEqual(posted, ['今天心情不错']);
});

test('空间动态标记：未启用时被丢弃', async () => {
  const sent = { text: [] };
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge: { findBySessionId: () => ({ scope: 'private', peerId: '43' }) },
    send: async (scope, peerId, text) => sent.text.push(text),
    sendSticker: async () => {},
  });
  handler({ id: 's1' }, assistant('嗯[qzone:不该出现]').event);
  await tick();
  assert.deepEqual(sent.text, ['嗯']);
});

test('语音标记：合成并发送语音', async () => {
  const sent = { text: [], stickers: [], voices: [] };
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge: { findBySessionId: () => ({ scope: 'group', peerId: '8888' }) },
    send: async (scope, peerId, text) => sent.text.push(text),
    sendSticker: async () => {},
    speak: async (text) => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'audio/wav', text }),
    sendVoice: async (scope, peerId, audio, mediaType) => sent.voices.push({ scope, peerId, size: audio.length, mediaType }),
  });
  handler({ id: 's1' }, assistant('听着[voice:今晚开黑吗]').event);
  await tick();
  assert.deepEqual(sent.text, ['听着']);
  assert.equal(sent.voices.length, 1);
  assert.equal(sent.voices[0].mediaType, 'audio/wav');
  assert.equal(sent.voices[0].size, 3);
});

test('语音标记：不支持语音时被丢弃，不漏成文字', async () => {
  const sent = { text: [] };
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge: { findBySessionId: () => ({ scope: 'private', peerId: '43' }) },
    send: async (scope, peerId, text) => sent.text.push(text),
    sendSticker: async () => {},
  });
  handler({ id: 's1' }, assistant('喂[voice:测试]').event);
  await tick();
  assert.deepEqual(sent.text, ['喂']);
});

test('没有表情包依赖时标记被丢弃，只发文字', async () => {
  const sent = { text: [], stickers: [] };
  const handler = createOutboundHandler({
    config,
    logger: silentLogger,
    bridge: { findBySessionId: () => ({ scope: 'private', peerId: '43' }) },
    send: async (scope, peerId, text) => sent.text.push(text),
    sendSticker: async () => sent.stickers.push('x'),
  });
  handler({ id: 's1' }, assistant('[sticker:笑死]hi').event);
  await tick();
  assert.deepEqual(sent.text, ['hi']);
  assert.equal(sent.stickers.length, 0);
});
