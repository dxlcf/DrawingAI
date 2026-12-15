import { FileImage, LayoutGrid, List } from 'lucide-react';
import type { DrawingRecord } from '../types/drawing';

export function DrawingViewSwitch({ label, grid, setGrid }: {
  label: string;
  grid: boolean;
  setGrid: (grid: boolean) => void;
}) {
  return (
    <div
      aria-label={label}
      role="group"
      className="flex gap-0.5 rounded-lg border border-slate-200 bg-white p-0.5"
    >
      {(
        [
          ['网格视图', LayoutGrid, true],
          ['列表视图', List, false],
        ] as const
      ).map(([label, Icon, value]) => (
        <button
          key={label}
          title={label}
          aria-label={label}
          aria-pressed={grid === value}
          className="grid h-6 w-8 place-items-center rounded-md hover:text-blue-700 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
          onClick={() => setGrid(value)}
        >
          <Icon size={15} />
        </button>
      ))}
    </div>
  );
}

export function DrawingSheetImage({ record, title }: { record: DrawingRecord; title: string }) {
  const src = record.imageDataUrl || record.thumbnailDataUrl;
  if (!src) return <FileImage size={28} className="text-slate-400" />;

  // Darken fine lines after downscaling while keeping the paper white.
  return (
    <img
      loading="lazy"
      decoding="async"
      src={src}
      alt={title}
      className="max-h-48 max-w-full bg-white object-contain shadow-[0_1px_5px_#33415526] [filter:invert(1)_brightness(1.6)_invert(1)] transition-transform duration-300 group-hover:scale-105"
    />
  );
}
