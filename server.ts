import { normalizeEngineeringNumbers } from './src/lib/engineeringNumbers.ts';
import 'dotenv/config';
import { createServer } from 'node:http';
import { mountParseTasks } from './server/taskRoutes.ts';
import { mountSearch } from './server/search/routes.ts';
import { type AnalysisInput } from './server/prepare.ts';
import { analyzeBaseline } from './server/extraction.ts';
import { analyzeDwg } from './server/agent.ts';
import { auditDrawing } from './server/drawingAudit.ts';
import { CadError, checkCad, detectSheets, convertDwg, parseDwg, viewDwg } from './server/cad.ts';
import { Progress } from './server/progress.ts';
import { discoverModels, testVision } from './server/discovery.ts';
import { resolveOpenAiConfig, ModelError, type CustomLlmConfig } from './server/model.ts';
import { existsSync } from 'node:fs';
import express from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

function formatApiError(err: unknown): { status: number; message: string } {
  if (err instanceof CadError) return { status: err.status, message: err.message };
  const raw = err instanceof Error ? err.message : String(err);
  if (err instanceof ModelError) return {status: err.status, message: raw};
  if (raw.includes('出于网络安全限制') || raw.includes('API Base URL') || raw.includes('请先在系统设置中填写')) {
    return { status: 400, message: raw };
  }
  return {
    status: 500,
    message: raw.startsWith('自定义模型') || raw.startsWith('无法解析') ? raw : `AI 服务调用失败：${raw}`,
  };
}

