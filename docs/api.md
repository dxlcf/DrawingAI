# 本地接口参考

[文档首页](README.md) · [访问控制与部署](deployment.md)

示例使用 `curl`（Linux Bash 或 PowerShell 7.3+）和快速启动端口 `3001`。未设置 `PORT` 时请改用 `3000`。以下命令可在空库运行，无需私有样本或模型密钥。

```sh
curl "http://127.0.0.1:3001/api/convert/health"
curl -H 'X-Drawing-Library: shared' "http://127.0.0.1:3001/api/projects"
```

CAD 就绪时返回 `ok: true`。新库的项目列表含 `id` 为 `default` 的默认项目。图纸、项目、共享解析队列与检索接口均需上面的请求头。它用于标识共享库，不能代替身份验证。

## 模型发现与连接测试

两个接口都接收 `{ llmConfig: { baseUrl, apiKey, modelName } }`。调用 `POST /api/ai/models` 只获取候选列表，返回 `models` 数组，包含 `id` 和尚未实测的 `capability: "unknown"`。设置页对每个候选调用 `POST /api/ai/test-provider`，发送文字和合成图片，可能计费。测试通过返回 `ok: true`、`model` 和 `latencyMs`，色带顺序不匹配返回 HTTP 422。

## CAD 转换

| 请求 | 返回 |
| --- | --- |
| `GET /api/convert/health` | 本地解析引擎、PDF 依赖与字体的就绪状态 |
| `POST /api/convert/dwg-sheets` | 返回 `{ sheets: [...] }`，每项包含图框标识 `key`、图幅 `sheet`、模型空间左下角 `origin`、宽高 `w` 和 `h`、图号 `number` 和图名 `name`。未识别到图框时数组为空 |
| `POST /api/convert/dwg-to-json` | 图幅、图签、明细行、管口明细、文字、尺寸标注 |
| `POST /api/convert/dwg-view` | 返回 JSON 的 `svg` 字段，MLightCAD 无法加载时使用的简化二维视图，直接从原始 DWG 实体生成，不依赖 PDF。仅作为图片加载，不将图纸内容插入页面 DOM |
| `POST /api/convert/dwg-to-pdf` | 服务端单页矢量 PDF，嵌入可搜索的中文文字。浏览器默认的 MLightCAD 轮廓 PDF 在本地生成，不走此接口 |

将原 DWG 与选中项的 `key` 一起传给 `dwg-to-pdf` 或 `dwg-to-json`，使用查询参数 `?frame=<URL 编码的 key>`。省略时仍按主图处理，找不到指定图框时返回 422。分图记录通过 `dwgSheet` 保存原件 ID（`parentId`）、图框标识（`key`）和展示序号（`index`，从 1 开始）。共享库任务以已存记录中的图框标识为准。

四个 POST 接口均接收 `multipart/form-data` 的 `file` 字段，单个文件上限 50 MB，无需模型密钥。在项目根目录运行。请将样本路径换成本地 DWG，输出的同名 PDF 会被覆盖。仓库不含原图，请替换为自己的 DWG 路径。

```sh
curl -F 'file=@eval/dwg30/inputs/P01.dwg' "http://127.0.0.1:3001/api/convert/dwg-sheets"
curl -F 'file=@eval/dwg30/inputs/P01.dwg' "http://127.0.0.1:3001/api/convert/dwg-to-json"
curl -F 'file=@eval/dwg30/inputs/P01.dwg' "http://127.0.0.1:3001/api/convert/dwg-to-pdf" -o drawingai-P01.pdf
```

如有第二个图框，将 `KEY` 替换为 `sheets[1].key` 的 URL 编码值，单独导出该页。

```sh
curl -F 'file=@eval/dwg30/inputs/P01.dwg' "http://127.0.0.1:3001/api/convert/dwg-to-pdf?frame=KEY" -o drawingai-P01-sheet2.pdf
```

`texts` 和 `dimensions` 的坐标以左上角为原点，横纵轴均归一化到 0–1000。`bom` 各列依次为序号、代号、名称、材料、数量、单重、规格、备注。`ports` 各列依次为管口符号、代号、名称、数量、材料、单重、总重、备注。未识别为结构化表格的文字可在 `texts` 中查看。

能从 DWG 文字实体确定范围时，`texts` 和 `dimensions` 还会返回可选的 `box_2d`。它与解析结果的坐标顺序相同，均为 `[上, 左, 下, 右]`。原始点坐标 `x` 和 `y` 仍保留。解析结果中的 `positioningVersion` 记录已执行的定位校准版本，旧结果可能没有该字段。

