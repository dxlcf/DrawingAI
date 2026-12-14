import 'dotenv/config';
import dns from 'dns/promises';
import net from 'net';
import express from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import type { Schema } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

interface CustomLlmConfig {
  provider?: 'builtin_gemini' | 'openai_compatible';
  baseUrl?: string;
  apiKey?: string;
  modelName?: string;
}

// Shared Gemini client (server-side only, with mandatory telemetry User-Agent)
function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('MISSING_GEMINI_API_KEY');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// ---------- Outbound URL validation (blocks loopback, private, and link-local/metadata ranges) ----------
function isPrivateOrReservedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
    if (lower.startsWith('fe80:') || lower.startsWith('ff')) return true; // link-local / multicast
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

async function validateExternalApiUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('请填写有效的 API Base URL。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('API Base URL 格式无效，请填写完整的 http(s):// 地址。');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('仅支持 http:// 或 https:// 协议的 API 地址。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL 中不允许包含内嵌认证信息，请使用独立的 API Key 字段。');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('出于网络安全限制，不允许请求本机或内网保留域名地址。');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('出于网络安全限制，不允许请求私有网段、环回或元数据 IP 地址。');
    }
    return parsed;
  }

  try {
    const addresses = await dns.lookup(host, { all: true });
    if (!addresses.length || addresses.some((a) => isPrivateOrReservedIp(a.address))) {
      throw new Error('目标域名解析至受限私有网络地址，请求已被拒绝。');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('受限私有网络')) {
      throw err;
    }
    throw new Error(`无法解析目标 API 域名 (${host})，请检查 URL 拼写是否正确。`);
  }

  return parsed;
}

function buildChatCompletionsEndpoint(baseUrl: URL): string {
  const cleanHref = baseUrl.toString().replace(/\/+$/, '');
  if (cleanHref.endsWith('/chat/completions')) {
    return cleanHref;
  }
  return `${cleanHref}/chat/completions`;
}

// ---------- OpenAI-Compatible Chat Completions Client ----------
type OpenAiMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' } }
    >;

interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: OpenAiMessageContent;
}

async function callOpenAiCompatibleChat(options: {
  baseUrl: string;
  apiKey: string;
  modelName: string;
  messages: OpenAiChatMessage[];
  expectJson?: boolean;
  maxTokens?: number;
}): Promise<string> {
  const validatedUrl = await validateExternalApiUrl(options.baseUrl);
  const endpoint = buildChatCompletionsEndpoint(validatedUrl);
  const model = options.modelName.trim();
  const apiKey = options.apiKey.trim();

  if (!model) {
    throw new Error('请先在系统设置中填写 Model Name（模型名称）。');
  }
  if (!apiKey) {
    throw new Error('请先在系统设置中填写对应模型的 API Key。');
  }

  const doRequest = async (withJsonMode: boolean) => {
    const body: Record<string, unknown> = {
      model,
      messages: options.messages,
    };
    if (withJsonMode) {
      body.response_format = { type: 'json_object' };
    }
    if (typeof options.maxTokens === 'number') {
      body.max_tokens = options.maxTokens;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });

      const rawText = await resp.text();
      if (!resp.ok) {
        let detail = rawText.slice(0, 300);
        try {
          const errObj = JSON.parse(rawText);
          detail = errObj?.error?.message || errObj?.message || detail;
        } catch {
          // keep text slice
        }
        return { ok: false as const, status: resp.status, detail };
      }

      const data = JSON.parse(rawText);
      const choice = data?.choices?.[0]?.message?.content;
      let content = '';
      if (typeof choice === 'string') {
        content = choice;
      } else if (Array.isArray(choice)) {
        content = choice
          .map((part: { type?: string; text?: string }) => (typeof part?.text === 'string' ? part.text : ''))
          .join('');
      }
      return { ok: true as const, content: content.trim() };
    } finally {
      clearTimeout(timer);
    }
  };

  let result = await doRequest(Boolean(options.expectJson));

  // Some OpenAI-compatible gateways/VL models do not support response_format: json_object -> retry once without it
  if (!result.ok && options.expectJson && result.status === 400) {
    const lowerDetail = result.detail.toLowerCase();
    if (lowerDetail.includes('response_format') || lowerDetail.includes('json_object') || lowerDetail.includes('unsupported')) {
      result = await doRequest(false);
    }
  }

  if (!result.ok) {
    if (result.status === 401 || result.status === 403) {
      throw new Error(`自定义模型接口鉴权失败 (HTTP ${result.status})，请检查 API Key 是否有效：${result.detail}`);
    }
    if (result.status === 404) {
      throw new Error(`自定义模型接口路径或模型名称不存在 (HTTP 404)，请核对 Base URL 与 Model Name：${result.detail}`);
    }
    if (result.status === 429) {
      throw new Error(`自定义模型接口触发限流或配额不足 (HTTP 429)：${result.detail}`);
    }
    throw new Error(`自定义模型接口返回错误 (HTTP ${result.status})：${result.detail}`);
  }

  return result.content;
}

