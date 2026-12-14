# DrawingAI

工作台可直接上传 DWG、DXF、PDF 和图片。默认的 DWG 解析和 PDF 转换都在项目服务内完成，不需要安装商业 CAD 软件。浏览器里可以下载转换后的 PDF。

## 在本机启动

本项目使用 Node.js 24、Bun 和 uv。在根目录运行以下 PowerShell 命令，首次安装依赖需要联网。

```powershell
bun install --frozen-lockfile
bun run cad:setup
$env:PORT = '3001'
bun run dev
```

打开 [工作台](http://localhost:3001/) 或查看 [服务检测结果](http://localhost:3001/api/convert/health)。未指定 `PORT` 时默认使用 3000。生产模式先运行 `bun run build`，再运行 `bun run start`。服务运行时须保留 `server/`、`node_modules/` 和 `.venv/`。

- `cad:setup` 在项目的 `.venv` 中安装 Python 3.13 和锁定版本的绘图依赖，随后测试中文字体。Windows 默认查找系统字体目录的 `NotoSansSC-VF.ttf`。Linux 可在 `/usr/local/share/fonts/` 放置 `NotoSansSC-Regular.ttf`。也可在终端设置 `$env:DWG_FONT_PATH` 指向本机 Noto Sans SC 的 TTF 文件，执行安装并在同一环境启动。服务运行时也支持从 `.env` 读取该路径。
- 使用本地转换时，系统设置中的外部转换地址和服务端 `DWG_CONVERTER_API_URL` 都应留空。显式填写地址会将原始 DWG 发往该地址。只需离线解析或出图时请直接调用下方接口。
- 工作台生成预览后会自动调用模型。首次使用且服务端已设置 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 和 `OPENAI_MODEL_NAME` 或 `OPENAI_MODEL` 时，会自动使用服务端的 OpenAI 兼容模型。已有浏览器设置优先，可在系统设置选择“使用服务端 .env”并保存。模型接收图像和提取的文字，原始 DWG 由本地解析进程读取。

## 查看解析过程

上传图纸后，右侧的“解析过程”显示每一步的状态、耗时和输出。进度条按已完成的步骤计数。单页 DWG 会依次读取图元、出图、渲染预览、提取 CAD 数据，然后并行执行版面定位与工程语义解析，最后汇总校验。两项并行任务的耗时有重叠。版面定位先完成时，画布立即显示分区框，悬停可读名称。

- 点击带箭头的步骤，可查看原始尺寸、明细名称、区域清单、尺寸含义和汇总字段。模型支持流式响应时显示接收字符数，返回用量时显示输入与输出 token 数。面板只使用任务状态和公开输出。
- PDF、图片、DXF 以及无 CAD 数据的任务按实际链路展示。配对上传会跳过 PDF 转换。重新解析会复用当前页预览。
- 完成后，在属性栏上方点“查看过程”回看。保存图纸时，会将最后一次成功解析的步骤记录一起保存到本机知识库。解析中可停止，失败后可在面板重试。

## 本地接口

| 请求 | 返回 |
| --- | --- |
| `GET /api/convert/health` | 本地解析引擎、PDF 依赖与字体的就绪状态，以及是否配置了外部转换服务 |
| `POST /api/convert/dwg-to-json` | 图幅、图签、明细行、管口明细、文字、尺寸标注 |
| `POST /api/convert/dwg-to-pdf` | 单页矢量 PDF，嵌入可搜索的中文文字 |

两个 POST 接口均接收 `multipart/form-data` 的 `file` 字段，单个文件上限 50 MB，无需模型密钥。用 PowerShell 7 可以这样验证。

```powershell
$base = 'http://localhost:3001/api/convert'
$file = Get-Item -LiteralPath '.\eval\dwg30\inputs\P01.dwg'
Invoke-RestMethod "$base/health"
Invoke-RestMethod "$base/dwg-to-json" -Method Post -Form @{file=$file}
Invoke-WebRequest "$base/dwg-to-pdf" -Method Post -Form @{file=$file} -OutFile "$env:TEMP\drawingai-P01.pdf"
```

工作台对 `POST /api/convert/dwg-to-pdf` 和 `POST /api/ai/analyze-drawing` 使用 `Accept: application/x-ndjson`，按行接收 `step` 进度和可选的 `layout` 预览。最终事件为 `pdf`（Base64）、`result`（结构化结果）或 `error`（失败步骤和提示）。普通调用仍返回原有 PDF 或 JSON。若使用反向代理，请关闭这两个接口的响应缓冲。

`texts` 和 `dimensions` 的坐标以左上角为原点，横纵轴均归一化到 0–1000。`bom` 各列依次为序号、代号、名称、材料、数量、单重、规格、备注。`ports` 各列依次为管口符号、代号、名称、数量、材料、单重、总重、备注。未识别为结构化表格的文字可在 `texts` 中查看。

- 独立的 Node 进程通过 `@mlightcad/libredwg-web` 加载 LibreDWG WebAssembly，读取原始实体，生成 DXF 字节流。ezdxf 展开图块、标注和填充，ReportLab 输出矢量 PDF。转换使用进程间管道，不将上传文件保存为临时 DWG 或 DXF。
- 两个接口共用主图框。优先选择模型空间中最大的可见标准图框块，其次匹配拆开的内外边框，最后按图形范围出图。主要面向二维工程图。多图幅只取主图，暂不展开纸空间多布局、外部图片和自定义代理对象。中文字体替换、复杂多行排版及线宽可能与原始打印样式不同。
- 单次解码限时 30 秒，PDF 渲染限时 45 秒，允许同时处理三个本地任务。错误以 JSON 返回，缺文件或文件头无效为 400，文件过大为 413，无法读取或绘制为 422，繁忙为 429，依赖不可用为 503，超时为 504。

## 验收

保持服务运行，在第二个终端执行。批量检查使用本机已导入的 30 张原始 DWG，不读样本 PNG，也不调用模型。

```powershell
bun run test
bun run lint
bun run cad:check all 3001 --save
```

`cad:check` 检查无效输入、JSON 文字、PDF 可读性、图幅比例、矢量路径、中文和能从实体解析出的图名。可将 `all` 换成 `P01,P27`，省略 `--save` 则不保留 PDF。保留的文件位于 `eval/runs/cad-check/`。该检查不能代替逐图核对尺寸及其他工程内容。

[模型评测与数据说明](eval/README.md)记录了独立的模型实验及评分方式。
