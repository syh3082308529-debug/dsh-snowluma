/**
 * 端到端冒烟：假的 DSH ctx + 真的 OneBot WS 连接。
 *
 * 覆盖完整链路：OneBot 私聊事件 → 会话桥 → agent.followup → assistant/message → send_private_msg。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { apply, Config } from '../dist/index.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

/** 启动一个只接反向 WS 的插件实例，返回可观测状态。 */
async function startPlugin(overrides = {}) {
  const port = await freePort();
  const state = {
    port,
    actions: [],
    created: [],
    listeners: new Map(),
    disposers: [],
  };

  const ctx = {
    logger: silentLogger,
    agents: {
      get: () => undefined,
      resume: async () => {
        throw new Error('没有可恢复的会话');
      },
      create: async (options) => {
        const received = [];
        const agent = {
          id: options.sessionId,
          status: 'idle',
          session: { snapshotEvents: () => [] },
          followup(message) {
            received.push(message);
          },
          whenIdle: async () => {},
          cancel() {},
          runMaintenance: async (fn) => fn(new AbortController().signal),
        };
        state.created.push({ agent, received, options });
        return { agent, dispose: async () => {} };
      },
    },
    on(event, handler) {
      state.listeners.set(event, handler);
    },
    effect(fn) {
      state.disposers.push(fn());
    },
    get() {
      throw new Error('no service');
    },
  };

  await apply(ctx, {
    ...Config(),
    mode: 'reverse',
    host: '127.0.0.1',
    port,
    path: '/onebot',
    accessToken: 'token',
    requireMention: false,
    ...overrides,
  });
  await tick(60);
  return state;
}

/** 连上插件并完成 get_login_info 握手。 */
async function connectClient(state) {
  const client = new WebSocket(`ws://127.0.0.1:${state.port}/onebot`, {
    headers: { authorization: 'Bearer token' },
  });
  // 必须在 open 之前挂 message 监听，否则可能漏掉建连瞬间的服务端请求
  client.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    state.actions.push(msg);
    if (msg.action === 'get_login_info') {
      client.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10086, nickname: 'bot' }, echo: msg.echo }));
      return;
    }
    if (msg.action === 'get_group_info') {
      client.send(JSON.stringify({ status: 'ok', retcode: 0, data: { group_id: 8888, group_name: '测试群' }, echo: msg.echo }));
      return;
    }
    // 其它 action 一律成功应答，避免插件等到超时
    client.send(JSON.stringify({ status: 'ok', retcode: 0, data: {}, echo: msg.echo }));
  });
  await once(client, 'open');
  await tick(80);
  return client;
}

function privateMessage(overrides = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    time: 1,
    self_id: 10086,
    message_id: 501,
    user_id: 42,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '你好' } }],
    ...overrides,
  };
}

test('端到端：QQ 私聊 → agent → 回复发回 QQ', async (t) => {
  const state = await startPlugin();
  const client = await connectClient(state);
  t.after(async () => {
    client.close();
    await state.disposers[0]?.();
  });

  assert.ok(state.actions.some((a) => a.action === 'get_login_info'));

  client.send(JSON.stringify(privateMessage()));
  await tick(200);

  assert.equal(state.created.length, 1);
  assert.equal(state.created[0].received.length, 1);
  assert.ok(state.created[0].received[0].content[0].text.endsWith('你好'));

  const sessionId = state.created[0].agent.id;
  const outbound = state.listeners.get('session/event');
  assert.equal(typeof outbound, 'function');
  outbound({ id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '你好呀' }] } } });
  await tick(150);

  const sent = state.actions.filter((a) => a.action === 'send_private_msg');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.user_id, 42);
  assert.equal(sent[0].params.message[0].data.text, '你好呀');
});

test('端到端：/help 命令不创建会话', async (t) => {
  const state = await startPlugin();
  const client = await connectClient(state);
  t.after(async () => {
    client.close();
    await state.disposers[0]?.();
  });

  client.send(JSON.stringify(privateMessage({ message_id: 502, message: [{ type: 'text', data: { text: '/help' } }] })));
  await tick(200);

  assert.equal(state.created.length, 0);
  const sent = state.actions.filter((a) => a.action === 'send_private_msg');
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.message[0].data.text, /\/new/);
});

test('端到端：群聊需要 @ 才响应，并带上上下文', async (t) => {
  const state = await startPlugin({ requireMention: true });
  const client = await connectClient(state);
  t.after(async () => {
    client.close();
    await state.disposers[0]?.();
  });

  const group = (id, segments) => ({
    post_type: 'message',
    message_type: 'group',
    time: 3,
    self_id: 10086,
    message_id: id,
    user_id: 43,
    group_id: 8888,
    sender: { card: '群友A' },
    message: segments,
  });

  client.send(JSON.stringify(group(601, [{ type: 'text', data: { text: '今天好热' } }])));
  await tick(120);
  assert.equal(state.created.length, 0);

  client.send(
    JSON.stringify(
      group(602, [
        { type: 'at', data: { qq: 10086 } },
        { type: 'text', data: { text: ' 你说呢' } },
      ]),
    ),
  );
  await tick(200);

  assert.equal(state.created.length, 1);
  const body = state.created[0].received[0].content[0].text;
  assert.match(body, /\[群友A \(43\)\] 今天好热/);
  assert.match(body, /\[群友A \(43\)\] 你说呢/);
});
