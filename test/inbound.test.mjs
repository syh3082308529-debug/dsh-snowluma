import test from 'node:test';
import assert from 'node:assert/strict';
import { handleInboundEvent } from '../dist/bridge/inbound.js';
import { GroupHistory } from '../dist/bridge/history.js';
import { KeyQueue } from '../dist/bridge/queue.js';
import { Deduper } from '../dist/bridge/dedupe.js';
import { ChimeInGate } from '../dist/bridge/proactive.js';
import { CrossChatLog } from '../dist/bridge/crosslog.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeConfig(overrides = {}) {
  return {
    mode: 'forward',
    url: 'ws://127.0.0.1:3001',
    host: '127.0.0.1',
    port: 6700,
    path: '/onebot/v11/ws',
    accessToken: '',
    reconnectIntervalMs: 3000,
    actionTimeoutMs: 15000,
    provider: '',
    model: '',
    preset: '',
    cwd: '',
    requireMention: true,
    textChunkLimit: 1500,
    processingTimeoutMs: 1800000,
    sessionIdleTimeout: 1800000,
    maxQueue: 10,
    historyLimit: 10,
    proactiveEnabled: false,
    proactiveChance: 0,
    proactiveCooldownMs: 0,
    proactiveMinChars: 1,
    proactiveKeywords: [],
    crossChatEnabled: false,
    crossChatLimit: 8,
    crossChatWindowMs: 1800000,
    crossChatCapacity: 200,
    visionEnabled: true,
    visionMaxImages: 2,
    visionMaxBytes: 8388608,
    stickersEnabled: true,
    stickersDir: '',
    stickersMaxPerMessage: 1,
    grabEnabled: true,
    grabDir: '',
    grabTtlMs: 1800000,
    avatarEnabled: true,
    avatarSize: 640,
    visionCacheEnabled: false,
    visionCacheDir: '',
    captionEnabled: true,
    captionApiBase: 'http://127.0.0.1:9881',
    captionMaxChars: 200,
    fileReadEnabled: true,
    fileReadMaxChars: 4000,
    groupPrompt: '',
    directPrompt: '',
    commandPrefix: '/',
    commandsEnabled: true,
    access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] },
    debug: false,
    ...overrides,
  };
}

function makeHarness(overrides = {}) {
  const sent = [];
  const followed = [];
  const calls = { removed: 0 };
  const agent = {
    followup(message) {
      followed.push(message);
    },
    whenIdle: async () => {},
  };
  const bridge = {
    keyOf: (selfId, scope, peerId) => `snowluma:${selfId}:${scope}:${peerId}`,
    getOrCreate: async () => ({ agent, sessionId: 's1' }),
    touch() {},
    remove: async () => {
      calls.removed += 1;
    },
    stop: () => true,
    status: () => ({ active: true, sessionId: 's1', messageCount: 2 }),
    compact: async () => ({ ok: true }),
  };
  const history = new GroupHistory(10);
  const cross = new CrossChatLog(overrides.crossChatCapacity ?? 200, overrides.crossChatWindowMs ?? 1800000);
  const deps = {
    config: makeConfig(overrides),
    logger: silentLogger,
    bridge,
    queue: new KeyQueue(10),
    history,
    dedupe: new Deduper(),
    proactive: new ChimeInGate({
      chance: overrides.proactiveChance ?? 0,
      cooldownMs: overrides.proactiveCooldownMs ?? 0,
      minChars: overrides.proactiveMinChars ?? 1,
      keywords: overrides.proactiveKeywords ?? [],
    }),
    cross,
    attachImage: overrides.attachImage ?? (async () => undefined),
    sweepImages: overrides.sweepImages ?? (async () => undefined),
    readQqdpFile: overrides.readQqdpFile,
    listQqdp: overrides.listQqdp,
    grabImage: overrides.grabImage ?? (async () => undefined),
    groupName: overrides.groupName ?? (async () => undefined),
    send: async (scope, peerId, text) => {
      sent.push({ scope, peerId, text });
    },
    selfId: () => 10086,
  };
  return { deps, sent, followed, calls, history, cross };
}