function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  // Strip markdown code fences if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    }
    throw new Error('模型返回内容不是合法的 JSON 结构，请确认所选模型支持图像理解与 JSON 输出。');
  }
}

function resolveOpenAiConfig(llmConfig?: CustomLlmConfig): {
  useOpenAi: boolean;
  baseUrl: string;
  apiKey: string;
  modelName: string;
} {
  const mode = llmConfig?.provider;
  if (mode === 'openai_compatible') {
    return {
      useOpenAi: true,
      baseUrl: llmConfig?.baseUrl?.trim() || process.env.OPENAI_BASE_URL?.trim() || '',
      apiKey: llmConfig?.apiKey?.trim() || process.env.OPENAI_API_KEY?.trim() || '',
      modelName: llmConfig?.modelName?.trim() || process.env.OPENAI_MODEL_NAME?.trim() || '',
    };
  }
  return { useOpenAi: false, baseUrl: '', apiKey: '', modelName: '' };
}

// ---------- Gemini Structured Extraction Schema ----------
const DRAWING_EXTRACTION_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    layout_regions: {
      type: Type.ARRAY,
      description: '版面解析（宏观功能区分割）：将整张图纸划分为若干宏观功能区域框，如 视图区（主视图/剖视图/详图/方位图）、标题栏、明细栏、工程附表（设计数据表/管口表/参数表）、技术要求区、独立说明区',
      items: {
        type: Type.OBJECT,
        properties: {
          label: { type: Type.STRING, description: '区域具体名称，如 主视图（筒体立面）、A-A 剖视图、设计数据表、管口表、明细栏(BOM)、标题栏、技术要求区' },
          region_type: {
            type: Type.STRING,
            description: '必须为以下六类之一：标题栏、明细栏、工程附表、技术要求区、视图区、独立说明区',
          },
          box_2d: {
            type: Type.ARRAY,
            description: '该宏观版面区域在整图上的归一化 0-1000 边界框 [ymin, xmin, ymax, xmax]',
            items: { type: Type.INTEGER },
          },
        },
        required: ['label', 'region_type', 'box_2d'],
      },
    },
    title_block: {
      type: Type.OBJECT,
      description: '工程图纸标题栏核心字段',
      properties: {
        part_number: { type: Type.STRING, description: '图号/代号，如 ZX-2026-001' },
        part_name: { type: Type.STRING, description: '零件名称或装配体名称' },
        material: { type: Type.STRING, description: '材料牌号，如 45号钢、40Cr、HT250、6061-T6' },
        version: { type: Type.STRING, description: '版本/版次，如 A0、V2.1' },
        scale: { type: Type.STRING, description: '绘图比例，如 1:1、1:2、2:1' },
        designer: { type: Type.STRING, description: '设计者/制图人姓名' },
        sheet_size: { type: Type.STRING, description: '图幅规格，如 A0、A1、A2、A3、A4' },
      },
      required: ['part_number', 'part_name', 'material', 'version', 'scale', 'designer', 'sheet_size'],
    },
    bom_items: {
      type: Type.ARRAY,
      description: '装配图明细栏 / BOM 物料清单条目；若无明细栏，则返回空数组',
      items: {
        type: Type.OBJECT,
        properties: {
          seq: { type: Type.STRING, description: '序号，如 1、2、3' },
          part_number: { type: Type.STRING, description: '子件图号或国标代号，如 ZX-2026-001 或 GB/T 276-6209' },
          name: { type: Type.STRING, description: '子件或标准件名称' },
          material: { type: Type.STRING, description: '子件材料' },
          quantity: { type: Type.NUMBER, description: '数量（数字）' },
          unit_weight: { type: Type.STRING, description: '单重，如 2.4kg' },
          notes: { type: Type.STRING, description: '备注，如 外购、标准件、自制' },
        },
        required: ['seq', 'part_number', 'name', 'material', 'quantity', 'unit_weight', 'notes'],
      },
    },
    other_tables: {
      type: Type.ARRAY,
      description: '除标题栏和BOM明细栏之外的所有其他工程表格（如：设计数据表、管口表、技术特性表、焊接参数表、齿轮/花键参数表、电气端子接线表、修订变更记录表等）',
      items: {
        type: Type.OBJECT,
        properties: {
          table_name: { type: Type.STRING, description: '表格标题名称，如 设计数据表、管口表、技术特性表' },
          table_type: { type: Type.STRING, description: '表格类别，如 设计数据表、管口表、参数表、修订记录表、端子表、其他表格' },
          headers: {
            type: Type.ARRAY,
            description: '表头列名数组',
            items: { type: Type.STRING },
          },
          rows: {
            type: Type.ARRAY,
            description: '表格逐行数据（二维字符串数组，每行长度与 headers 对应）',
            items: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          box_2d: {
            type: Type.ARRAY,
            description: '该表格在图纸上的归一化 0-1000 边界框 [ymin, xmin, ymax, xmax]',
            items: { type: Type.INTEGER },
          },
        },
        required: ['table_name', 'table_type', 'headers', 'rows', 'box_2d'],
      },
    },
    technical_requirements: {
      type: Type.ARRAY,
      description: '图纸上的编号技术要求条款全文（热处理、制造检验标准、表面处理、未注公差、探伤、防腐等）',
      items: { type: Type.STRING },
    },
    standalone_texts: {
      type: Type.ARRAY,
      description: '仅限与具体视图图形无关的图面独立文字（如：图框外围说明、通用附注、第一角画法/标准声明、保密/审签说明等）；严禁将视图标题、剖视名称或视图引线注释放入此处',
      items: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING, description: '文字内容' },
          type: { type: Type.STRING, description: '类别：通用附注、图框标注、标准声明、图签说明' },
          box_2d: {
            type: Type.ARRAY,
            description: '归一化 0-1000 边界框 [ymin, xmin, ymax, xmax]',
            items: { type: Type.INTEGER },
          },
        },
        required: ['text', 'type', 'box_2d'],
      },
    },
    semantic_dimensions: {
      type: Type.ARRAY,
      description: '视图区语义标注：包含视图区内所有尺寸、公差、粗糙度、形位公差、基准，以及所有与视图关联的视图标识（如 A-A 剖视、局部放大 I、接管焊接接头详图）和引线注释（如 R1.5 越程槽、管口/焊缝引出说明）',
      items: {
        type: Type.OBJECT,
        properties: {
          semantic_key: {
            type: Type.STRING,
            description: '必须结合对象名称、所在视图、几何方位与指向关系给出的具体工程语义键名（例如：主轴左端轴承配合段外径、法兰接管焊接接头详图标题、右端轴颈表面粗糙度），严禁使用“尺寸”“文字”等泛泛名称',
          },
          value: { type: Type.STRING, description: '原始标注值或视图标注文本，如 Φ45k6、Ra0.8、◎ Φ0.015 A、A-A 剖视、法兰接管焊接接头详图' },
          numeric_value: {
            type: Type.NUMBER,
            description: '提取的主数值（用于数值范围过滤，如 Φ45k6 -> 45，Ra0.8 -> 0.8，0.015 -> 0.015；纯文字类视图标识/引线注释/基准可填 0）',
          },
          unit: { type: Type.STRING, description: '单位，如 mm、μm、°、空字符串' },
          category: {
            type: Type.STRING,
            description: '必须为以下七类之一：尺寸、公差、粗糙度、形位公差、基准、视图标识、引线注释',
          },
          confidence: { type: Type.NUMBER, description: '识别置信度，0 到 1 之间的小数' },
          box_2d: {
            type: Type.ARRAY,
            description: '归一化 0-1000 边界框 [ymin, xmin, ymax, xmax]',
            items: { type: Type.INTEGER },
          },
        },
        required: ['semantic_key', 'value', 'numeric_value', 'unit', 'category', 'confidence', 'box_2d'],
      },
    },
    flags: {
      type: Type.OBJECT,
      description: '综合整张图纸生成的图纸类型、专业分类、材料规格与工艺精度标签',
      properties: {
        drawing_category: {
          type: Type.ARRAY,
          description: '图纸类型与专业分类标签（支持多专业），如 零件图、装配图、设备总图、化工压力容器图、电气原理图、接线图、P&ID工艺流程图、轴类零件、钣金图',
          items: { type: Type.STRING },
        },
        material_tags: {
          type: Type.ARRAY,
          description: '材料、介质或核心规格标签，如 45号钢、304不锈钢、HT250、铝合金、AC380V',
          items: { type: Type.STRING },
        },
        process_and_precision_flags: {
          type: Type.ARRAY,
          description: '工艺、标准与精度特征标签，如 IT6高精度、需表面淬火、含形位公差严控、需磁粉探伤、NB/T47003.1压力容器、需水压试验',
          items: { type: Type.STRING },
        },
        summary: {
          type: Type.STRING,
          description: '100字以内的工程语义摘要，概括图纸类型、对象用途、材料规格、关键参数与技术要求，便于 RAG 检索',
        },
      },
      required: ['drawing_category', 'material_tags', 'process_and_precision_flags', 'summary'],
    },
  },
  required: [
    'layout_regions',
    'title_block',
    'bom_items',
    'other_tables',
    'technical_requirements',
    'standalone_texts',
    'semantic_dimensions',
    'flags',
  ],
};

