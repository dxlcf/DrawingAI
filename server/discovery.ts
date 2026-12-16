import { randomInt } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { callOpenAiCompatibleChat, ModelError, validateExternalApiUrl } from './model.ts';

export function visionModels(rows: unknown[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    const value = typeof row === 'object' && row && 'id' in row ? row.id : row;
    const id = typeof value === 'string' ? value.trim() : '';
    if (id && !/embedding|rerank|tts|whisper|dall-e|gpt-image|moderation/i.test(id))
      ids.add(id);
  }
  return [...ids].map(id => ({ id, capability: 'unknown' as const }));
}

export async function discoverModels(config: { baseUrl: string; apiKey: string }) {
  const url = await validateExternalApiUrl(config.baseUrl);
  if (!config.apiKey) throw new ModelError(400, '请填写 API Key。');
  url.pathname =
    url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '') + '/models';
  const res = await fetch(url, {
    headers: { Authorization: 'Bearer ' + config.apiKey },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const message = [401, 403].includes(res.status)
      ? '请检查 API Key 和模型列表权限。'
      : '无法获取模型列表，可手动输入模型 ID。';
    throw new ModelError(res.status >= 400 ? res.status : 502, message + ' (HTTP ' + res.status + ')');
  }
  const data = await res.json();
  const rows = data?.data ?? data?.models ?? data;
  if (!Array.isArray(rows)) throw new ModelError(502, '接口未返回标准模型列表，请手动输入模型 ID。');
  return visionModels(rows);
}

export async function testVision(resolved: { baseUrl: string; apiKey: string; modelName: string }) {
  const palette = ['red', 'blue', 'green', 'yellow', 'black', 'white'];
  const canvas = createCanvas(384, 192);
  const ctx = canvas.getContext('2d');
  const colors = Array.from({ length: 3 }, (_, i) => {
    const [color] = palette.splice(randomInt(palette.length), 1);
    ctx.fillStyle = color;
    ctx.fillRect(i * 128, 0, 128, 192);
    return color;
  });
  const reply = await callOpenAiCompatibleChat({
    ...resolved,
    signal: AbortSignal.timeout(45000),
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'What are the colors of the three vertical stripes from left to right? Reply with only three English color names separated by spaces.' },
        { type: 'image_url', image_url: { url: canvas.toDataURL('image/png') } },
      ],
    }],
    maxTokens: 512,
  });
  const answer = reply.toLowerCase().match(/[a-z]+/g)?.join(' ');
  if (answer !== colors.join(' '))
    throw new ModelError(422, '模型未正确识别示例图片中的色带顺序。');
}
