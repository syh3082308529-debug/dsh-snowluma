import test from 'node:test';
import assert from 'node:assert/strict';
import { StickerLibrary, splitReply } from '../dist/bridge/stickers.js';
import { fileURLToPath } from 'node:url';

const assetsDir = fileURLToPath(new URL('../assets/stickers', import.meta.url));

test('自带表情包可以加载', () => {
  const lib = new StickerLibrary();
  const added = lib.addDir(assetsDir);
  assert.ok(added >= 8, `只加载到 ${added} 个`);
  assert.ok(lib.names().includes('笑死'));
  assert.ok(lib.resolve('笑死'));
});

test('模糊匹配名字', () => {
  const lib = new StickerLibrary();
  lib.addDir(assetsDir);
  assert.ok(lib.resolve('笑'));
  assert.ok(lib.resolve('好家'));
  assert.equal(lib.resolve('不存在的表情'), undefined);
});

test('切分回复：识别语音标记', () => {
  const parts = splitReply('这样吧[voice:晚上一起打游戏吗]', () => undefined);
  assert.deepEqual(parts.map((p) => p.type), ['text', 'voice']);
  assert.equal(parts[1].text, '晚上一起打游戏吗');
});

test('切分回复：识别空间点赞与评论标记', () => {
  const like = splitReply('点个赞[qzone_like:last]', () => undefined);
  assert.equal(like[1].type, 'qzone_like');
  assert.equal(like[1].tid, 'last');

  const comment = splitReply('回他一句[qzone_comment:abc123|说得好]', () => undefined);
  assert.equal(comment[1].type, 'qzone_comment');
  assert.equal(comment[1].tid, 'abc123');
  assert.equal(comment[1].text, '说得好');

  const noTid = splitReply('[qzone_comment:默认最新]', () => undefined);
  assert.equal(noTid[0].tid, 'last');
  assert.equal(noTid[0].text, '默认最新');
});

test('切分回复：识别空间动态标记', () => {
  const parts = splitReply('写完了[qzone:今天也在认真干活]', () => undefined);
  assert.deepEqual(parts.map((p) => p.type), ['text', 'qzone']);
  assert.equal(parts[1].text, '今天也在认真干活');
});

test('切分回复：文本 + 表情包 + 文本', () => {
  const lib = new StickerLibrary();
  lib.addDir(assetsDir);
  const parts = splitReply('行吧[sticker:笑死]那你说', (name) => lib.resolve(name));
  assert.deepEqual(parts.map((p) => p.type), ['text', 'sticker', 'text']);
  assert.equal(parts[1].name, '笑死');
  assert.equal(parts[2].text, '那你说');
});

test('解析不到的标记被丢弃，不留在文本里', () => {
  const parts = splitReply('看看[sticker:不存在]这个', () => undefined);
  assert.deepEqual(parts.map((p) => p.type), ['text', 'sticker', 'text']);
  assert.equal(parts[1].path, undefined);
  assert.equal(parts[0].text + parts[2].text, '看看这个');
});

test('没有标记时原样返回', () => {
  const parts = splitReply('普通一句话', () => undefined);
  assert.deepEqual(parts, [{ type: 'text', text: '普通一句话' }]);
});

test('system prompt 提示包含可用名字', () => {
  const lib = new StickerLibrary();
  lib.addDir(assetsDir);
  const hint = lib.hint();
  assert.match(hint, /\[sticker:名字\]/);
  assert.match(hint, /笑死/);
});

test('空库提示为空', () => {
  assert.equal(new StickerLibrary().hint(), '');
});
test('splitReply 支持 [img:路径] 图片标记', () => {
  const parts = splitReply('给你看图[img:docs/手机截图-1.png]收好', () => undefined);
  assert.equal(parts[0].type, 'text');
  assert.equal(parts[0].text, '给你看图');
  assert.equal(parts[1].type, 'image');
  assert.equal(parts[1].path, 'docs/手机截图-1.png');
  assert.equal(parts[2].type, 'text');
  assert.equal(parts[2].text, '收好');
});
