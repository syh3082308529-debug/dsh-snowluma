import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, chunkText, unescapeCq } from '../dist/onebot/segments.js';

test('数组格式：@我 + 文本 + 图片', () => {
  const parsed = parseMessage(
    [
      { type: 'at', data: { qq: '123' } },
      { type: 'text', data: { text: ' 你好 ' } },
      { type: 'image', data: { url: 'https://example.com/a.png' } },
    ],
    '123',
  );
  assert.equal(parsed.mentionedSelf, true);
  assert.equal(parsed.text, '你好 [图片]');
  assert.deepEqual(parsed.images, ['https://example.com/a.png']);
});

test('数组格式：@别人不算 @我', () => {
  const parsed = parseMessage(
    [
      { type: 'at', data: { qq: '456', name: '小明' } },
      { type: 'text', data: { text: ' 在吗' } },
    ],
    123,
  );
  assert.equal(parsed.mentionedSelf, false);
  assert.deepEqual(parsed.mentions, ['小明']);
  assert.equal(parsed.text, '在吗');
});

test('字符串格式：CQ 码解析与反转义', () => {
  const parsed = parseMessage('[CQ:at,qq=123] hi &#91;x&#93; [CQ:image,url=https://a/b.png]', 123);
  assert.equal(parsed.mentionedSelf, true);
  assert.equal(parsed.text, 'hi [x] [图片]');
  assert.deepEqual(parsed.images, ['https://a/b.png']);
});

test('字符串格式：回复与卡片降级', () => {
  const parsed = parseMessage('[CQ:reply,id=99] 看这个 [CQ:json,data={"a":1}]', '1');
  assert.equal(parsed.replyToId, '99');
  assert.equal(parsed.text, '看这个 [卡片消息]');
});

test('CQ 反转义', () => {
  assert.equal(unescapeCq('a&#91;1&#93;&#44;b&amp;c'), 'a[1],b&c');
});

test('空内容', () => {
  const parsed = parseMessage([{ type: 'face', data: { id: '1' } }], '1');
  assert.equal(parsed.text, '');
  assert.equal(parsed.mentionedSelf, false);
});

test('分段：每段不超过上限', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `第 ${i} 行 ${'x'.repeat(30)}`);
  const text = lines.join('\n');
  const chunks = chunkText(text, 200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 200, `chunk 超长: ${chunk.length}`);
  assert.equal(chunks.join('\n'), text);
});

test('分段：代码块被切开时补齐 fence', () => {
  const code = Array.from({ length: 80 }, (_, i) => `console.log(${i});`).join('\n');
  const text = `开头\n\`\`\`js\n${code}\n\`\`\`\n结尾`;
  const chunks = chunkText(text, 300);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const fences = chunk.match(/^\s*```/gm)?.length ?? 0;
    assert.equal(fences % 2, 0, `fence 未闭合:\n${chunk}`);
  }
});

test('分段：超长单行硬切', () => {
  const chunks = chunkText('a'.repeat(500), 120);
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) assert.ok(chunk.length <= 120);
});

test('分段：短文本原样返回', () => {
  assert.deepEqual(chunkText('  hi  ', 100), ['hi']);
  assert.deepEqual(chunkText('   ', 100), []);
});
