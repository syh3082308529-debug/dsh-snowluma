import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, renderHelp, renderStatus, renderQzoneList } from '../dist/bridge/commands.js';

test('命令解析与别名', () => {
  assert.deepEqual(parseCommand('/help', '/', true), { name: 'help', args: '' });
  assert.deepEqual(parseCommand('/reset', '/', true), { name: 'new', args: '' });
  assert.deepEqual(parseCommand('/status', '/', true), { name: 'status', args: '' });
  assert.deepEqual(parseCommand('/compact 现在', '/', true), { name: 'compact', args: '现在' });
});

test('非命令文本原样放行', () => {
  assert.equal(parseCommand('/model deepseek-chat', '/', true), undefined);
  assert.equal(parseCommand('hello', '/', true), undefined);
  assert.equal(parseCommand('/help', '/', false), undefined);
  assert.equal(parseCommand('/help', '!', true), undefined);
});

test('帮助与状态文本', () => {  const help = renderHelp('/');
  assert.match(help, /\/help/);
  assert.match(help, /\/new/);
  assert.match(help, /@我/);

  assert.match(renderStatus({ active: false, messageCount: 0 }), /没有活动会话/);
  const status = renderStatus({
    active: true,
    sessionId: 'abc',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    preset: 'standard',
    messageCount: 4,
  });
  assert.match(status, /abc/);
  assert.match(status, /deepseek-account\/deepseek-flash/);
  assert.match(status, /消息数：4/);
});

test('空间命令与列表渲染', () => {
  assert.deepEqual(parseCommand('/qz', '/', true), { name: 'qzone', args: '' });
  assert.deepEqual(parseCommand('/空间', '/', true), { name: 'qzone', args: '' });
  assert.equal(renderQzoneList([]), '你的空间里还没有动态。');
  const text = renderQzoneList([
    { tid: 'abcdef123456', content: '今天很开心', comment_num: 2, time: 1792689659 },
  ]);
  assert.match(text, /\[abcdef12\]/);
  assert.match(text, /今天很开心/);
  assert.match(text, /2 条评论/);
  assert.match(text, /qzone_like/);
});
