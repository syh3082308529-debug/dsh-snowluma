import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionKey, deriveSessionId } from '../dist/bridge/keys.js';

test('会话键格式稳定', () => {
  assert.equal(sessionKey(10086, 'private', '42'), 'snowluma:10086:private:42');
  assert.equal(sessionKey(10086, 'group', 8888), 'snowluma:10086:group:8888');
  assert.equal(sessionKey(undefined, 'group', '1'), 'snowluma:default:group:1');
});

test('sessionId 是确定性 UUID 形状', () => {
  const a = deriveSessionId('snowluma:10086:private:42');
  const b = deriveSessionId('snowluma:10086:private:42');
  const c = deriveSessionId('snowluma:10086:private:43');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});
