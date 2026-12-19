import test from 'node:test';
import assert from 'node:assert/strict';
import { VIEWS, buildViewPrompt } from '../server/views.js';
import { RateLimiter } from '../server/scheduler.js';
import { hashPassword, verifyPassword } from '../server/security.js';

test('每件服装固定生成八个不同视角', () => {
  assert.equal(VIEWS.length, 8);
  assert.equal(new Set(VIEWS.map((view) => view.filename)).size, 8);
  const prompt = buildViewPrompt('保持服装一致', VIEWS[0]);
  assert.match(prompt, /正面/);
  assert.match(prompt, /只输出一张/);
});

test('密码使用随机盐并可校验', () => {
  const first = hashPassword('safe-password');
  const second = hashPassword('safe-password');
  assert.notEqual(first, second);
  assert.equal(verifyPassword('safe-password', first), true);
  assert.equal(verifyPassword('wrong-password', first), false);
});

test('速率限制器在窗口内限制提交数量', () => {
  const limiter = new RateLimiter(60000);
  assert.equal(limiter.canConsume(2), true);
  limiter.consume();
  limiter.consume();
  assert.equal(limiter.canConsume(2), false);
});
