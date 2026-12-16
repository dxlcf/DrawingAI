import { AcApDocManager, AcApI18n, AcApSettingManager, AcEdOpenMode } from '@mlightcad/cad-simple-viewer';
import { AcDbDatabaseConverterManager, AcDbFileType } from '@mlightcad/data-model';
import { AcDbLibreDwgConverter } from '@mlightcad/libredwg-converter';
import { AcTrMTextRenderer } from '@mlightcad/three-renderer';
import { FontManager } from '@mlightcad/mtext-renderer';
import { drawingSheet, sheetPdfOptions } from './lib/drawingSheet';
import { fitChineseLabel, fitMTextHeight } from './lib/cadTextFit';
import type { DwgAttribEntity, DwgMTextEntity, DwgTextEntity } from '@mlightcad/libredwg-web';

// The converter preserves MTEXT width but drops its measured height. With a
// substitute font, extra wrapped lines can run into the next table.
class PreviewConverter extends AcDbLibreDwgConverter {
  sheet?: ReturnType<typeof drawingSheet>;

  protected override async parse(data: ArrayBuffer, timeout?: number) {
    const result = await super.parse(data, timeout);
    const db = result.model;
    if (!db) return result;
    this.sheet = drawingSheet(db);
    const styles = new Map(db.tables.STYLE.entries.map(s => [s.name, s]));
    const font = FontManager.instance.getFontByName('simsun', false)!;
    const widths = new Map<string, number>();
    function advance(char: string) {
      if (!widths.has(char)) {
        const em = font.getScaleFactor();
        widths.set(char, font.getCharShape(char, em)?.width || em);
      }
      return widths.get(char)!;
    }
    for (const entity of db.entities) {
      if (entity.type === 'TEXT') fitChineseLabel(entity as DwgTextEntity, advance);
      if (entity.type === 'ATTRIB') fitChineseLabel((entity as DwgAttribEntity).text, advance);
      if (entity.type !== 'MTEXT') continue;
      const t = entity as DwgMTextEntity;
      if (!(t.extentsHeight > 0 && t.rectWidth > 0 && t.textHeight > 0 && t.text.includes('\\P'))) continue;
      const style = styles.get(t.styleName);
      if (!style) continue;
      t.textHeight = await fitMTextHeight(t.textHeight, t.extentsHeight, async height => {
        const { box } = await AcTrMTextRenderer.getInstance().asyncRenderMText({
          text: t.text, height, width: t.rectWidth, lineSpaceFactor: t.lineSpacing,
          position: { x: 0, y: 0, z: 0 },
        }, style);
        return box.max.y - box.min.y;
      });
    }
    return result;
  }
}

async function openDrawing(file: File) {
  const dwgParser = '/cad/libredwg-parser-worker.js';
  const converter = new PreviewConverter({
    convertByEntityType: false, useWorker: true, parserWorkerUrl: dwgParser,
  });
  AcDbDatabaseConverterManager.instance.register(AcDbFileType.DWG, converter);
  AcApI18n.setCurrentLocale('zh');
  const manager = AcApDocManager.createInstance({
    container: document.getElementById('cad')!,
    autoResize: true,
    baseUrl: location.origin + '/cad/',
    webworkerFileUrls: { dwgParser, mtextRender: '/cad/mtext-renderer-worker.js' },
    simpleUi: true,
    notificationCenter: false,
  });
  if (!manager) throw new Error('MLightCAD 初始化失败');
  AcApSettingManager.instance.apply({ isShowCommandLine: false, isShowViewCubeCompass: false }, { persist: false });
  await manager.loadDefaultFonts(['simsun']);
  if (!FontManager.instance.getFontByName('simsun', false)) throw new Error('缺少中文字体');
  const opened = await manager.openDocument(file.name, await file.arrayBuffer(), {
    mode: AcEdOpenMode.Read, textLoading: 'blocking',
  });
  if (!opened) throw new Error('无法打开 DWG');
  const db = manager.curDocument.database;
  window.addEventListener('message', async event => {
    if (event.source !== parent || event.origin !== location.origin || event.data !== 'export-pdf') return;
    const [port] = event.ports;
    if (!port) return;
    try {
      const { acexPdfBuildRendererOptions } = await import('@mlightcad/cad-pdf-core');
      const { exportDatabaseToPdf } = await import('@mlightcad/pdf-renderer');
      // Use the viewer's own positioned glyphs. Embedding a substitute font
      // as PDF text can produce missing glyphs and different line breaks.
      const options = acexPdfBuildRendererOptions(db, {
        title: file.name, exportLayouts: false, textMode: 'vector', colorMode: 'monochrome',
      });
      options.blockId = db.tables.blockTable.modelSpace.objectId;
      if (converter.sheet) Object.assign(options, sheetPdfOptions(converter.sheet));
      const pdf = await exportDatabaseToPdf(db, options);
      port.postMessage(pdf, [pdf.buffer]);
    } catch (err) {
      console.error('MLightCAD PDF', err);
      port.postMessage(null);
    } finally {
      port.close();
    }
  });
}

// Each frame owns one viewer singleton, its workers and keyboard shortcuts.
window.addEventListener('message', function receive(event) {
  if (event.source !== parent || event.origin !== location.origin || !(event.data instanceof File)) return;
  window.removeEventListener('message', receive);
  openDrawing(event.data).then(() => parent.postMessage('dwg-ready', location.origin)).catch(error => {
    console.error('MLightCAD', error);
    parent.postMessage('dwg-failed', location.origin);
  });
});
