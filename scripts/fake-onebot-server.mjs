/**
 * 假 SnowLuma / OneBot v11 服务端（联调用，不随包发布）。
 *
 * 用途：在没装 SnowLuma 的情况下验证 dsh-snowluma 是否被真实 DSH 加载并跑通链路。
 *  - 监听 127.0.0.1:3001（SnowLuma wsServers 默认端口）
 *  - 回应 get_login_info（假机器人 QQ 10086）
 *  - 插件连上 3 秒后，模拟一条 QQ 私聊
 *  - 打印插件回发的 send_private_msg 文本
 *
 * 用法：node scripts/fake-onebot-server.mjs [port]
 */
import { WebSocketServer } from 'ws';

const port = Number(process.argv[2] ?? 3001);
const userId = Number(process.env.FAKE_USER_ID ?? 42);
const log = (...args) => console.log(new Date().toISOString(), ...args);

const server = new WebSocketServer({ host: '127.0.0.1', port, path: '/' });
server.on('listening', () => log(`fake OneBot 监听 ws://127.0.0.1:${port}`));
server.on('error', (error) => log('server error:', error.message));

server.on('connection', (socket) => {
  log('插件已连上');
  let greeted = false;
  socket.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      log('无法解析:', raw.toString().slice(0, 200));
      return;
    }
    log('<<', JSON.stringify(msg).slice(0, 240));

    if (msg.action === 'get_login_info') {
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10086, nickname: 'fake-qq' }, echo: msg.echo }));
      if (!greeted) {
        greeted = true;
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              post_type: 'message',
              message_type: 'private',
              time: Math.floor(Date.now() / 1000),
              self_id: 10086,
              message_id: 9001,
              user_id: userId,
              sender: { nickname: '测试用户' },
              message: [{ type: 'text', data: { text: '用一句话介绍你自己' } }],
            }),
          );
          log('>> 已发送测试私聊');
        }, 3000);
      }
      return;
    }

    if (msg.action === 'send_private_msg' || msg.action === 'send_group_msg') {
      const text = msg.params?.message?.[0]?.data?.text ?? JSON.stringify(msg.params?.message);
      log('REPLY>>>', text);
    }
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: msg.echo }));
  });
  socket.on('close', () => log('插件断开'));
});

setTimeout(() => {
  log('超时退出');
  process.exit(0);
}, Number(process.env.FAKE_ONE_BOT_TTL ?? 180000));
