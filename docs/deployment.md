# 部署与配置

[文档首页](README.md) · [使用指南](usage.md) · [接口参考](api.md)

## 访问控制

默认仅监听 `127.0.0.1`。共享图纸库没有内置账号权限隔离，能访问服务的用户均可读取、修改和删除图纸。网络部署请先配置访问控制，再按需设置 `DRAWINGAI_HOST` 和反向代理上传限制。

## 本地开发

`bun run dev` 默认监听代码修改。前端由 Vite 热更新，服务端入口、后端 TypeScript、CAD Python 脚本、服务端导入的共享模块或根目录 `.env` 变更时，开发服务会自动重启。重启会清空进程缓存，可能中断正在解析的任务。需要连续运行长任务时，可用 `bun run tsx server.ts` 暂时关闭后端监听。生产启动命令 `bun run start` 不监听文件变化。

先按[快速开始](../README.md#快速开始)安装依赖并启动应用。Docker Compose 仅用于启动本地 Qdrant。连接已有向量服务时，直接设置 `QDRANT_URL`。

| 配置项 | 默认行为 | 何时修改 |
| --- | --- | --- |
| `DRAWINGAI_HOST`、`PORT` | `127.0.0.1:3000` | 反向代理或端口冲突 |
| `DRAWINGAI_DATA_DIR` | 用户主目录下按安装路径区分 | 固定数据位置、迁移或隔离测试 |
| `DWG_VIEWER_FONT_PATH` | 查找系统 Noto Sans SC | 指定可分发的 DWG 浏览器预览字体（TTF 或 OTF） |
| `DWG_FONT_PATH` | 查找系统字体 | 中文缺字或 CAD 自检失败 |
| `NODE_ENV` | 使用 Vite 开发中间件 | 生产部署设为 `production` |

## 生产启动

安装依赖后在项目根目录运行以下命令。Express 在生产模式下提供 `dist/` 中的前端资源。后端直接运行 TypeScript 并引用 `src/lib/` 下的共享代码，部署时请保留项目源码、依赖、Python 环境和构建产物。

```sh
bun run build
```

按终端选择一条启动命令。

- Linux Bash：`NODE_ENV=production PORT=3001 bun run start`
- PowerShell：`$env:NODE_ENV='production'; $env:PORT='3001'; bun run start`

在同一 PowerShell 窗口切回开发模式时，先执行 `$env:NODE_ENV = "development"`。

### 发布修改版本

如果你修改了 DrawingAI 并通过网络提供交互服务，请按[AGPL 第 13 条](../LICENSE)，在显著位置向所有远程交互用户提供免费获取该运行版本对应源码的途径。例如，可在应用中放置「获取源码」链接，指向包含部署修改的源码包。

分发打包版本时请核对[第三方组件许可](../THIRD_PARTY_NOTICES.md)。

## CAD 环境与中文字体

`cad:setup` 在项目的 `.venv` 中安装 Python 3.13 和锁定版本的绘图依赖，随后测试中文字体。Windows 默认查找系统字体目录的 `NotoSansSC-VF.ttf`。Linux 可在 `/usr/local/share/fonts/` 放置 `NotoSansSC-Regular.ttf`。也可在终端设置 环境变量 `DWG_FONT_PATH` 指向本机 Noto Sans SC 的 TTF 文件，执行安装并在同一环境启动。服务运行时也支持从 `.env` 读取该路径。

## 模型配置

参照[环境变量示例](../.env.example) 创建或补充根目录的 `.env`，修改后重启服务。请勿提交密钥。

“原始 DWG”使用浏览器 WebGL 2 和 WebAssembly。首次打开时从同一服务加载 `/cad.html`、`/cad/` 下的 Worker、WASM 和中文字体。反向代理需转发这些路径，保留运行时的 MLightCAD 包。Windows 优先使用 Noto Sans SC 常规 OTF，再查找可变 TTF。Linux 使用上文的 Noto Sans SC 字体路径。没有合适的系统字体时，设置 `DWG_VIEWER_FONT_PATH` 后重启服务。该文件会完整提供给能访问服务的浏览器，请使用允许分发的字体。`DWG_FONT_PATH` 仅用于服务端 PDF 生成。

**上传前确认模型配置。** 预览本身不调用模型。单独上传 DWG 时，若识别到多个图框，系统会[自动拆图](usage.md#多图框拆图)并提交分图解析，即使“其他文件上传后自动解析”已关闭。任务执行时会向配置的模型服务发送分图图像和提取的文字，可能按多次请求计费。

在“系统设置 → 视觉模型”填写你所用服务的 API 地址、API Key 和模型 ID，测试后保存。配置保存在当前浏览器中。部署者也可通过环境变量 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 和 `OPENAI_MODEL_NAME`（或 `OPENAI_MODEL`）提供连接信息，浏览器填写的值优先。

解析时模型接收图像和提取的文字，原始 DWG 由本地解析进程读取。配对解析需要 OpenAI 兼容接口，两个文件合计不超过 24 MB。

### 发现视觉模型

在「系统设置 → 视觉模型」填写 OpenAI 兼容 API 地址和 API Key，点击「发现模型」。服务端通过 `GET /models` 读取列表，去重并排除嵌入、重排等非对话模型。浏览器随后逐个调用“测试连接”，最多同时测试 3 个。每次发现都会重新测试全部候选，可能产生多次费用。关闭设置会停止派发后续请求，已发出的调用仍可能计费。

每次测试通过 `POST /chat/completions` 发送文字和随机生成的三色条纹图，不发送用户图纸。只有按顺序识别颜色才标记为视觉模型。测试通过后点击「保存设置」。浏览器配置中的密钥保存在本地存储中，共用设备建议使用服务端环境变量。

## 检索服务

使用本地 Qdrant 时，在仓库根目录运行以下命令。随后按[检索接口示例](api.md#图纸检索)核对连接与项目索引状态。

```sh
docker compose up -d qdrant
docker compose ps qdrant
```

SQLite 保存图纸、证据、索引任务和 FTS5 全文索引。Qdrant 默认仅在 `127.0.0.1:6333` 提供服务，向量保存在 Compose 命名卷 `qdrant_data` 中。可通过 `QDRANT_URL` 和 `QDRANT_API_KEY` 连接远程服务。Qdrant 离线时仍可用工程条件和 BM25 查询。

默认项目自动索引已解析的图纸，其他项目在“图纸检索”右上角启用。在“系统设置 → 检索模型”填写共用 API 地址和密钥，按需单独配置各模型并测试。后台会向嵌入模型发送文本片段及高清整页图，可能产生模型费用。自定义检索密钥明文存入服务端 SQLite，请限制设置接口、数据库和备份的访问权限。更换嵌入模型会重建对应通道的向量。问答沿用配置的推理模型。

点击右上角的索引状态可查看覆盖率和失败记录、暂停、恢复、重试或重建。备份时保留 SQLite 数据目录及 Qdrant 卷，若仅恢复 SQLite，后端会重新构建缺失的向量。具体分块、查询和证据处理见[图纸检索方法](drawing-search.md)。

## 数据目录与备份

原件、预览、解析结果、校对和任务状态保存在 `~/.drawingai/<安装路径哈希>/tasks.sqlite`。模型密钥不写入图纸库。移动源码可能改变默认目录，建议用 `DRAWINGAI_DATA_DIR` 固定位置。

1. **停服。** 等待当前任务完成再停止服务。重启后未完成的解析任务会标为失败，需要手动重试。
2. **备份。** 复制整个数据目录，包括 SQLite 日志。启用向量检索时同时备份 Qdrant 卷。仅恢复 SQLite 可以重建缺失向量，可能产生模型费用。
3. **恢复。** 将 `DRAWINGAI_DATA_DIR` 指向恢复后的目录，确保可写，且同一时间仅有一个服务进程使用它。
4. **核对。** 对照项目和图纸数量，抽查原件预览、已保存的校对与索引覆盖率。

## 常见问题

| 现象 | 检查顺序 |
| --- | --- |
| 首页无法打开 | 查看终端输出的实际端口。生产模式还需确认已生成 `dist/index.html` |
| CAD 自检失败 | 查看 `/api/convert/health` 返回的 `error`，检查 Python 环境与字体路径，再运行 `bun run cad:setup` |
| 改了模型但解析仍请求旧地址 | 在“系统设置 → 视觉模型”核对 API 地址、密钥和模型 ID，保存后重新提交解析 |
| 能按图号搜索，找不到相似图 | 检查 Qdrant 连接、图像模型、当前项目是否启用索引以及失败记录 |
| 移动项目目录后图纸库为空 | 停止新服务，核对原始数据目录及 `DRAWINGAI_DATA_DIR`，确认同一目录仅由一个进程使用 |
