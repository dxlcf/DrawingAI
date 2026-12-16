export type Box2D = [number, number, number, number]; // [ymin, xmin, ymax, xmax] normalized 0-1000

export type DimensionCategory =
  | '尺寸'
  | '公差'
  | '粗糙度'
  | '形位公差'
  | '基准'
  | '视图标识'
  | '引线注释';

export interface TitleBlock {
  part_number: string;
  part_name: string;
  material: string;
  version: string;
  scale: string;
  designer: string;
  sheet_size: string;
  projection_method?: string;
  general_tolerance?: string;
  logo_text?: string;
  logo_symbol?: string;
  equipment_name?: string;
  weight?: string;
  release_date?: string;
  drawing_type?: string;
  design_stage?: string;
  number_cell_text?: string;
  unit?: string;
  sheet_number?: string;
}

export interface BomItem {
  id: string;
  seq: string;
  part_number: string;
  version?: string;
  name: string;
  material: string;
  quantity: number;
  unit_weight: string;
  notes: string;
}

export interface OtherTable {
  id: string;
  table_name: string; // e.g. 设计数据表、管口表、齿轮参数表、端子接线表
  table_type: string; // e.g. 技术特性表、管口表、参数表、修订记录表、其他表格
  headers: string[];
  rows: string[][];
  box_2d?: Box2D;
}

export interface StandaloneText {
  id: string;
  text: string;
  type: string; // 非视图区全局说明：图框标注、通用附注、标准声明、图签说明
  box_2d: Box2D;
}

export interface SemanticDimension {
  id: string;
  semantic_key: string;
  value: string;
  numeric_value: number | null;
  unit: string;
  category: DimensionCategory;
  confidence: number; // 0-1
  box_2d: Box2D;
}

export interface DrawingFlags {
  drawing_category: string[]; // 图纸类型与专业分类：零件图、装配图、设备总图、电气原理图、工艺流程图等
  material_tags: string[]; // 材料/介质/关键规格标签
  process_and_precision_flags: string[]; // 工艺、标准与精度标记
  summary: string;
}

export type LayoutRegionType =
  | '标题栏'
  | '企业徽标'
  | '明细栏'
  | '工程附表'
  | '技术要求区'
  | '视图区'
  | '独立说明区';

export interface LayoutRegion {
  id: string;
  label: string; // e.g. 主视图（筒体立面）、设计数据表、管口表、标题栏、技术要求区
  region_type: LayoutRegionType;
  box_2d: Box2D;
}

export type AuditSection = 'title' | 'bom' | 'tables' | 'tech' | 'standalone';
export interface DrawingAudit {
  status: 'passed' | 'needs_review';
  issues: { section: AuditSection | 'audit'; message: string }[];
  rounds?: {
    regions: { section: AuditSection; box: Box2D; anchors: number }[];
    edits: { path: string; before: string; after: string; quote: string }[];
    outcome: string;
  }[];
}

export interface DrawingExtractionResult {
  audit?: DrawingAudit;
  review_notes?: string[];
  positioningVersion?: number;
  layout_regions: LayoutRegion[]; // 版面解析：图面宏观功能分区
  title_block: TitleBlock;
  title_field_boxes?: Partial<Record<keyof TitleBlock, Box2D>>;
  bom_items: BomItem[];
  other_tables: OtherTable[];
  technical_requirements: string[];
  standalone_texts: StandaloneText[];
  semantic_dimensions: SemanticDimension[]; // 视图区语义标注（尺寸/公差/粗糙度/形位公差/基准/视图标识/引线注释）
  flags: DrawingFlags;
}

export type SourceFileFormat = 'pdf' | 'dxf' | 'dwg' | 'image';

export interface DrawingRecord {
  projectId?: string;
  version?: number;
  // Legacy records predate source-file storage and already contain an extraction.
  sourceFiles?: File[];
  syncedJobId?: string;
  relativePath?: string; // Folder imports only. Never used as the model or converter file name.
  resultStatus?: 'pending' | 'parsed' | 'reviewed';
  lastAttempt?: import('../lib/progress').ParseTrace;
  parseTrace?: import('../lib/progress').ParseTrace;
  id: string;
  fileName: string;
  sourceFormat: SourceFileFormat;
  dwgSheet?: { parentId: string; key: string; index: number };
  createdAt: string;
  updatedAt: string;
  thumbnailDataUrl: string;
  imageDataUrl: string; // High-res rendered current page image
  pdfBase64?: string; // Optional stored PDF bytes (base64) for multi-page re-open & download
  dwgBase64?: string; // Single-sheet source for local entity extraction alongside the page image
  pageCount: number;
  activePage?: number;
  dxfTextCount?: number;
  dxfTextContext?: string;
  extraction: DrawingExtractionResult;
  isDemo?: boolean;
}

export type LlmProviderMode = 'openai_compatible';

export interface LlmConfig {
  provider: LlmProviderMode;
  baseUrl: string;
  apiKey: string;
  modelName: string;
}

export interface AppSettings {
  llm: LlmConfig;
}

export interface HighlightTarget {
  kind:
    | 'dimension'
    | 'text'
    | 'table'
    | 'layout'
    | 'title_field'
    | 'bom_row'
    | 'tech_req';
  id: string;
  label: string;
  value: string;
  box_2d: Box2D;
  confidence?: number;
  category?: DimensionCategory;
  regionType?: LayoutRegionType;
  parentRegion?: LayoutRegion;
}

export interface RagMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  timestamp: string;
}

export type ActiveModule = 'management' | 'parsing' | 'search';

export function createEmptyExtraction(): DrawingExtractionResult {
  return {
    layout_regions: [],
    title_block: {
      part_number: '',
      part_name: '',
      material: '',
      version: '',
      scale: '',
      designer: '',
      sheet_size: '',
      projection_method: '',
      general_tolerance: '',
    },
    bom_items: [],
    other_tables: [],
    technical_requirements: [],
    standalone_texts: [],
    semantic_dimensions: [],
    flags: {
      drawing_category: [],
      material_tags: [],
      process_and_precision_flags: [],
      summary: '',
    },
  };
}
