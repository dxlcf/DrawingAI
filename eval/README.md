# DrawingAI 的 30 张 DWG 评测集

[本次实验报告](REPORT.md) · [离线逐图复核](runs/final/review.html) · [样本清单](dwg30/manifest.json)

每个样本有一张原始 DWG 和一张同页 PNG。图像是样本自带的渲染页，长边 2400 像素。新版链路在本机读取 DWG 实体，同时让模型看 PNG。评测覆盖提取和结构化，不检验 DWG 转图片的质量。

## 目录与复现

| 本地路径 | 用途 |
|---|---|
| `dwg30/manifest.json` | 30 个编号及分组，DWG、PNG 和转换后标签的 SHA-256 |
| `dwg30/inputs/P01.dwg`、`P01.png` 等 | 原始输入 |
| `dwg30/labels/P01.json` 等 | `expected` 对齐 `DrawingExtractionResult`，另有原标注状态和未映射字段 |
| `runs/<实验名>/P01.json` 等 | 预测结果、模型名、耗时、用量和失败重试记录 |
| `runs/<实验名>/score-*.json` | 汇总和逐图分数，包含分子、预测数和参考数 |

原图、标注和模型输出含业务内容，保存在本机且已加入 Git 忽略规则。项目清单和脚本可用于重建。使用 Node.js 24 与 Bun，在 DrawingAI 根目录执行。已导入的本机工作区可直接运行评分。

```powershell
bun install --frozen-lockfile
bun run eval:import 'E:\project\iim\agentic-engineering-drawing\storage\evaluations\parse-30-v1'
bun run test
```

导入器只读取 `inputs.jsonl`、`answers.jsonl`、`SHA256SUMS` 和各编号下的 `original.dwg`、`page.png`、`regions.json`。导入时校验哈希、页码、标注版本与坐标系。源数据保留原样。重复导入会重建本地标签，如需人工修订请另外保存修订版。

以下命令只读已保存的预测，离线计算分数和生成可双击打开的单文件 HTML。复核页包含页图和预测，请按图纸的保密要求保管。

```powershell
bun run eval:score baseline all
bun run eval:score final test
bun run eval:score final all
bun run eval:review baseline final
```

以下命令会调用 `.env` 指定的模型。依次传模式、样本范围、实验名、图纸并发数。模式为 `baseline` 或 `agent`，样本范围为 `dev`、`test`、`all` 或 `P01,P03` 等编号。调优版每张图并行发起内容和定位两个请求。

```powershell
bun run eval:run baseline all baseline-new 3
bun run eval:run agent dev agent-new 2
bun run eval:score agent-new dev
bun run eval:run agent test agent-new 2
bun run eval:score agent-new test
bun run eval:score agent-new all
bun run eval:review baseline-new agent-new
```

同名实验会跳过已成功的样本，仅补跑失败或缺失的样本。更新提示词、代码或供应商后使用新实验名，避免复用旧预测。缺失或失败会导致评分进程返回非零退出码，同时按空预测计入。原始响应中的思考内容及密钥不会写入评测结果。

## 在项目里使用

服务端取 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 和 `OPENAI_MODEL_NAME`，最后一项为空时读取 `OPENAI_MODEL`。本次实验没有修改 `.env`。

1. 按[项目说明](../README.md)运行 `bun run cad:setup` 和 `bun run dev`。首次使用自动读取服务端已配置的 OpenAI 兼容模型。若已保存其他设置，可选择“使用服务端 .env”并保存。
2. 直接上传 `eval/dwg30/inputs/P01.dwg` 默认走本地 LibreDWG、ezdxf 和 ReportLab 转换。单页且原文件不超过 15 MB 时可带入 DWG 实体，多页或更大文件保持图像解析。
3. 要复用原评测的页图，同时选择 `P01.dwg` 与 `P01.png`。文件名主干须相同，合计不超过 24 MB。配对上传跳过转换。原有模型分数基于样本提供的 PNG，未计入新渲染器的影响。

接口 `POST /api/ai/analyze-drawing` 接受原有 `imageBase64` 和可选的 `dwgBase64`（无前缀 Base64）。使用 OpenAI 兼容模型且提供 DWG 时调用 [联合解析](../server/agent.ts)。图像和精简后的 CAD 文本发送给所配模型，DWG 二进制由本地服务读取。评分标签和参考框不发送给模型。纯图片、PDF、DXF 与显式 Gemini 保持原模式。

## 字段与评分约定

- **标题**只检查 `knownTitle` 中的已标字段。图名、图号、比例、材料和设计者等按项目字段映射，客户、项目、日期等保留在 `extraTitle`。未标字段不计分，因此这个指标无法衡量额外编造的字段。
- **BOM** 按表头找列。核心行检查序号、名称、材料、数量。完整行还检查代号、单重和备注。项目没有独立规格栏，规格与原备注依次写入 `notes`。原规格、备注、总重、定额保存在 `bomExtra`。
- **附表** 将设计属性写为项目、数值、单位三列，管口表和管口明细栏分别保留。匹配表类和整行非尾空单元格，保留中间空列，忽略行顺序。表头名称与跨行结构不单独打分。
- **文本** 将制造说明和编号条款映射到技术要求，订单、用途等映射为独立说明。技术条款报告逐条全文匹配及相邻字符对 F1。独立说明按相邻字符对 F1 评分，允许分行差异。5 个已标的视图标题只统计召回。P20 有两条文本没有原始位置，使用零框并保留文本。
- **版面** 将源数据的归一化 XYXY 转为项目 0–1000 的 YXYX。原始区域只有视图、表格、说明三类，标题和明细有时共框。按大类在 IoU ≥ 0.5 下做最大一对一匹配。细分类为映射推断，不作为真值。
- **统计** 字符串做 NFKC 归一化、转大写、去空白，统一直径、乘号和横线。小数点、单位和公差符号保留。每张图分别匹配，重复项按出现次数消耗，跨图汇总计数。F1 为 2 × 命中数 ÷（预测数 + 参考数），零分母记为缺项。详见 [评分实现](metrics.ts)。

数据未完整标注视图尺寸、语义名、尺寸框、置信度或标签摘要。这些输出可逐图查看，不能用当前参考计算完整图纸准确率。
