# DrawingAI 的 DWG 评测集

[开发验证](../docs/testing.md) · [本次实验报告](REPORT.md) · [样本清单](dwg30/manifest.json)

离线逐图复核页面由本地评测生成，示例路径为 `runs/final/review.html`。

每个样本有一张原始 DWG 和一张同页 PNG，长边 2400 像素。默认的 `dwg30` 使用原数据集提供的页图。新版链路在本机读取 DWG 实体，同时让模型看 PNG。使用配对 PNG 的常规评测覆盖提取和结构化。下面的渲染对照单独评估从 DWG 生成页图对解析的影响。

## DWG 渲染对照

[实验报告](RENDER_REPORT.md)比较后台 PDF 与原始 DWG 的简化二维视图。使用 Node.js 24、项目的 CAD 环境和本地 Chromium。以下示例将浏览器依赖装到临时目录。compare-render 和 render-layout 会把页图或裁图发送给已配置的模型，联合解析还会发送 CAD 文字。使用有权限的模型和样本，按顺序执行。换代码或配置时使用新的实验名。

先在新终端设置依赖目录。

- Linux Bash：`tools=$(mktemp -d) && export NODE_PATH="$tools/node_modules"`
- PowerShell：`$tools = Join-Path $env:TEMP 'drawingai-render-tools'; $env:NODE_PATH = "$tools/node_modules"`

在同一终端运行。

```sh
npm install --prefix "$tools" playwright-core@1.65.2
node "$tools/node_modules/playwright-core/cli.js" install chromium
node eval/compare-render.mjs render-new all 5
node eval/render-layout.mjs render-new all 3
node eval/report-render.mjs render-new all
```

[联合解析脚本](compare-render.mjs)从原件生成两种同尺寸 PNG 并分别调用 `analyzeDwg`。[视觉定位脚本](render-layout.mjs)校验彩色图可逐字节复现，再额外生成同源白底黑线图，三组独立调用 `locate`。[评分脚本](report-render.mjs)仅读取本地结果，在实验目录生成 `scores-all.json` 与 `scores-all.csv`，也可用 `dev` 或 `test` 替换最后的 `all`。原图、标签和逐图输出不提交。

## 切换到新样本

本机的 `eval/dwg30-next/` 从默认项目另选 30 份 DWG，用本地 CAD 引擎重新生成页图。两套数据的编号均为 P01–P30，分组均为 20 张 dev、10 张 test。按原件哈希和图纸内容排除了重复样本，同系列图纸仍有相似模板。新集不随仓库发布。

在该目录打开 `review.html` 对照原图、标注与核对记录。`review.csv` 提供逐页索引，`sources.json` 记录来源。标签沿用原集的 JSON 结构和待人工复核状态。原图中的重复行号和缺项照录，不补猜。不要用首次测试结果反向改写参考值。

以下命令只做本地校验。指定新集后，评测输出隔离到 `eval/runs/dwg30-next/<实验名>/`。原集的导入器会拒绝写入新集。需要联网实测时另行确认新图纸的外发授权。

Linux Bash

```bash
DRAWINGAI_EVAL_DATASET=dwg30-next node --import tsx --test eval/regression.test.ts
```

PowerShell

```powershell
$env:DRAWINGAI_EVAL_DATASET = 'dwg30-next'
node --import tsx --test eval/regression.test.ts
Remove-Item Env:DRAWINGAI_EVAL_DATASET
```

## 复现前提

仓库仅提供清单和工具。阅读[历史结果](REPORT.md)无需数据。重新评分需要本地预测与标注，重新推理还需要获准外发的样本和模型服务。

## 目录与复现

| 本地路径 | 用途 |
|---|---|
| `dwg30/manifest.json` | 30 个编号及分组，DWG、PNG 和转换后标签的 SHA-256 |
| `dwg30/inputs/P01.dwg`、`P01.png` 等 | 原始输入 |
| `dwg30/labels/P01.json` 等 | `expected` 对齐 `DrawingExtractionResult`，另有原标注状态和未映射字段 |
| `runs/<实验名>/P01.json` 等 | 预测结果、模型名、耗时、用量和失败重试记录 |
| `runs/<实验名>/score-*.json` | 汇总和逐图分数，包含分子、预测数和参考数 |

原图、标注和模型输出含业务内容，保存在本机且已加入 Git 忽略规则。项目清单和脚本可用于重建。使用 Node.js 24 与 Bun，在 DrawingAI 根目录执行。将 `/path/to/dataset` 换成数据集根目录。已导入的工作区可直接评分。

```sh
bun install --frozen-lockfile
bun run eval:import "/path/to/dataset"
bun run test
```

导入器只读取 `inputs.jsonl`、`answers.jsonl`、`SHA256SUMS` 和各编号下的 `original.dwg`、`page.png`、`regions.json`。导入时校验哈希、页码、标注版本与坐标系。源数据保留原样。重复导入会重建本地标签，如需人工修订请另外保存修订版。

### 离线评分

以下命令只读已保存的预测，离线计算分数和生成可双击打开的单文件 HTML。复核页包含页图和预测，请按图纸的保密要求保管。

```sh
bun run eval:score baseline all
bun run eval:score final test
bun run eval:score final all
bun run eval:review baseline final
```

### 联网推理

以下命令会向模型服务发送页图和提取的文字，可能产生费用。请先确认数据可外发。

以下命令会调用 `.env` 指定的模型。依次传模式、样本范围、实验名、图纸并发数。模式为 `baseline` 或 `agent`，样本范围为 `dev`、`test`、`all` 或 `P01,P03` 等编号。调优版每张图并行发起内容和定位两个请求。

