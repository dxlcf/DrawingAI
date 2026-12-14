import { callOpenAiCompatibleChat, ModelError, validateExternalApiUrl } from './model.ts';

export function visionModels(rows: unknown[]) {
  const found = new Map<string, number>();
  for (const row of rows) {
    const m = typeof row === 'string' ? { id: row } : (row as Record<string, any>);
    const id = typeof m?.id === 'string' ? m.id.trim() : '';
    if (!id) continue;
    const inputs =
      m.architecture?.input_modalities ??
      m.input_modalities ??
      m.modalities?.input ??
      m.capabilities?.input_modalities ??
      m.architecture?.modality?.split?.('->')[0]?.split('+');
    const vision = m.capabilities?.vision ?? m.supports_vision;
    const explicit =
      Array.isArray(inputs) && inputs.length
        ? inputs.some((x) => /^(image|images|vision|image_url)$/i.test(x))
        : typeof vision === 'boolean'
          ? vision
          : undefined;
    if (explicit === false || /embedding|rerank|tts|whisper|dall-e|gpt-image|moderation/i.test(id))
      continue;
    const score = explicit
      ? 2
      : /vision|[-_.]vl(m)?\b|multimodal|gpt-4(o|\.1)|gpt-5|claude-([345]|sonnet|opus|haiku)|gemini|pixtral|internvl|llava|omni/i.test(
            id,
          )
        ? 1
        : 0;
    found.set(id, Math.max(found.get(id) ?? 0, score));
  }
  return [...found]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id, score]) => ({ id, capability: ['unknown', 'likely', 'image'][score] }));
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

// A small, solid red PNG. No user drawing is sent during the test.
export async function testVision(resolved: { baseUrl: string; apiKey: string; modelName: string }) {
  const reply = await callOpenAiCompatibleChat({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    modelName: resolved.modelName,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is the solid color of this image? Reply with one English word.' },
          {
            type: 'image_url',
            image_url: {
              url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABWklEQVR4nO3OQQ0AMBAEofVv+iqDxzRBALvtg/wgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwg7gEgaMOyrMtNTwAAAABJRU5ErkJggg==',
            },
          },
        ],
      },
    ],
    maxTokens: 64,
  });
  if (!/^(red|红色?)[.!。!！]?$/i.test(reply.trim()))
    throw new ModelError(422, '模型未正确识别测试图片，请检查视觉能力。');
}
