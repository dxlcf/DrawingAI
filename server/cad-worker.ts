import { dwgView, loadLibreDwg, plotData, readDwg } from './dwg.ts';

// One untrusted drawing per process. The child exits with its WASM heap.
process.once('message', async (data: Uint8Array) => {
  const mode = process.argv[2];
  try {
    const actions = { check: async () => { await loadLibreDwg(); return true; }, view: dwgView, plot: plotData, parse: readDwg };
    const result = await actions[mode as keyof typeof actions](data);
    process.send!(result, () => process.disconnect());
  } catch {
    process.exitCode = 1;
    process.disconnect();
  }
});
