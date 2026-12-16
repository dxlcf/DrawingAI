import { listDwgSheets, dwgView, loadLibreDwg, plotData, readDwg } from './dwg.ts';

// One untrusted drawing per process. The child exits with its WASM heap.
process.once('message', async ({data, key}: {data: Uint8Array; key?: string}) => {
  const mode = process.argv[2];
  try {
    const actions = { check: async () => { await loadLibreDwg(); return true; }, sheets: listDwgSheets, view: dwgView, plot: plotData, parse: readDwg };
    const result = await actions[mode as keyof typeof actions](data, key);
    process.send!(result, () => process.disconnect());
  } catch {
    process.exitCode = 1;
    process.disconnect();
  }
});
