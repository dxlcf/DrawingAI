import 'dotenv/config';
import { analyzeBaseline, drawingPrompt, baseSystemInstruction, normalizeExtraction } from './server/extraction.ts';
import { analyzeDwg } from './server/agent.ts';
import { CadError, checkCad, convertDwg, parseDwg } from './server/cad.ts';
import { Progress } from './server/progress.ts';
import { resultSummary, formatBytes } from './src/lib/progress.ts';
import { validateExternalApiUrl, resolveOpenAiConfig, callOpenAiCompatibleChat, extractJsonObject, type CustomLlmConfig, type OpenAiChatMessage } from './server/model.ts';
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

function formatApiError(err: unknown): { status: number; message: string } {
  if (err instanceof CadError) return { status: err.status, message: err.message };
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
  limits: { fileSize: 50 * 1024 * 1024, files: 1, fields: 0 },
});

const receiveDwg: express.RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'DWG 文件大小不能超过 50 MB。' });
    } else if (err || !req.file) {
      res.status(400).json({ error: '请通过 multipart/form-data 字段 file 上传一个 DWG。' });
    } else if (!/^AC10\d{2}$/.test(req.file.buffer.toString('latin1', 0, 6))) {
      res.status(400).json({ error: '无效的 DWG 文件头。' });
    } else {
      res.setHeader('Cache-Control', 'no-store');
      next();
    }
  });
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '35mb' }));

  app.get('/api/ai/defaults', (_req, res) => {
    res.json({ provider: resolveOpenAiConfig().useOpenAi ? 'openai_compatible' : 'builtin_gemini' });
  });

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
    const progress = new Progress(req, res);
    try {
      const { imageBase64, mimeType, dwgBase64, dxfTextContext, fileName, pageNumber, llmConfig } =
        req.body as {
          imageBase64?: string;
          dwgBase64?: string;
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

      const cleanedBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
      const safeMime = mimeType && mimeType.startsWith('image/') ? mimeType : 'image/png';

      const openAiCfg = resolveOpenAiConfig(llmConfig);
      if (openAiCfg.useOpenAi) {
        const imageDataUrl = `data:${safeMime};base64,${cleanedBase64}`;
        if (
          dwgBase64 &&
          (typeof dwgBase64 !== 'string' ||
            !/^AC10\d{2}$/.test(Buffer.from(dwgBase64.slice(0, 8), 'base64').toString('ascii')))
        ) {
          res.status(400).json({ error: '无效的 DWG 文件头' });
          return;
        }
        const cad = dwgBase64
          ? await progress.run(
              'entities',
              '提取原始文字、尺寸与明细栏',
              () => parseDwg(Buffer.from(dwgBase64, 'base64'), progress.signal),
              (p) => ({
                detail: `${p.texts.length} 条文字 · ${p.dimensions.length} 个尺寸 · ${p.bom.length} 行明细`,
                output: [
                  ['图幅', p.sheet],
                  ...Object.entries(p.title),
                  ['原始尺寸', p.dimensions.map((d) => d.text).join('、')],
                  ['明细名称', p.bom.map((row) => row[2]).join('、')],
                  ['管口明细', p.ports.length + ' 行'],
                ] as [string, string][],
              })
            )
          : null;
        const extraction = cad
          ? await analyzeDwg(cad, imageDataUrl, openAiCfg, undefined, progress)
          : await analyzeBaseline(
              { imageDataUrl, fileName, pageNumber, dxfTextContext },
              openAiCfg,
              undefined,
              progress
            );
        if (progress.streaming) progress.finish({ type: 'result', extraction });
        else res.json({ extraction });
        return;
      } else {
        const userPrompt = drawingPrompt({ fileName, pageNumber, dxfTextContext });
        const model = 'gemini-4-hydrogen';
        const response = await progress.run(
          'vision',
          '识别版面、图签、尺寸、表格和技术要求',
          (hooks) =>
            getGeminiClient().models.generateContent({
              model,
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
                abortSignal: hooks.signal,
                systemInstruction: baseSystemInstruction,
                responseMimeType: 'application/json',
                responseSchema: DRAWING_EXTRACTION_SCHEMA,
                thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
              },
            }),
          (r) => `已接收 ${r.text?.length || 0} 个字符`,
          model
        );
        const extraction = await progress.run(
          'merge',
          '校验字段并归一化标注坐标',
          () => normalizeExtraction(extractJsonObject(response.text ?? '')),
          resultSummary
        );
        if (progress.streaming) progress.finish({ type: 'result', extraction });
        else res.json({ extraction });
      }
    } catch (err) {
      if (progress.signal.aborted) return;
      const formatted = formatApiError(err);
      if (progress.streaming) {
        // Provider error bodies can contain private request details.
        const safe =
          err instanceof SyntaxError
            ? '模型返回的数据格式异常，请重新解析。'
            : err instanceof Error && err.name === 'AbortError'
              ? '模型响应超时，请稍后重试。'
              : formatted.message.startsWith('自定义模型')
                ? formatted.message.split('：')[0]
                : formatted.message.startsWith('AI 服务调用失败') &&
                    !/JSON 结构|图面分区|说明和标注结构|输出流|单页解析容量/.test(formatted.message)
                  ? '解析服务请求失败，请检查模型设置或稍后重试。'
                  : formatted.message;
        progress.fail(safe);
      } else res.status(formatted.status).json({ error: formatted.message });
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

  // Both routes work without an LLM, credentials or an external CAD service.
  app.get('/api/convert/health', async (_req, res) => {
    const info = {
      endpoint: '/api/convert/dwg-to-pdf',
      parseEndpoint: '/api/convert/dwg-to-json',
      externalConverterConfigured: Boolean(process.env.DWG_CONVERTER_API_URL?.trim()),
      localEngines: ['LibreDWG', 'ezdxf', 'ReportLab'],
    };
    try {
      await checkCad();
      res.json({ ...info, ok: true });
    } catch (err) {
      const { status, message } = formatApiError(err);
      res.status(status).json({ ...info, ok: false, error: message });
    }
  });

  app.post('/api/convert/dwg-to-json', receiveDwg, async (req, res) => {
    try {
      res.json(await parseDwg(req.file!.buffer));
    } catch (err) {
      const { status, message } = formatApiError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/convert/dwg-to-pdf', receiveDwg, async (req: Request, res: Response) => {
    const progress = new Progress(req, res);
    try {
      const file = req.file!;
      const targetUrl = process.env.DWG_CONVERTER_API_URL?.trim();
      if (!targetUrl) {
        const pdf = await convertDwg(file.buffer, progress);
        if (progress.streaming) progress.finish({ type: 'pdf', base64: pdf.toString('base64') });
        else
          res
            .type('application/pdf')
            .set('Content-Disposition', 'inline; filename="converted.pdf"')
            .send(pdf);
        return;
      }

      const validatedUrl = await progress.run(
        'decode',
        '检查 DWG 与外部转换地址',
        () => validateExternalApiUrl(targetUrl),
        () => '文件头有效 · 使用外部转换服务'
      );
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(file.buffer)], { type: file.mimetype || 'application/acad' });
      formData.append('file', blob, file.originalname || 'drawing.dwg');

      const upstream = await progress.run(
        'pdf',
        '外部服务正在转换 DWG',
        async () => {
          const response = await fetch(validatedUrl.toString(), {
            method: 'POST',
            body: formData,
            redirect: 'error',
            signal: progress.signal,
          });
          if (progress.streaming && !response.ok)
            throw new CadError(502, '外部转换失败 (HTTP ' + response.status + ')');
          const buffer = Buffer.from(await response.arrayBuffer());
          return { response, buffer };
        },
        (p) => '外部转换 · ' + formatBytes(p.buffer.length)
      );

      if (!upstream.response.ok) {
        res.status(upstream.response.status).json({
          error: `外部 DWG 转换服务返回错误 (${upstream.response.status}): ${upstream.buffer.toString() || upstream.response.statusText}`,
        });
        return;
      }
      if (progress.streaming) {
        progress.finish({ type: 'pdf', base64: upstream.buffer.toString('base64') });
        return;
      }
      const contentType = upstream.response.headers.get('content-type') || 'application/pdf';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', 'inline; filename="converted.pdf"');
      res.send(upstream.buffer);
    } catch (err) {
      if (progress.streaming) {
        progress.fail(err instanceof CadError ? err.message : 'DWG 转换失败，请检查转换服务。');
        return;
      }
      if (err instanceof CadError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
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
