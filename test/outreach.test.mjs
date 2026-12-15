import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseOutreachReply,
  renderTargets,
  inQuietHours,
  nextDelay,
} from '../dist/bridge/outreach.js';

const targets = [
  { kind: 'friend', id: '100000001', label: '示例用户' },
  { kind: 'group', id: '100000003', label: '示例群' },
];

test('解析模型决定：私聊', () => {
  const d = parseOutreachReply('对象: friend:100000001\n内容: 在吗，今天咋样', targets);
  assert.equal(d?.target.kind, 'friend');
  assert.equal(d?.target.id, '100000001');
  assert.equal(d?.message, '在吗，今天咋样');
});

test('解析模型决定：群聊（全角冒号也认）', () => {
  const d = parseOutreachReply('对象：group：100000003\n内容：兄弟们晚上好', targets);
  assert.equal(d?.target.kind, 'group');
  assert.equal(d?.message, '兄弟们晚上好');
});

test('沉默/不在名单/格式不对都返回 undefined', () => {
  assert.equal(parseOutreachReply('沉默', targets), undefined);
  assert.equal(parseOutreachReply('沉默。', targets), undefined);
  assert.equal(parseOutreachReply('对象: friend:999\n内容: 你好', targets), undefined);
  assert.equal(parseOutreachReply('随便说点什么', targets), undefined);
  assert.equal(parseOutreachReply('对象: friend:100000001', targets), undefined);
});

test('消息长度被截断，引号被剥掉', () => {
  const long = '你'.repeat(400);
  const d = parseOutreachReply(`对象: friend:100000001\n内容: "${long}"`, targets);
  assert.equal(d?.message.length, 200);
});

test('目标渲染带上昵称', () => {
  const text = renderTargets(targets);
  assert.match(text, /friend:100000001（示例用户）/);
  assert.match(text, /group:100000003（示例群）/);
});

test('静默时段：普通区间', () => {
  assert.equal(inQuietHours(3, 0, 8), true);
  assert.equal(inQuietHours(8, 0, 8), false);
  assert.equal(inQuietHours(23, 0, 8), false);
});

test('静默时段：跨零点', () => {
  assert.equal(inQuietHours(23, 22, 7), true);
  assert.equal(inQuietHours(2, 22, 7), true);
  assert.equal(inQuietHours(12, 22, 7), false);
});

test('静默时段：起止相同视为关闭', () => {
  assert.equal(inQuietHours(5, 8, 8), false);
});

test('随机间隔落在区间内', () => {
  const low = nextDelay(1000, 2000, () => 0);
  const high = nextDelay(1000, 2000, () => 0.999999);
  assert.equal(low, 1000);
  assert.ok(high >= 1000 && high <= 2000);
  assert.equal(nextDelay(500, 500), 1000); // 最小间隔兜底 1 秒，避免忙轮询
});