```sh
bun run eval:run baseline all baseline-new 3
bun run eval:run agent dev agent-new 2
bun run eval:score agent-new dev
bun run eval:run agent test agent-new 2
bun run eval:score agent-new test
bun run eval:score agent-new all
bun run eval:review baseline-new agent-new
```

同名实验会跳过已成功的样本，仅补跑失败或缺失的样本。更新提示词、代码或供应商后使用新实验名，避免复用旧预测。缺失或失败会导致评分进程返回非零退出码，同时按空预测计入。原始响应中的思考内容及密钥不会写入评测结果。

## 解析纠错循环的配对实验

[17 张待复核图纸的原因与优化结果](AUDIT_COVERAGE.md) · [首轮优化](LOOP_OPTIMIZATION.md) · [首次引入纠错循环的对比](LOOP_REPORT.md)

上面的 `eval:run agent` 只做初次联合解析。若要测量自动审核与纠错的额外成本，请先确认原图、局部裁图、候选字段和提取文字可发送给配置的模型。第一条命令会产生模型费用，第二条只读取本地文件。请使用新的实验名，避免混入不同代码版本的结果。

```sh
node eval/run-loop.ts loop-new all 4
node eval/report-loop.ts loop-new final all
node eval/check-audit.ts loop-new all
```

脚本按同一张图记录初次提取、首次整页审核及纠错结束三个时点。前后共享同一次初审，便于隔离局部纠错带来的变化。`final` 是此前同模型、同输入的历史实验目录，可替换为其他满足这些条件的本地实验。打分时才读取标签。输出位于 `eval/runs/loop-new/`，包括逐图预测、`paired-all.json` 和 `paired-all.csv`。

第三条命令离线模拟模型将错误结果判为通过，逐次修改一个字段或删除一项，检查本地规则是否在对应组拦截。已被本地规则拦下的原样本单列，不计入删改实验。结果保存在 `local-audit-all.json`。这只能检验所列错误类型，不能估算实际漏审率。

只修改 DWG 清单审核的提示词或内容、且分流条件和其他路径保持不变时，可用 `node eval/recheck-audit.ts loop-new loop-recheck all 4` 复用初次提取，重新联网审核清单分支。此命令会产生费用。其余图纸沿用原审核结果。用 `node eval/report-loop.ts loop-recheck loop-new all` 复算后，`summary.replay` 单列复用来源范围与新增用量。若改动提取、分流或完整候选路径，请重新运行全流程。

逐图完全匹配要求已标图签、完整 BOM 行、工程附表行、技术条款全文和独立说明全文均匹配。未标字段、视图尺寸和定位框不计入这一指标。自动通过率按全部样本计算。误修正的代理指标为实际写回修改的图纸中，至少一个评测组错误数增加或命中减少的比例。无实际修改时该比例未定义。候选修正可能被撤销，不作为已写回的修改。

## 在项目里使用

1. 按[项目说明](../README.md)运行 `bun run cad:setup` 和 `bun run dev`。在“系统设置 → 视觉模型”填写评测所用的 API 地址、API Key 和模型 ID，测试后保存。
2. 直接上传 `eval/dwg30/inputs/P01.dwg` 默认走本地 LibreDWG、ezdxf 和 ReportLab 转换。单页且原文件不超过 15 MB 时可带入 DWG 实体，多页或更大文件保持图像解析。
3. 要复用原评测的页图，同时选择 `P01.dwg` 与 `P01.png`。文件名主干须相同，合计不超过 24 MB。配对上传跳过转换。原有模型分数基于样本提供的 PNG，未计入新渲染器的影响。

接口 `POST /api/ai/analyze-drawing` 接受原有 `imageBase64` 和可选的 `dwgBase64`（无前缀 Base64）。使用 OpenAI 兼容模型且提供 DWG 时调用 [联合解析](../server/agent.ts)。图像和精简后的 CAD 文本发送给所配模型，DWG 二进制由本地服务读取。评分标签和参考框不发送给模型。纯图片、PDF、DXF 保持原模式。

## 字段与评分约定

- **标题**只检查 `knownTitle` 中的已标字段。图名、图号、比例、材料和设计者等按项目字段映射，客户、项目、日期等保留在 `extraTitle`。未标字段不计分，因此这个指标无法衡量额外编造的字段。
- **BOM** 按表头找列。核心行检查序号、名称、材料、数量。完整行还检查代号、单重和备注。项目没有独立规格栏，规格与原备注依次写入 `notes`。原规格、备注、总重、定额保存在 `bomExtra`。
- **附表** 将设计属性写为项目、数值、单位三列，管口表和管口明细栏分别保留。匹配表类和整行非尾空单元格，保留中间空列，忽略行顺序。表头名称与跨行结构不单独打分。
- **文本** 将制造说明和编号条款映射到技术要求，订单、用途等映射为独立说明。技术条款报告逐条全文匹配及相邻字符对 F1。独立说明按相邻字符对 F1 评分，允许分行差异。5 个已标的视图标题只统计召回。P20 有两条文本没有原始位置，使用零框并保留文本。
- **版面** 将源数据的归一化 XYXY 转为项目 0–1000 的 YXYX。原始区域只有视图、表格、说明三类，标题和明细有时共框。按大类在 IoU ≥ 0.5 下做最大一对一匹配。细分类为映射推断，不作为真值。
- **统计** 字符串做 NFKC 归一化、转大写、去空白，统一直径、乘号和横线。小数点、单位和公差符号保留。每张图分别匹配，重复项按出现次数消耗，跨图汇总计数。F1 为 2 × 命中数 ÷（预测数 + 参考数），零分母记为缺项。详见 [评分实现](metrics.ts)。

数据未完整标注视图尺寸、语义名、尺寸框、置信度或标签摘要。这些输出可逐图查看，不能用当前参考计算完整图纸准确率。