const OPENAI_JSON_STRUCTURE_GUIDE = `
请严格仅输出一个合法的 JSON 对象（不要输出额外解释文字），必须严格符合以下 JSON 结构：
{
  "layout_regions": [
    {
      "label": "宏观区域名称如 主视图、设计数据表、管口表、明细栏、标题栏、技术要求区",
      "region_type": "标题栏|明细栏|工程附表|技术要求区|视图区|独立说明区",
      "box_2d": [ymin, xmin, ymax, xmax]
    }
  ],
  "title_block": {
    "part_number": "图号/代号",
    "part_name": "图纸/零件/设备或装配体名称",
    "material": "材料牌号",
    "version": "版本号",
    "scale": "比例",
    "designer": "设计者",
    "sheet_size": "图幅如A3"
  },
  "bom_items": [
    {
      "seq": "1",
      "part_number": "子件图号或国标代号",
      "name": "子件名称",
      "material": "材料",
      "quantity": 1,
      "unit_weight": "单重如2.4kg",
      "notes": "备注"
    }
  ],
  "other_tables": [
    {
      "table_name": "如 设计数据表、管口表、参数表、端子表",
      "table_type": "设计数据表|管口表|参数表|修订记录表|端子表|其他表格",
      "headers": ["列1", "列2"],
      "rows": [["值1", "值2"]],
      "box_2d": [ymin, xmin, ymax, xmax]
    }
  ],
  "technical_requirements": ["1. 技术要求全文..."],
  "standalone_texts": [
    {
      "text": "仅限与具体视图无关的图框外说明、通用附注、标准声明",
      "type": "通用附注|图框标注|标准声明|图签说明",
      "box_2d": [ymin, xmin, ymax, xmax]
    }
  ],
  "semantic_dimensions": [
    {
      "semantic_key": "视图区语义键名（含尺寸/公差/粗糙度/形位公差/基准/视图标识/引线注释）",
      "value": "原始标注值或视图文本，如 Φ45k6、A-A 剖视、法兰接管焊接接头详图",
      "numeric_value": 45,
      "unit": "mm",
      "category": "尺寸|公差|粗糙度|形位公差|基准|视图标识|引线注释",
      "confidence": 0.95,
      "box_2d": [ymin, xmin, ymax, xmax]
    }
  ],
  "flags": {
    "drawing_category": ["设备总图", "压力容器/过滤设备"],
    "material_tags": ["304不锈钢"],
    "process_and_precision_flags": ["NB/T47003.1", "需射线探伤"],
    "summary": "100字以内的工程语义摘要"
  }
}
注意：box_2d 必须为 [ymin, xmin, ymax, xmax] 归一化 0-1000 整数坐标数组。`;

