import assert from 'node:assert/strict';
import test from 'node:test';
import { modelIcons } from './modelIcons.ts';

test('model identity takes precedence over routing without duplicate badges', () => {
  assert.deepEqual(modelIcons('openrouter/z-ai/glm-5'), { primary: 'zai', badge: 'openrouter' });
  assert.deepEqual(modelIcons('opencode/Kimi-K2.5'), { primary: 'kimi', badge: 'opencode' });
  assert.deepEqual(modelIcons('ocgo-c/glm-5.3-flash'), { primary: 'zai', badge: 'opencode' });
  assert.deepEqual(modelIcons('neuralwatt/kimi-k3.1-pro-flex'), { primary: 'kimi', badge: 'neuralwatt' });
  assert.deepEqual(modelIcons('chutes/deepseek-ai/DeepSeek-V3'), { primary: 'deepseek', badge: 'chutes' });
  assert.deepEqual(modelIcons('codex/gpt-6'), { primary: 'openai', badge: undefined });
  assert.deepEqual(modelIcons('umans/umans-glm-5.2'), { primary: 'zai', badge: undefined });
});
