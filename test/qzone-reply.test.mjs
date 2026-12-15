import test from 'node:test';
import assert from 'node:assert/strict';
import {
  commentKey,
  collectNewComments,
  parseCommentReply,
  trimSeen,
} from '../dist/bridge/qzone-reply.js';

const comment = (over = {}) => ({
  comment_id: '1',
  uin: 100000001,
  name: '示例用户',
  time: 1792689943,
  content: '没毛病',
  ...over,
});

test('去重键包含 tid / comment_id / uin / time', () => {
  assert.equal(commentKey('T1', comment()), 'T1:1:100000001:1792689943');
});

test('过滤自己的评论和已回过的评论', () => {
  const seen = new Set(['T1:2:100000002:1792690020']);
  const list = collectNewComments(
    'T1',
    [comment(), comment({ comment_id: '2', uin: 100000002, time: 1792690020 })],
    seen,
    100000002,
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].comment_id, '1');
  assert.ok(list[0].key.startsWith('T1:1:'));
});

test('缺少 id 或内容的评论跳过', () => {
  const list = collectNewComments('T1', [comment({ comment_id: '' }), comment({ content: '' })], new Set(), 1);
  assert.equal(list.length, 0);
});

test('解析回复：去掉前缀和引号', () => {
  assert.equal(parseCommentReply('内容: "哈哈，确实"'), '哈哈，确实');
  assert.equal(parseCommentReply('回复：好家伙'), '好家伙');
});

test('沉默返回 undefined', () => {
  assert.equal(parseCommentReply('沉默'), undefined);
  assert.equal(parseCommentReply('沉默。'), undefined);
  assert.equal(parseCommentReply(''), undefined);
});

test('回复超长截断到 60 字', () => {
  assert.equal(parseCommentReply('啊'.repeat(200)).length, 60);
});

test('状态键裁剪保留最近的', () => {
  const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
  assert.deepEqual(trimSeen(keys, 3), ['k7', 'k8', 'k9']);
});