- 独立的 Node 进程通过 `@mlightcad/libredwg-web` 加载 LibreDWG WebAssembly，读取原始实体，生成 DXF 字节流。ezdxf 展开图块、标注和填充，ReportLab 输出矢量 PDF。转换使用进程间管道，不将上传文件保存为临时 DWG 或 DXF。
- `dwg-to-json` 和 `dwg-to-pdf` 指定 `frame` 时仅处理所选图框。省略 `frame` 时，优先选择模型空间中最大的可见标准图框块，其次匹配拆开的内外边框，最后按图形范围出图。主要面向二维工程图。暂不展开纸空间多布局、外部图片和自定义代理对象。中文字体替换、复杂多行排版及线宽可能与原始打印样式不同。
- 单次解码限时 30 秒，PDF 渲染限时 45 秒，允许同时处理三个本地任务。错误以 JSON 返回，缺文件或文件头无效为 400，文件过大为 413，无法读取或绘制为 422，繁忙为 429，依赖不可用为 503，超时为 504。

## 图纸与项目

| 请求 | 用途 |
| --- | --- |
| `GET /api/drawings` | 读取图纸索引，空库返回 `[]` |
| `GET /api/drawings/:id` | 返回 `record` 和 `files`，其中 `data` 是 Base64 编码的原件 |
| `POST /api/drawings` | 用 `multipart/form-data` 提交 `record` 和最多两个 `files` |
| `PATCH /api/drawings/:id`、`DELETE /api/drawings/:id` | 更新或删除指定图纸 |

项目接口使用请求头 `X-Drawing-Library: shared`，写入时使用 JSON。上传图纸时在 `record` 中填写 `projectId`，省略则归入 `default`。项目关系版本 `revision` 和单张图纸记录版本 `version` 独立。

| 请求（相对于 `/api/projects`） | 用途 |
| --- | --- |
| `GET /` | 列出项目、图纸数、关系版本和最近一次 BOM 任务的状态及进度 |
| `POST /`、`PATCH /:id`、`DELETE /:id` | 传入 `name` 新建或改名，删除仅适用于非默认空项目 |
| `POST /:id/move` | 传入目标项目 `to` 及 `records` 数组，每项含图纸 `id` 和 `version`，整批成功或回滚 |
| `GET /:id/bom` | 获取 `revision`、图纸摘要 `sheets` 及按父图明细记录的 `links` |
| `POST /:id/bom/build` | 提交 `revision`、可选的父图 ID 列表 `parents` 和模型配置 `llm`，返回 202 |
| `POST /:id/bom/stop` | 传入任务 ID `job` 取消等待或停止执行 |
| `POST /:id/bom/decision` | 提交 `revision` 和 `choice`，后者包含明细 `key`、`mode`（`link`、`leaf`、`reset`），关联时另传子图 ID `child` |

创建分图时向 `POST /api/drawings` 提交带有 `dwgSheet` 的新记录，`info` 为 `[]`，省略 `files`。服务端检查原图与分图的项目归属，同一项目不重复拆出同一原图的同一图框。读取 `GET /api/drawings/:id?source=reference` 时，独立 DWG 的 `files[0].original` 为共享原件 ID，不返回 Base64。用当前有效记录的 `GET /api/drawings/:id/source` 获取原件二进制内容。不带查询参数时仍返回完整原件。

## 解析任务

共享库分图任务在对应的 `inputs` 项中设置 `storedSheet: true`，无需为此项上传文件，执行时读取库内原件及图框。