function privateEvent(overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    time: 1,
    self_id: 10086,
    message_id: 1,
    user_id: 42,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '你好' } }],
    ...overrides,
  };
}

function groupEvent(overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    time: 2,
    self_id: 10086,
    message_id: 2,
    user_id: 43,
    group_id: 8888,
    sender: { card: '群友A' },
    message: [{ type: 'text', data: { text: '在吗' } }],
    ...overrides,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

test('私聊消息投给 agent', async () => {
  const { deps, followed } = makeHarness();
  await handleInboundEvent(privateEvent(), deps);
  await tick();
  assert.equal(followed.length, 1);
  assert.equal(followed[0].content[0].text, '你好');
});

test('重复 message_id 被丢弃', async () => {
  const { deps, followed } = makeHarness();
  await handleInboundEvent(privateEvent(), deps);
  await handleInboundEvent(privateEvent(), deps);
  await tick();
  assert.equal(followed.length, 1);
});

test('群聊未 @ 只记上下文，@ 后带上下文回答', async () => {
  const { deps, followed, history } = makeHarness();
  await handleInboundEvent(groupEvent({ message_id: 10 }), deps);
  await tick();
  assert.equal(followed.length, 0);
  assert.equal(history.size('snowluma:10086:group:8888'), 1);

  await handleInboundEvent(
    groupEvent({
      message_id: 11,
      message: [
        { type: 'at', data: { qq: 10086 } },
        { type: 'text', data: { text: ' 帮我看看' } },
      ],
    }),
    deps,
  );
  await tick();
  assert.equal(followed.length, 1);
  const body = followed[0].content[0].text;
  assert.match(body, /群聊上下文开始/);
  assert.match(body, /\[群友A \(43\)\] 在吗/);
  assert.match(body, /\[群友A \(43\)\] 帮我看看/);
  assert.equal(history.size('snowluma:10086:group:8888'), 0);
});

test('群聊关闭 requireMention 时全部响应', async () => {
  const { deps, followed } = makeHarness({ requireMention: false });
  await handleInboundEvent(groupEvent(), deps);
  await tick();
  assert.equal(followed.length, 1);
});

test('访问控制 disabled 直接忽略', async () => {
  const { deps, followed } = makeHarness({
    access: { c2cMode: 'disabled', c2cAllow: [], groupMode: 'open', groupAllow: [] },
  });
  await handleInboundEvent(privateEvent(), deps);
  await tick();
  assert.equal(followed.length, 0);
});

test('命令 /help 直接回复，不进模型', async () => {
  const { deps, followed, sent } = makeHarness();
  await handleInboundEvent(
    privateEvent({ message: [{ type: 'text', data: { text: '/help' } }] }),
    deps,
  );
  await tick();
  assert.equal(followed.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\/new/);
});

test('命令 /new 重置会话', async () => {
  const { deps, calls } = makeHarness();
  await handleInboundEvent(
    privateEvent({ message: [{ type: 'text', data: { text: '/reset' } }] }),
    deps,
  );
  assert.equal(calls.removed, 1);
});

test('空 @ 提示语', async () => {
  const { deps, sent } = makeHarness();
  await handleInboundEvent(
    groupEvent({ message: [{ type: 'at', data: { qq: 10086 } }] }),
    deps,
  );
  await tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /直接说事/);
});

test('群聊主动接话：开了概率后不 @ 也会回', async () => {
  const { deps, followed } = makeHarness({ proactiveEnabled: true, proactiveChance: 1 });
  await handleInboundEvent(groupEvent({ message_id: 21 }), deps);
  await tick();
  assert.equal(followed.length, 1);
  assert.match(followed[0].content[0].text, /\[群友A \(43\)\] 在吗/);
});

test('群聊主动接话：关键词命中必定回', async () => {
  const { deps, followed } = makeHarness({
    proactiveEnabled: true,
    proactiveChance: 0,
    proactiveMinChars: 1,
    proactiveKeywords: ['肥鱼'],
  });
  await handleInboundEvent(
    groupEvent({ message_id: 22, message: [{ type: 'text', data: { text: '肥鱼今天在干啥' } }] }),
    deps,
  );
  await tick();
  assert.equal(followed.length, 1);
});