function normalizeBox2d(box: unknown): [number, number, number, number] {
  if (!Array.isArray(box) || box.length < 4) {
    return [0, 0, 0, 0];
  }
  const nums = box.slice(0, 4).map((v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1000, Math.round(n)));
  });
  const ymin = Math.min(nums[0], nums[2]);
  const ymax = Math.max(nums[0], nums[2]);
  const xmin = Math.min(nums[1], nums[3]);
  const xmax = Math.max(nums[1], nums[3]);
  return [ymin, xmin, ymax, xmax];
}

function normalizeCategory(
  raw: string
): '尺寸' | '公差' | '粗糙度' | '形位公差' | '基准' | '视图标识' | '引线注释' {
  const s = String(raw || '').trim();
  if (s.includes('视图') || s.includes('剖视') || s.includes('详图') || s.includes('放大')) return '视图标识';
  if (s.includes('引线') || s.includes('注释') || s.includes('管口') || s.includes('焊缝')) return '引线注释';
  if (s.includes('形位')) return '形位公差';
  if (s.includes('粗糙')) return '粗糙度';
  if (s.includes('公差')) return '公差';
  if (s.includes('基准')) return '基准';
  return '尺寸';
}

function normalizeRegionType(
  raw: string
): '标题栏' | '明细栏' | '工程附表' | '技术要求区' | '视图区' | '独立说明区' {
  const s = String(raw || '').trim();
  if (s.includes('标题')) return '标题栏';
  if (s.includes('明细') || s.toUpperCase().includes('BOM')) return '明细栏';
  if (s.includes('附表') || s.includes('数据表') || s.includes('管口') || s.includes('参数表') || s.includes('表')) return '工程附表';
  if (s.includes('技术要求')) return '技术要求区';
  if (s.includes('说明') || s.includes('附注')) return '独立说明区';
  return '视图区';
}

