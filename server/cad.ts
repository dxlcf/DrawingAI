import { execFile, fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CadPage, plotData } from './dwg.ts';
import { Progress } from './progress.ts';
import { formatBytes } from '../src/lib/progress.ts';

type PlotData = Awaited<ReturnType<typeof plotData>>;
const worker = fileURLToPath(new URL('./cad-worker.ts', import.meta.url));
const renderer = fileURLToPath(new URL('./cad_pdf.py', import.meta.url));
const python = path.resolve(
  path.dirname(renderer),
  '../.venv',
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
);

export class CadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const env: NodeJS.ProcessEnv = { PYTHONUTF8: '1' };
for (const name of [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'LANG',
  'DWG_FONT_PATH',
]) {
  if (process.env[name]) env[name] = process.env[name];
}

let running = 0;
const waiting: Array<() => void> = [];
async function limited<T>(job: () => Promise<T>, waitSignal?: AbortSignal) {
  if (running < 3) running++;
  else {
    if (!waitSignal) throw new CadError(429, '本地 DWG 任务已满，请稍后重试。');
    waitSignal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const resume = () => {
        waitSignal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        waiting.splice(waiting.indexOf(resume), 1);
        reject(waitSignal.reason);
      };
      waiting.push(resume);
      waitSignal.addEventListener('abort', cancel, { once: true });
    });
  }
  try {
    waitSignal?.throwIfAborted();
    return await job();
  } finally {
    const resume = waiting.shift();
    if (resume) resume();
    else running--;
  }
}

type Replies = { sheets: import('../src/lib/drawingSheet.ts').SheetChoice[]; view: string; check: true; parse: CadPage; plot: PlotData };
function decode<K extends keyof Replies>(
  mode: K,
  input: Uint8Array,
  signal?: AbortSignal,
  key?: string
): Promise<Replies[K]> {
  return new Promise((resolve, reject) => {
    const child = fork(worker, [mode], {
      env,
      signal,
      serialization: 'advanced',
      timeout: 30_000,
      execArgv: ['--max-old-space-size=512'],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.once('message', (value: Replies[K]) => resolve(value));
    child.once('error', () => reject(new CadError(503, '本地 DWG 解析进程启动失败。')));
    child.once('close', (_, signal) =>
      reject(
        signal === 'SIGTERM'
          ? new CadError(504, 'DWG 解码超时。')
          : new CadError(422, 'LibreDWG 无法读取图纸或确定图幅，请检查文件版本及完整性。')
      )
    );
    child.send({data: input, key});
  });
}

function render(plot?: PlotData, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const args = [renderer, plot ? JSON.stringify(plot.bounds) : '--check'];
    const child = execFile(
      python,
      args,
      {
        env,
        signal,
        windowsHide: true,
        encoding: 'buffer',
        timeout: 45_000,
        maxBuffer: 64 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err?.killed) return reject(new CadError(504, '本地 PDF 渲染超时或结果过大。'));
        if (
          err &&
          (!plot || err.code === 'ENOENT' || /ModuleNotFoundError|DWG_FONT_PATH/.test(stderr.toString()))
        ) {
          return reject(
            new CadError(503, '本地 PDF 渲染环境未就绪。请运行 bun run cad:setup 并检查 DWG_FONT_PATH。')
          );
        }
        if (err || (plot && !stdout.subarray(0, 5).equals(Buffer.from('%PDF-')))) {
          return reject(new CadError(422, '该图纸无法生成 PDF，请检查模型空间中是否有可绘制的二维图元。'));
        }
        resolve(stdout);
      }
    );
    child.stdin?.on('error', () => {
      /* execFile reports renderer failures above. */
    });
    if (plot) child.stdin?.write(JSON.stringify(plot.extents) + '\n');
    child.stdin?.end(plot?.dxf);
  });
}

export const detectSheets = (data: Uint8Array, signal: AbortSignal) =>
  limited(() => decode('sheets', data, signal), signal);
export const viewDwg = (data: Uint8Array, signal?: AbortSignal) =>
  limited(() => decode('view', data, signal), signal);
export const parseDwg = (data: Uint8Array, signal?: AbortSignal, key?: string) =>
  limited(() => decode('parse', data, signal, key), signal);
export const convertDwg = (data: Uint8Array, progress = new Progress(), key?: string) =>
  limited(async () => {
    const plot = await progress.run(
      'decode',
      'LibreDWG 读取图元和图框',
      () => decode('plot', data, progress.signal, key),
      (p) => 'LibreDWG · ' + (p.bounds.sheet || '模型空间') + ' · DXF ' + formatBytes(p.dxf.length)
    );
    return progress.run(
      'pdf',
      'ezdxf 展开图块，ReportLab 绘制矢量图',
      () => render(plot, progress.signal),
      (pdf) => '矢量 PDF · ' + formatBytes(pdf.length)
    );
  }, progress.signal);

export async function checkCad() {
  await limited(async () => {
    await decode('check', Buffer.alloc(0));
    await render();
  });
}
