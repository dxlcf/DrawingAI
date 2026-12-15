# DrawingAI 仓库指南

用中文回答。界面文案与项目文档沿用简体中文。开始修改前查看 `git status --short` 和目标文件的差异，保留工作区已有改动。

## 从哪里开始

按任务查阅[文档首页](docs/README.md)。跨模块改动先看[系统架构](docs/architecture.md)，测试环境见[隔离试用环境](docs/testing.md#隔离试用环境)。

- 本地环境使用 Node.js 24、Bun 和 uv。在根目录执行 `bun install --frozen-lockfile`，CAD 环境执行 `bun run cad:setup`。用 `bun run dev` 同时启动 Express 和 Vite，默认端口 3000。字体、端口、Qdrant 和生产模式见[部署与配置](docs/deployment.md)。
- 界面在 `src/components/`，共享数据类型在 `src/types/`。后端也会直接导入 `src/lib/`，共享模块应避免在顶层访问浏览器 API。服务端直接运行 TypeScript，保留相对导入的文件扩展名。
- 从 `server.ts` 查找路由。图纸、项目与解析队列从 `server/taskRoutes.ts` 进入。DWG 转换沿 `server/cad.ts` → `cad-worker.ts` → `dwg.ts` 跟踪，PDF 绘制在 `server/cad_pdf.py`。检索先读[检索原理](docs/drawing-search.md)，再查 `server/search/`。

## 修改时要保持的行为

- 图纸写入检查记录 `version`，BOM 决策检查项目 `revision`。移动、删除或校对图纸时，同步检查项目归属、装配关系和索引失效。解析失败或停止应保留上次成功结果。
- 图面坐标以左上角为原点，横纵轴归一化到 0–1000。变更裁切、旋转或定位时，同时核对预览、校对框和检索引用。保留人工校对结果。
- 测试服务使用独立的临时 `DRAWINGAI_DATA_DIR`。勿提交密钥、原始图纸、标注、数据库或模型输出。涉及真实图纸的联网评测前先确认数据可外发，优先使用合成样例和模拟模型响应。

## 验证与文档

- 代码改动先跑相关测试，例如 `node --import tsx --test eval/positioning.test.ts`，再运行 `bun run test` 和 `bun run lint`。新增测试文件要登记到 `package.json` 的 `test` 脚本。前端或构建改动另跑 `bun run build`，界面改动检查桌面和窄屏下的相关操作。
- 本地 CAD 样本验收与付费模型评测分开进行，见[开发验证](docs/testing.md)。说明实际执行的检查、失败项及未验证部分。
- [README](README.md) 保留快速启动和导航。行为变更更新[使用指南](docs/usage.md)，配置变更更新[部署文档](docs/deployment.md)，接口变更更新[接口参考](docs/api.md)。新增专题文档时更新 [docs/README.md](docs/README.md)，避免重复维护相同的启动步骤。仅改文档时检查链接、命令与实现是否一致，无需重跑应用测试。