function normalizeExtraction(parsed: Record<string, unknown>) {
  const tb = (parsed?.title_block as Record<string, unknown>) || {};
  const fl = (parsed?.flags as Record<string, unknown>) || {};
  const rawDrawingCategory = Array.isArray(fl.drawing_category)
    ? fl.drawing_category
    : Array.isArray(fl.part_category)
    ? fl.part_category
    : [];

  return {
    layout_regions: Array.isArray(parsed?.layout_regions)
      ? parsed.layout_regions.map((reg: Record<string, unknown>, idx: number) => ({
          id: `lay-${Date.now()}-${idx}`,
          label: String(reg?.label ?? `版面区域 ${idx + 1}`),
          region_type: normalizeRegionType(String(reg?.region_type ?? '视图区')),
          box_2d: normalizeBox2d(reg?.box_2d),
        }))
      : [],
    title_block: {
      part_number: String(tb.part_number ?? ''),
      part_name: String(tb.part_name ?? ''),
      material: String(tb.material ?? ''),
      version: String(tb.version ?? ''),
      scale: String(tb.scale ?? ''),
      designer: String(tb.designer ?? ''),
      sheet_size: String(tb.sheet_size ?? ''),
    },
    bom_items: Array.isArray(parsed?.bom_items)
      ? parsed.bom_items.map((item: Record<string, unknown>, idx: number) => ({
          id: `bom-${Date.now()}-${idx}`,
          seq: String(item?.seq ?? idx + 1),
          part_number: String(item?.part_number ?? ''),
          name: String(item?.name ?? ''),
          material: String(item?.material ?? ''),
          quantity: Number.isFinite(Number(item?.quantity)) ? Number(item?.quantity) : 1,
          unit_weight: String(item?.unit_weight ?? ''),
          notes: String(item?.notes ?? ''),
        }))
      : [],
    other_tables: Array.isArray(parsed?.other_tables)
      ? parsed.other_tables.map((tbl: Record<string, unknown>, idx: number) => {
          const headers = Array.isArray(tbl?.headers)
            ? tbl.headers.map((h: unknown) => String(h ?? ''))
            : [];
          const rows = Array.isArray(tbl?.rows)
            ? tbl.rows.map((r: unknown) =>
                Array.isArray(r) ? r.map((c: unknown) => String(c ?? '')) : [String(r ?? '')]
              )
            : [];
          return {
            id: `tbl-${Date.now()}-${idx}`,
            table_name: String(tbl?.table_name ?? `工程附表 ${idx + 1}`),
            table_type: String(tbl?.table_type ?? '参数表'),
            headers,
            rows,
            box_2d: tbl?.box_2d ? normalizeBox2d(tbl.box_2d) : undefined,
          };
        })
      : [],
    technical_requirements: Array.isArray(parsed?.technical_requirements)
      ? parsed.technical_requirements.map((t: unknown) => String(t))
      : [],
    standalone_texts: Array.isArray(parsed?.standalone_texts)
      ? parsed.standalone_texts.map((item: Record<string, unknown>, idx: number) => ({
          id: `txt-${Date.now()}-${idx}`,
          text: String(item?.text ?? ''),
          type: String(item?.type ?? '通用附注'),
          box_2d: normalizeBox2d(item?.box_2d),
        }))
      : [],
    semantic_dimensions: Array.isArray(parsed?.semantic_dimensions)
      ? parsed.semantic_dimensions.map((item: Record<string, unknown>, idx: number) => {
          const category = normalizeCategory(String(item?.category ?? '尺寸'));
          const isPureTextCat = category === '视图标识' || category === '引线注释' || category === '基准';
          const numRaw = item?.numeric_value;
          const numericVal =
            !isPureTextCat &&
            numRaw !== null &&
            numRaw !== undefined &&
            numRaw !== '' &&
            Number.isFinite(Number(numRaw))
              ? Number(numRaw)
              : !isPureTextCat
              ? null
              : numRaw !== null && numRaw !== undefined && Number(numRaw) !== 0 && Number.isFinite(Number(numRaw))
              ? Number(numRaw)
              : null;
          return {
            id: `dim-${Date.now()}-${idx}`,
            semantic_key: String(item?.semantic_key ?? `视图区标注 ${idx + 1}`),
            value: String(item?.value ?? ''),
            numeric_value: numericVal,
            unit: String(item?.unit ?? ''),
            category,
            confidence: Math.max(
              0,
              Math.min(1, Number.isFinite(Number(item?.confidence)) ? Number(item?.confidence) : 0.85)
            ),
            box_2d: normalizeBox2d(item?.box_2d),
          };
        })
      : [],
    flags: {
      drawing_category: rawDrawingCategory.map((s: unknown) => String(s)),
      material_tags: Array.isArray(fl.material_tags)
        ? fl.material_tags.map((s: unknown) => String(s))
        : [],
      process_and_precision_flags: Array.isArray(fl.process_and_precision_flags)
        ? fl.process_and_precision_flags.map((s: unknown) => String(s))
        : [],
      summary: String(fl.summary ?? ''),
    },
  };
}

function formatApiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw === 'MISSING_GEMINI_API_KEY') {
    return {
      status: 500,
      message:
        '服务端未配置默认 GEMINI_API_KEY，您可以在 Settings > Secrets 中配置，或在“系统设置”中切换为自定义 OpenAI 兼容模型。',
    };
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID') || raw.includes('403')) {
    return {
      status: 403,
      message: raw.includes('自定义模型')
        ? raw
        : 'Gemini API 鉴权失败，请在 Settings > Secrets 面板中核对您的 API Key。',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: raw.includes('自定义模型')
        ? raw
        : '当前 Gemini API 配额已达上限，请稍后重试或切换自定义模型。',
    };
  }
  if (raw.includes('出于网络安全限制') || raw.includes('API Base URL') || raw.includes('请先在系统设置中填写')) {
    return { status: 400, message: raw };
  }
  return {
    status: 500,
    message: raw.startsWith('自定义模型') || raw.startsWith('无法解析') ? raw : `AI 服务调用失败：${raw}`,
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '35mb' }));

  // 0. Test Custom OpenAI-Compatible Provider Connection
  app.post('/api/ai/test-provider', async (req: Request, res: Response) => {
    try {
      const { llmConfig } = req.body as { llmConfig?: CustomLlmConfig };
      const resolved = resolveOpenAiConfig(llmConfig);
      if (!resolved.useOpenAi) {
        // Test built-in Gemini key presence without leaking key
        const hasKey = Boolean(process.env.GEMINI_API_KEY);
        res.json({
          ok: hasKey,
          provider: 'builtin_gemini',
          model: 'gemini-4-hydrogen',
          message: hasKey
            ? '内置 Gemini 多模态引擎已就绪。'
            : '服务端尚未配置 GEMINI_API_KEY，您可切换为自定义 OpenAI 兼容模型。',
        });
        return;
      }

      const startMs = Date.now();
      const reply = await callOpenAiCompatibleChat({
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        modelName: resolved.modelName,
        messages: [
          {
            role: 'user',
            content: '请仅回复 OK 二字用于连通性测试。',
          },
        ],
        maxTokens: 16,
      });
      const latencyMs = Date.now() - startMs;

      res.json({
        ok: true,
        provider: 'openai_compatible',
        model: resolved.modelName,
        latencyMs,
        message: `连接成功（模型 ${resolved.modelName}，响应耗时 ${latencyMs}ms，返回：${reply.slice(0, 32)}）`,
      });
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ ok: false, error: formatted.message });
    }
  });

  // 1. Multimodal Engineering Drawing Full-Element Extraction (Gemini OR OpenAI-Compatible)
  app.post('/api/ai/analyze-drawing', async (req: Request, res: Response) => {
    try {
      const { imageBase64, mimeType, dxfTextContext, fileName, pageNumber, llmConfig } =
        req.body as {
          imageBase64?: string;
          mimeType?: string;
          dxfTextContext?: string;
          fileName?: string;
          pageNumber?: number;
          llmConfig?: CustomLlmConfig;
        };

      if (!imageBase64 || typeof imageBase64 !== 'string') {
        res.status(400).json({ error: '缺少图纸图像数据 (imageBase64)。' });
        return;
      }

      const cleanedBase64 = imageBase64.includes(',')
        ? imageBase64.split(',')[1]
        : imageBase64;
      const safeMime = mimeType && mimeType.startsWith('image/') ? mimeType : 'image/png';

      const baseSystemInstruction = `你是资深跨专业工业工程图纸（机械、化工压力容器、电气原理图、工艺流程图、GB/T、ISO、ASME）AI全要素解析专家。
请仔细阅读用户上传的工程图纸图像（以及可能附带的 DXF 矢量文本实体上下文），完整提取图纸上的所有工程要素，并严格按照 JSON Schema 输出中文结果。

核心规范（必须严格区分“宏观版面解析”与“微观视图区标注”两层区域）：
0. 【版面解析 layout_regions（宏观版面功能区分割）】：
   - 将整张图纸划分为清晰的大区块边界框（box_2d），覆盖：各个独立视图区域（region_type: "视图区"，如 主视图、A-A剖视图、局部放大I、管口方位图、焊接接头详图）、标题栏（"标题栏"）、明细栏（"明细栏"）、每一张额外工程表格（"工程附表"，如 设计数据表、管口表、技术特性表）、技术要求文本块（"技术要求区"）以及图面独立附注区（"独立说明区"）。
1. 【视图区语义标注 semantic_dimensions（微观标注层，最高优先级）】：
   - 严禁输出“尺寸”、“外径”、“长度”、“粗糙度”、“文字”等泛泛且缺乏工程定位的键名！
   - 必须结合对象名称、所在视图（主视图/剖视图/详图/局部放大/方位图）、几何方位与指向关系，赋予精准的工程语义键名。
   - **所有与视图图形直接关联的文字**（例如视图标题/剖视名称如“A-A 剖视”、“局部放大 I (2:1)”、“法兰、接管焊接接头详图”，以及视图上的引线注释如“R1.5 越程槽”、管口/焊缝/方位角引出标注）**必须归入 semantic_dimensions**，并将 category 设为“视图标识”或“引线注释”，切勿放入 standalone_texts！
   - 正例："主轴左端轴承配合段外径" -> "Φ45k6"（公差）；"轴颈配合段表面粗糙度" -> "Ra0.8"（粗糙度）；"输出轴键槽断面剖视标识" -> "A-A 剖视"（视图标识）；"法兰与接管焊接接头详图标题" -> "法兰、接管焊接接头详图"（视图标识）；"轴肩退刀越程槽引线说明" -> "R1.5 越程槽"（引线注释）。
   - numeric_value 必须提取出可用于数值范围过滤的核心主数值（例如 Φ45k6 提取 45，Ra0.8 提取 0.8，120±0.1 提取 120，◎ Φ0.015 A 提取 0.015；纯文字视图标识/基准可填 0）。
   - box_2d 必须为该标注在图像上的精确归一化坐标 [ymin, xmin, ymax, xmax]（整数范围 0-1000）。
   - confidence 客观评估识别清晰度（清晰 0.90-0.99，轻微模糊或遮挡 0.55-0.74）。
2. 【标题栏 title_block】：准确读取图号、名称、材料、版本、比例、设计者、图幅；未标注字段填空字符串 ""。
3. 【明细栏 bom_items】：逐行提取明细栏 / 物料清单；无明细栏则返回 []。
4. 【其他工程表格 other_tables】：工业图纸往往除标题栏和 BOM 外还包含重要附表（例如：设计数据表、管口表、技术特性表、焊接参数表、齿轮/花键参数表、电气端子接线表、修订变更表等）。请务必完整识别并按 table_name、table_type、headers、rows 与 box_2d 结构化提取每一张附表！若无其他表格则返回 []。
5. 【技术要求 technical_requirements】：逐条提取技术要求区编号条款全文。
6. 【独立说明 standalone_texts】：仅提取与具体视图无关的图面全局文字（如图框外围说明、第一角画法/制图标准声明、通用附注等）；与视图关联的标题和引线文字必须放入 semantic_dimensions。
7. 【AI标签 flags】：
   - drawing_category：准确标注图纸类型与专业分类（不限于机械零件，可为：零件图、装配图、设备总图、化工压力容器图、电气原理图、接线图、P&ID工艺流程图、钣金图、轴类零件等）。
   - material_tags：材料、介质或核心电气/工艺规格标签。
   - process_and_precision_flags：工艺、执行标准与精度标记。
   - summary：100字以内的工程语义摘要，便于 RAG 检索。`;

      let userPrompt = `请对这张工业工程图纸进行全要素深度解析。`;
      if (fileName) {
        userPrompt += `\n源文件名：${fileName}${pageNumber ? `（第 ${pageNumber} 页）` : ''}`;
      }
      if (dxfTextContext && dxfTextContext.trim().length > 0) {
        const truncatedDxf = dxfTextContext.slice(0, 12000);
        userPrompt += `\n\n以下为前端从 DXF 源文件直接提取的 TEXT/MTEXT/DIMENSION 矢量文本实体，请结合图纸视觉位置与该辅助文本交叉验证，确保文字、公差符号与图号零差错：\n---\n${truncatedDxf}\n---`;
      }

      const openAiCfg = resolveOpenAiConfig(llmConfig);
      let parsed: Record<string, unknown>;

      if (openAiCfg.useOpenAi) {
        const dataUrl = `data:${safeMime};base64,${cleanedBase64}`;
        const rawText = await callOpenAiCompatibleChat({
          baseUrl: openAiCfg.baseUrl,
          apiKey: openAiCfg.apiKey,
          modelName: openAiCfg.modelName,
          expectJson: true,
          messages: [
            {
              role: 'system',
              content: `${baseSystemInstruction}\n\n${OPENAI_JSON_STRUCTURE_GUIDE}`,
            },
            {
              role: 'user',
              content: [
                { type: 'text', text: userPrompt },
                {
                  type: 'image_url',
                  image_url: { url: dataUrl, detail: 'high' },
                },
              ],
            },
          ],
        });
        parsed = extractJsonObject(rawText);
      } else {
        const ai = getGeminiClient();
        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: safeMime,
                  data: cleanedBase64,
                },
              },
              { text: userPrompt },
            ],
          },
          config: {
            systemInstruction: baseSystemInstruction,
            responseMimeType: 'application/json',
            responseSchema: DRAWING_EXTRACTION_SCHEMA,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          },
        });

        const rawText = (response.text ?? '{}').trim();
        parsed = extractJsonObject(rawText);
      }

      res.json({ extraction: normalizeExtraction(parsed) });
    } catch (err) {
      console.error('[analyze-drawing] failed:', err instanceof Error ? err.message : 'unknown error');
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 2. Knowledge Base RAG Q&A Endpoint (Gemini OR OpenAI-Compatible)
  app.post('/api/ai/rag-chat', async (req: Request, res: Response) => {
    try {
      const { query, history, knowledgeBase, llmConfig } = req.body as {
        query?: string;
        history?: Array<{ role: 'user' | 'model'; text: string }>;
        knowledgeBase?: unknown[];
        llmConfig?: CustomLlmConfig;
      };

      if (!query || typeof query !== 'string' || !query.trim()) {
        res.status(400).json({ error: '请输入查询问题。' });
        return;
      }

      const corpusJson = JSON.stringify(knowledgeBase ?? [], null, 2);

      const systemInstruction = `你是 DrawingAI Pro 工业工程图纸知识库的专业 RAG 检索与工程分析助手。
下面是当前知识库中已入库的全部工程图纸结构化 JSON 语料（包含每张图纸的标题栏、BOM明细、其他工程附表如设计数据表/管口表/技术特性表、技术要求、视图区语义标注、图纸类型与专业分类标签及摘要）：

<KNOWLEDGE_BASE>
${corpusJson}
</KNOWLEDGE_BASE>

回答规范（必须严格遵守）：
1. 严格基于 <KNOWLEDGE_BASE> 中的真实数据进行分析、筛选、数值比较与汇总，绝不编造知识库中不存在的图纸、尺寸或材料。如果知识库中没有符合条件的图纸，请明确告知用户。
2. 每当你提及或引用某张图纸时，**必须在句中或段落中附带标准可点击引用标记，格式严格为：[图号:实际图号]**（例如：[图号:ZX-2026-001]、[图号:ZP-2026-100]）。请使用知识库中每张图纸精确的 title_block.part_number 值，不要改变大小写或增删空格。
3. 当用户要求对比尺寸、公差、粗糙度或材料时，请使用清晰的结构化要点或 Markdown 表格进行直观对比，并注明原始标注值（如 Φ45k6、Ra0.8）及对应的工程语义键名。
4. 全程使用专业、简练的中文工程术语回答。`;

      const openAiCfg = resolveOpenAiConfig(llmConfig);
      let answer = '';

      if (openAiCfg.useOpenAi) {
        const messages: OpenAiChatMessage[] = [{ role: 'system', content: systemInstruction }];
        if (Array.isArray(history)) {
          for (const msg of history.slice(-8)) {
            if (msg && (msg.role === 'user' || msg.role === 'model') && typeof msg.text === 'string') {
              messages.push({
                role: msg.role === 'model' ? 'assistant' : 'user',
                content: msg.text,
              });
            }
          }
        }
        messages.push({ role: 'user', content: query.trim() });

        answer = await callOpenAiCompatibleChat({
          baseUrl: openAiCfg.baseUrl,
          apiKey: openAiCfg.apiKey,
          modelName: openAiCfg.modelName,
          messages,
        });
      } else {
        const ai = getGeminiClient();
        const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
        if (Array.isArray(history)) {
          for (const msg of history.slice(-8)) {
            if (msg && (msg.role === 'user' || msg.role === 'model') && typeof msg.text === 'string') {
              contents.push({
                role: msg.role,
                parts: [{ text: msg.text }],
              });
            }
          }
        }
        contents.push({
          role: 'user',
          parts: [{ text: query.trim() }],
        });

        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents,
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        });
        answer = (response.text ?? '').trim();
      }

      res.json({ answer });
    } catch (err) {
      console.error('[rag-chat] failed:', err instanceof Error ? err.message : 'unknown error');
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 3. Standard DWG -> PDF Conversion Endpoint (pre-wired contract)
  app.get('/api/convert/health', (_req: Request, res: Response) => {
    const envTarget = process.env.DWG_CONVERTER_API_URL || '';
    res.json({
      ok: true,
      endpoint: '/api/convert/dwg-to-pdf',
      externalConverterConfigured: Boolean(envTarget),
    });
  });

  app.post('/api/convert/dwg-to-pdf', upload.single('file'), async (req: Request, res: Response) => {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: '未收到 DWG 文件（请通过 multipart/form-data 字段 file 上传）。' });
        return;
      }

      const targetUrl = process.env.DWG_CONVERTER_API_URL?.trim();
      if (!targetUrl) {
        res.status(501).json({
          configured: false,
          code: 'DWG_CONVERTER_NOT_CONFIGURED',
          message:
            '当前未配置外部 DWG 转 PDF 后端转换服务。请在“系统设置”中填写外部 DWG 转换 API 地址，或使用内置示例 PDF 模拟转换结果继续体验。',
        });
        return;
      }

      const validatedUrl = await validateExternalApiUrl(targetUrl);
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(file.buffer)], { type: file.mimetype || 'application/acad' });
      formData.append('file', blob, file.originalname || 'drawing.dwg');

      const upstream = await fetch(validatedUrl.toString(), {
        method: 'POST',
        body: formData,
        redirect: 'error',
      });

      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => '');
        res.status(upstream.status).json({
          error: `外部 DWG 转换服务返回错误 (${upstream.status}): ${errText || upstream.statusText}`,
        });
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'application/pdf';
      const pdfBuffer = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', 'inline; filename="converted.pdf"');
      res.send(pdfBuffer);
    } catch (err) {
      console.error('[dwg-to-pdf] failed:', err instanceof Error ? err.message : 'unknown error');
      res.status(502).json({
        error: `DWG 转换请求失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  // Frontend serving: Vite middleware in dev, static dist in production
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DrawingAI Pro server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