test('群聊主动接话：未开启时保持沉默', async () => {
  const { deps, followed } = makeHarness({ proactiveChance: 1 });
  await handleInboundEvent(groupEvent({ message_id: 23 }), deps);
  await tick();
  assert.equal(followed.length, 0);
});

test('跨会话：群里回复时带上本人的私聊上下文', async () => {
  const { deps, followed } = makeHarness({ crossChatEnabled: true });
  await handleInboundEvent(
    privateEvent({ message_id: 30, user_id: 43, message: [{ type: 'text', data: { text: '我在私聊里说想换工作' } }] }),
    deps,
  );
  await tick();
  assert.equal(followed.length, 1);

  await handleInboundEvent(
    groupEvent({
      message_id: 31,
      message: [
        { type: 'at', data: { qq: 10086 } },
        { type: 'text', data: { text: ' 你觉得呢' } },
      ],
    }),
    deps,
  );
  await tick();
  const body = followed[1].content[0].text;
  assert.match(body, /他私下里说过/);
  assert.match(body, /想换工作/);
  assert.match(body, /群里不要复述/);
});

test('跨会话：私聊回复时带上群聊上下文', async () => {
  const { deps, followed } = makeHarness({ crossChatEnabled: true });
  await handleInboundEvent(
    groupEvent({ message_id: 40, message: [{ type: 'text', data: { text: '晚上开黑吗' } }] }),
    deps,
  );
  await tick();
  assert.equal(followed.length, 0);

  await handleInboundEvent(
    privateEvent({ message_id: 41, message: [{ type: 'text', data: { text: '晚上干嘛' } }] }),
    deps,
  );
  await tick();
  const body = followed[0].content[0].text;
  assert.match(body, /群里最近 \d+ 条/);
  assert.match(body, /晚上开黑吗/);
});

test('跨会话：关闭时不注入另一侧记录', async () => {
  const { deps, followed } = makeHarness();
  await handleInboundEvent(
    privateEvent({ message_id: 50, message: [{ type: 'text', data: { text: '私聊内容' } }] }),
    deps,
  );
  await tick();
  await handleInboundEvent(
    groupEvent({
      message_id: 51,
      message: [{ type: 'at', data: { qq: 10086 } }, { type: 'text', data: { text: ' 群消息' } }],
    }),
    deps,
  );
  await tick();
  assert.doesNotMatch(followed[1].content[0].text, /他私下里说过/);
});

test('群聊：prompt 里带上群名', async () => {
  const { deps, followed } = makeHarness({ groupName: async () => '示例群' });
  await handleInboundEvent(
    groupEvent({
      message_id: 70,
      message: [{ type: 'at', data: { qq: 10086 } }, { type: 'text', data: { text: ' 在吗' } }],
    }),
    deps,
  );
  await tick();
  assert.match(followed[0].content[0].text, /你正在群「示例群」里/);
});

test('群聊：拿不到群名时回退群号', async () => {
  const { deps, followed } = makeHarness();
  await handleInboundEvent(
    groupEvent({
      message_id: 71,
      message: [{ type: 'at', data: { qq: 10086 } }, { type: 'text', data: { text: ' 在吗' } }],
    }),
    deps,
  );
  await tick();
  assert.match(followed[0].content[0].text, /你正在群「8888」里/);
});

test('抓图：私聊图片会存成表情包并在 prompt 里标注名字', async () => {
  const grabbed = [];
  const { deps, followed } = makeHarness({
    grabImage: async (source, chatKey) => {
      grabbed.push({ source, chatKey });
      return 'grab_test_1';
    },
  });
  await handleInboundEvent(
    privateEvent({
      message_id: 80,
      message: [
        { type: 'text', data: { text: '这图不错' } },
        { type: 'image', data: { url: 'https://example.com/d.png' } },
      ],
    }),
    deps,
  );
  await tick();
  assert.deepEqual(grabbed, [{ source: 'https://example.com/d.png', chatKey: 'private:42' }]);
  assert.match(followed[0].content[0].text, /grab_test_1/);
  assert.match(followed[0].content[0].text, /sticker:last/);
});

