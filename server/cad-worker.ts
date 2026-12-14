import { loadLibreDwg, plotData, readDwg } from './dwg.ts';

// One untrusted drawing per process. The child exits with its WASM heap.
process.once('message', async (data: Uint8Array) => {
  const mode = process.argv[2];
  try {
    if (mode === 'check') await loadLibreDwg();
    const result = mode === 'check' ? true : mode === 'plot' ? await plotData(data) : await readDwg(data);
    process.send!(result, () => process.disconnect());
  } catch {
    process.exitCode = 1;
    process.disconnect();
  }
});
