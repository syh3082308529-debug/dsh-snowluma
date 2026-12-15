import test from 'node:test';
import assert from 'node:assert/strict';
import { avatarUrl, avatarUrlFallback, detectAvatarIntent, avatarTargets } from '../dist/bridge/avatar.js';

test('头像地址拼装', () => {
  assert.equal(avatarUrl('100000001'), 'https://q1.qlogo.cn/g?b=qq&nk=100000001&s=640');
  assert.equal(avatarUrl(100000001, 140), 'https://q1.qlogo.cn/g?b=qq&nk=100000001&s=140');
  assert.match(avatarUrlFallback('123'), /dst_uin=123/);
  assert.equal(avatarUrl('12a34'), 'https://q1.qlogo.cn/g?b=qq&nk=1234&s=640');
});

test('能认出聊头像/长相的话', () => {
  assert.equal(detectAvatarIntent('我头像怎么样'), true);
  assert.equal(detectAvatarIntent('看看你长啥样'), true);
  assert.equal(detectAvatarIntent('评价一下我头像'), true);
  assert.equal(detectAvatarIntent('发张照片瞧瞧'), true);
  assert.equal(detectAvatarIntent('今天吃啥'), false);
  assert.equal(detectAvatarIntent(''), false);
});

test('头像目标：说话者优先 + @ 的人，去重限量', () => {
  assert.deepEqual(avatarTargets('111', ['222', '111', '333'], 2), ['111', '222']);
  assert.deepEqual(avatarTargets('111', [], 2), ['111']);
  assert.deepEqual(avatarTargets('111', ['abc', '0'], 2), ['111']);
});