test('抓图：群聊未触发也照样抓', async () => {
  const grabbed = [];
  const { deps, followed } = makeHarness({
    grabImage: async (source) => {
      grabbed.push(source);
      return 'grab_g';
    },
  });
  await handleInboundEvent(
    groupEvent({ message_id: 81, message: [{ type: 'image', data: { url: 'https://example.com/e.png' } }] }),
    deps,
  );
  await tick();
  assert.equal(grabbed.length, 1);
  assert.equal(followed.length, 0);
});

test('识图描述会注入正文（纯文本模型也能看）', async () => {
  const { deps, followed } = makeHarness({
    visionEnabled: true,
    attachImage: async () => ({ ref: { id: 'a1' }, caption: '一只橘猫趴在键盘上' }),
  });
  await handleInboundEvent(
    privateEvent({
      message_id: 62,
      message: [
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: { url: 'https://example.com/cat.png' } },
      ],
    }),
    deps,
  );
  await tick();
  assert.match(followed[0].content[0].text, /【图片内容】一只橘猫趴在键盘上/);
});

test('点名 qqdp 文件时自动附内容', async () => {
  const { deps, followed } = makeHarness({
    readQqdpFile: async (rel) => (rel === '记忆/facts.md' ? '- 我喜欢吃辣' : undefined),
    listQqdp: async () => undefined,
  });
  await handleInboundEvent(
    privateEvent({ message_id: 63, message: [{ type: 'text', data: { text: '看看 记忆/facts.md 里写了啥' } }] }),
    deps,
  );
  await tick();
  assert.match(followed[0].content[0].text, /【文件 记忆\/facts\.md 的内容】/);
  assert.match(followed[0].content[0].text, /我喜欢吃辣/);
});

test('图片理解：开启时把图片作为图片块投递', async () => {
  const refs = [];
  const swept = [];
  const { deps, followed } = makeHarness({
    visionEnabled: true,
    attachImage: async (source) => {
      refs.push(source);
      return { ref: { id: 'att-1', kind: 'image' }, cached: 'C:/x/a.png' };
    },
    sweepImages: async (paths) => swept.push(...paths),
  });
  await handleInboundEvent(
    privateEvent({
      message_id: 60,
      message: [
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: { url: 'https://example.com/a.png' } },
      ],
    }),
    deps,
  );
  await tick();

  assert.deepEqual(refs, ['https://example.com/a.png']);
  const content = followed[0].content;
  assert.equal(content[0].type, 'text');
  assert.doesNotMatch(content[0].text, /图片链接/);
  assert.equal(content[1].type, 'image');
  assert.deepEqual(content[1].attachment, { id: 'att-1', kind: 'image' });
  assert.deepEqual(swept, ['C:/x/a.png']);
});

test('图片理解：附件不可用时退回文字链接', async () => {
  const { deps, followed } = makeHarness({ visionEnabled: true });
  await handleInboundEvent(
    privateEvent({
      message_id: 61,
      message: [
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: { url: 'https://example.com/b.png' } },
      ],
    }),
    deps,
  );
  await tick();
  const content = followed[0].content;
  assert.equal(content.length, 1);
  assert.match(content[0].text, /图片链接/);
  assert.match(content[0].text, /https:\/\/example\.com\/b\.png/);
});

test('图片理解：关闭时不附带图片', async () => {
  const refs = [];
  const { deps, followed } = makeHarness({
    visionEnabled: false,
    attachImage: async (source) => {
      refs.push(source);
      return { id: 'x' };
    },
  });
  await handleInboundEvent(
    privateEvent({
      message_id: 62,
      message: [{ type: 'image', data: { url: 'https://example.com/c.png' } }],
    }),
    deps,
  );
  await tick();
  assert.equal(refs.length, 0);
  assert.equal(followed[0].content.length, 1);
});