async function analyzeDrawing(input: AnalysisInput, progress: Progress) {
  const { imageBase64, mimeType, dwgBase64, dxfTextContext, fileName, pageNumber, llmConfig } = input;
  const cleanedBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
  const safeMime = mimeType && mimeType.startsWith('image/') ? mimeType : 'image/png';

  const openAiCfg = resolveOpenAiConfig(llmConfig);
  const imageDataUrl = `data:${safeMime};base64,${cleanedBase64}`;
  if (
    dwgBase64 &&
    (typeof dwgBase64 !== 'string' ||
      !/^AC10\d{2}$/.test(Buffer.from(dwgBase64.slice(0, 8), 'base64').toString('ascii')))
  ) {
    throw new CadError(400, '无效的 DWG 文件头');
  }
  const cad = dwgBase64
    ? await progress.run(
        'entities',
        '提取原始文字、尺寸与明细栏',
        () => parseDwg(Buffer.from(dwgBase64, 'base64'), progress.signal, input.frameKey),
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
    ? await analyzeDwg(cad, imageDataUrl, openAiCfg, undefined, progress, input.geometry, input.renderCrops)
    : await analyzeBaseline(
        { imageDataUrl, fileName, pageNumber, dxfTextContext, geometry: input.geometry, renderCrops: input.renderCrops },
        openAiCfg,
        undefined,
        progress
      );
  extraction.audit = await auditDrawing(extraction, imageDataUrl, openAiCfg, progress, cad, input.geometry, dxfTextContext);
  normalizeEngineeringNumbers(extraction);
  return extraction;
}

function safeAnalysisError(err: unknown): string {
  const formatted = formatApiError(err);
  return (
    err instanceof SyntaxError
      ? '模型返回的数据格式异常，请重新解析。'
      : err instanceof Error && err.name === 'AbortError'
        ? '模型响应超时，请稍后重试。'
        : formatted.message.startsWith('自定义模型')
          ? formatted.message.split('：')[0]
          : formatted.message.startsWith('AI 服务调用失败') &&
              !/JSON 结构|图面分区|说明和标注结构|输出流|单页解析容量/.test(formatted.message)
            ? '解析服务请求失败，请检查模型设置或稍后重试。'
            : formatted.message);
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

  // The parser resolves its WASM next to the worker script. Expose only these assets.
  for (const [pkg, asset] of [
    ['libredwg-converter', 'libredwg-parser-worker.js'],
    ['libredwg-converter', 'libredwg-web.wasm'],
    ['cad-simple-viewer', 'mtext-renderer-worker.js'],
  ]) {
    const file = fileURLToPath(new URL('../dist/' + asset, import.meta.resolve('@mlightcad/' + pkg)));
    app.get('/cad/' + asset, (_req, res) => res.sendFile(file));
  }
  const font = [
    process.env.DWG_VIEWER_FONT_PATH,
    path.join(process.env.WINDIR || 'C:/Windows', 'Fonts/Noto Sans SC (TrueType).otf'),
    path.join(process.env.WINDIR || 'C:/Windows', 'Fonts/NotoSansSC-VF.ttf'),
    '/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf',
    '/usr/local/share/fonts/NotoSansSC-Regular.ttf',
  ].find(f => f && /\.(ttf|otf)$/i.test(f) && existsSync(f));
  const fontName = 'NotoSansSC' + (font ? path.extname(font).toLowerCase() : '.ttf');
  app.get('/cad/fonts/fonts.json', (_req, res) => {
    res.json(font ? [{
      name: ['simsun', 'hztxt', '宋体', 'Noto Sans SC'],
      file: fontName, type: 'mesh',
    }] : []);
  });
  app.get('/cad/fonts/' + fontName, (_req, res) => {
    if (font) res.sendFile(path.resolve(font));
    else res.sendStatus(404);
  });

  app.get('/api/ai/defaults', (_req, res) => {
    res.json({ provider: 'openai_compatible' });
  });

  app.post('/api/ai/models', async (req, res) => {
    try {
      res.json({ models: await discoverModels(resolveOpenAiConfig(req.body?.llmConfig)) });
    } catch (err) {
      if (err instanceof ModelError) res.status(err.status).json({error: err.message});
      else res.status(502).json({error: '无法获取模型列表，请检查接口地址或手动输入模型 ID。'});
    }
  });

  app.post('/api/ai/test-provider', async (req: Request, res: Response) => {
    try {
      const { llmConfig } = req.body as { llmConfig?: CustomLlmConfig };
      const resolved = resolveOpenAiConfig(llmConfig);
      const startMs = Date.now();
      await testVision(resolved);
      const latencyMs = Date.now() - startMs;

      res.json({
        ok: true,
        provider: 'openai_compatible',
        model: resolved.modelName,
        latencyMs,
        message: `连接成功（模型 ${resolved.modelName}，响应耗时 ${latencyMs}ms）`,
      });
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ ok: false, error: formatted.message });
    }
  });

  const queue = mountParseTasks(app, analyzeDrawing, safeAnalysisError);
  mountSearch(app, queue.library);

  // Existing API clients can still request a synchronous result or stream progress.
  app.post('/api/ai/analyze-drawing', async (req: Request, res: Response) => {
    const progress = new Progress(req, res);
    if (!req.body?.imageBase64 || typeof req.body.imageBase64 !== 'string') {
      res.status(400).json({ error: '缺少图纸图像数据 (imageBase64)。' });
      return;
    }
    try {
      const extraction = await analyzeDrawing({ ...req.body, geometry: undefined, renderCrops: undefined }, progress);
      if (progress.streaming) progress.finish({ type: 'result', extraction });
      else res.json({ extraction });
    } catch (err) {
      if (progress.signal.aborted) return;
      const formatted = formatApiError(err);
      if (progress.streaming) progress.fail(safeAnalysisError(err));
      else res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // These routes work without an LLM, credentials or an external CAD service.
  app.get('/api/convert/health', async (_req, res) => {
    const info = {
      endpoint: '/api/convert/dwg-to-pdf',
      parseEndpoint: '/api/convert/dwg-to-json',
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

  app.post('/api/convert/dwg-sheets', receiveDwg, async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      res.json({ sheets: await detectSheets(req.file!.buffer, controller.signal) });
    } catch (err) {
      const { status, message } = formatApiError(err);
      res.status(status).json({ error: message });
    }
  });

  // Never serve drawing-supplied markup as an active SVG document.
  app.post('/api/convert/dwg-view', receiveDwg, async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      res.json({ svg: await viewDwg(req.file!.buffer, controller.signal) });
    } catch (err) {
      const { status, message } = formatApiError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/convert/dwg-to-json', receiveDwg, async (req, res) => {
    try {
      res.json(await parseDwg(req.file!.buffer, undefined, req.query.frame === undefined ? undefined : String(req.query.frame)));
    } catch (err) {
      const { status, message } = formatApiError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/convert/dwg-to-pdf', receiveDwg, async (req: Request, res: Response) => {
    const progress = new Progress(req, res);
    try {
      const file = req.file!;
      const pdf = await convertDwg(file.buffer, progress, req.query.frame === undefined ? undefined : String(req.query.frame));
      if (progress.streaming) progress.finish({ type: 'pdf', base64: pdf.toString('base64') });
      else res.type('application/pdf').set('Content-Disposition', 'inline; filename="converted.pdf"').send(pdf);
    } catch (err) {
      if (progress.streaming) {
        progress.fail(err instanceof CadError ? err.message : '内置 DWG 转换失败。');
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
  const http = createServer(app);
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, ws: { server: http } },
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

  const host = process.env.DRAWINGAI_HOST || '127.0.0.1';
  http.listen(PORT, host, () => {
    console.log(`DrawingAI server running on http://${host}:${PORT}`);
    void queue.library.repairPreviews().catch(() => console.warn('[DWG] 存量预览检查未完成'));
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