查看[解析流程与接口选择](drawing-parsing.md#接口选择)，区分本地转换、单次模型调用和共享库后台任务。

| 请求（相对于 `/api/parse-tasks`） | 用途 |
| --- | --- |
| `POST /` | 以 `multipart/form-data` 提交 `manifest` 和按顺序排列的 `files`，每个文件最大 50 MB，返回 202 和队列快照 |
| `GET /` | 查询当前图纸库的任务状态、实时步骤和后端并发上限。等待重试时状态为 `queued`，`retry` 提供下次重试序号和剩余秒数。可执行的排队任务提供 `queuePosition`，解析记录中的 `autoRetries` 为已开始的自动重试次数 |
| `PUT /concurrency` | 保存全局解析并发数，取值为 1–100 的整数，如 `{"concurrency":2}` |
| `GET /:id/preview`、`GET /:id/result` | 读取运行中任务的预览或已结束任务的待同步结果 |
| `POST /:id/ack`、`POST /:id/stop` | 确认结果已保存，或停止运行、移出排队中的任务 |
| `DELETE /drawing/:id` | 删除已结束的图纸任务记录 |

## 图纸检索

将 `default` 替换为项目列表中的 ID 即可切换范围。

```sh
curl -H 'X-Drawing-Library: shared' "http://127.0.0.1:3001/api/search/health"
curl -H 'X-Drawing-Library: shared' "http://127.0.0.1:3001/api/projects/default/search/index"
curl -H 'X-Drawing-Library: shared' -H 'Content-Type: application/json' -d '{"query":"304"}' "http://127.0.0.1:3001/api/projects/default/search"
```

空库返回 `{"hits":[],"total":0,"ranked":false,"warnings":[]}`。健康检查的 `online` 表示 Qdrant 连接状态，`configured` 表示服务端已设置模型地址和密钥。两者都不代表当前项目的图纸已全部索引。

| 请求 | 用途 |
| --- | --- |
| `POST /api/projects/:id/search/index` | JSON 字段 `action` 可取 `enable`、`pause`、`resume`、`retry`、`rebuild` |
| `POST /api/projects/:id/search/reference` | 提交 `image` 生成临时参考图 |
| `POST /api/search/models/test` | 检测检索模型配置，可能产生调用费用 |
| `PUT /api/search/models` | 更新全局检索模型和连接，更换嵌入模型会触发对应向量重建 |

检测和保存检索模型均接收 `text`、`image`、`rerank` 模型名及可选的 `connections`。其中 `shared` 为共用连接，`text`、`image`、`rerank` 可分别覆盖。每项传 `baseUrl`（空串继承上级地址）和可选的 `apiKey`。省略连接项会保留原配置，密钥留空保留已保存的值，传 `clearKey: true` 可清除。仅相同地址可继承密钥。健康检查和保存响应仅返回地址及 `hasKey` 标记，不返回密钥。

## 解析结果的审核字段

`extraction.title_block` 中的 `projection_method`（投影法）和 `general_tolerance`（一般公差）未识别时为空字符串。以下可选字段也使用字符串，旧记录可缺少这些字段。

| 字段 | 含义 |
| --- | --- |
| `logo_text`、`logo_symbol` | 徽标中的可读文字、可见符号或图案描述。单独定位的徽标使用 `layout_regions[].region_type = "企业徽标"` |
| `equipment_name`、`weight`、`release_date` | 设备名称、带原单位的重量、发布日期 |
| `drawing_type`、`unit`、`sheet_number` | 图纸类别、单位、页次 |
| `design_stage` | 设计阶段，如“施工图”，独立于图纸类别 |
| `number_cell_text` | 图号格中未能归入正式图号的文字，保留原文和位置，不参与图号匹配 |

可选的 `extraction.title_field_boxes` 以对应字段名保存取值位置，坐标始终相对整页左上角，按 `[上, 左, 下, 右]` 归一化到 0–1000。图签字段和徽标不计入 `standalone_texts`。明细仍写入 `bom_items`。进度事件新增 `tables` 步骤，位于 `vision` 或 `layout` 与 `semantic` 完成之后、`merge` 之前。没有可用区域时该步骤报告跳过。

`POST /api/ai/analyze-drawing` 和共享队列完成后保存的 `record.extraction` 均提供 `extraction.audit`。审核会额外调用视觉模型。队列状态 `done` 仅表示解析成功，`resultStatus` 仍为 `parsed`。

```json
{
  "status": "needs_review",
  "issues": [{ "section": "tech", "message": "技术要求第 2 条疑似遗漏。" }]
}
```

`passed` 表示五项均通过且 `issues` 为空。`needs_review` 表示存在差异或无法完成核验。`section` 可取 `title`、`bom`、`tables`、`tech`、`standalone` 或 `audit`。旧结果没有此字段时请勿推断通过。保存人工校对后移除自动审核字段，记录状态变为 `reviewed`。

发生补查时，`audit.rounds` 按顺序记录最多两轮。每轮包含 `regions`（组名、整页坐标框和框内文字锚点数）、`edits`（候选路径、原值、新值、原文摘录）和 `outcome`（执行说明）。裁图不存入审核记录。只有最终 `passed` 才会提交修正，请直接读取 `extraction` 中的最终字段，不要自行重放候选修改。

## 流式响应

`POST /api/ai/rag-chat` 的 `parsing`、`search`、`bom` 模式均支持 `Accept: application/x-ndjson`。每行是一个 JSON 事件，`status.message` 提示当前阶段，`delta.text` 追加暂存正文。以 `type: "result"` 事件的 `result` 字段为最终答案和引用依据。遇到 `type: "error"` 或连接提前中断，应丢弃未完成内容。未指定此请求头时仍返回普通 JSON。

独立调用 `POST /api/convert/dwg-to-pdf` 和 `POST /api/ai/analyze-drawing` 时，仍可使用 `Accept: application/x-ndjson` 接收流式进度。普通调用仍返回原有 PDF 或 JSON。
