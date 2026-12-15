import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { OneBotTransport } from '../dist/onebot/transport.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function waitFor(target, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待 ${event} 超时`)), timeoutMs);
    target.once(event, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });
}

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('forward：连接、鉴权、get_login_info、action 与事件', async () => {
  const seen = { auth: undefined, messages: [] };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await waitFor(wss, 'listening');
  const port = wss.address().port;

  wss.on('connection', (socket, request) => {
    seen.auth = request.headers.authorization;
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      seen.messages.push(msg);
      if (msg.action === 'get_login_info') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10086, nickname: 'bot' }, echo: msg.echo }));
      } else if (msg.action === 'send_private_msg') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 7 }, echo: msg.echo }));
      }
    });
  });

  const transport = new OneBotTransport({
    mode: 'forward',
    url: `ws://127.0.0.1:${port}`,
    host: '127.0.0.1',
    port: 0,
    path: '/',
    accessToken: 'secret',
    reconnectIntervalMs: 1000,
    actionTimeoutMs: 3000,
    logger: silentLogger,
  });

  const connected = waitFor(transport, 'connected');
  const eventPromise = waitFor(transport, 'event');
  transport.start();

  const [selfId] = await connected;
  assert.equal(selfId, 10086);
  assert.equal(transport.selfId, 10086);
  assert.equal(seen.auth, 'Bearer secret');

  const result = await transport.call('send_private_msg', {
    user_id: 42,
    message: [{ type: 'text', data: { text: 'hi' } }],
  });
  assert.deepEqual(result, { message_id: 7 });

  const socket = wss.clients.values().next().value;
  socket.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 10086,
      user_id: 42,
      message_id: 123,
      time: 1,
      message: [{ type: 'text', data: { text: '你好' } }],
    }),
  );
  const [event] = await eventPromise;
  assert.equal(event.post_type, 'message');
  assert.equal(event.message_id, 123);

  await transport.stop();
  await new Promise((resolve) => wss.close(resolve));
});

test('reverse：鉴权通过后握手、拒绝无 token 连接', async () => {
  const port = await freePort();
  const transport = new OneBotTransport({
    mode: 'reverse',
    url: '',
    host: '127.0.0.1',
    port,
    path: '/onebot/v11/ws',
    accessToken: 'secret',
    reconnectIntervalMs: 1000,
    actionTimeoutMs: 3000,
    logger: silentLogger,
  });
  transport.start();
  await new Promise((resolve) => setTimeout(resolve, 150));

  // 无 token：应被 1008 关闭
  const rejected = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`);
  const closeCode = await new Promise((resolve, reject) => {
    rejected.on('close', (code) => resolve(code));
    rejected.on('error', reject);
    setTimeout(() => reject(new Error('未按预期关闭')), 3000);
  });
  assert.equal(closeCode, 1008);

  // 带 token：服务端会下发 get_login_info
  const connected = waitFor(transport, 'connected');
  const client = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws`, {
    headers: { authorization: 'Bearer secret' },
  });
  client.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.action === 'get_login_info') {
      client.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 20000 }, echo: msg.echo }));
    }
  });
  const [selfId] = await connected;
  assert.equal(selfId, 20000);

  client.close();
  await transport.stop();
});
