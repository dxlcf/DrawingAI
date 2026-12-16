# 开发验证与评测

[文档首页](README.md) · [环境配置](deployment.md)

## 常规检查

在根目录安装依赖后运行。测试使用 Node.js 测试运行器，`lint` 执行 TypeScript 类型检查。

```sh
bun run test
bun run lint
bun run build
```

单独验证检索可运行 `node --import tsx --test eval/search.test.ts`。新增测试文件时同步更新 [测试脚本](../package.json) 的文件列表。

## 按改动选择回归测试

| 修改范围 | 对应测试文件（位于 `eval/`） | 重点检查 |
| --- | --- | --- |
| 页面、尺寸与标注 | `positioning.test.ts`、`regression.test.ts` | 旋转、裁切、重复尺寸和公差 |
| 表格裁图 | `tableRecognition.test.ts` | PDF 局部渲染、徽标特写、表内外同文、CAD 原文优先和取消 |
| 自动审核 | `drawingAudit.test.ts` | 原图核验、疑点、异常响应和审核状态 |
| 图纸与后台任务 | `drawingLibrary.test.ts`、`taskQueue.test.ts`、`progress.test.ts` | 版本冲突、重试、取消和进度 |
| 物料清单 | `bom.test.ts` | 父子图匹配与用量 |
| 搜索与引用 | `search.test.ts` | 项目范围、筛选和证据 |

## 隔离试用环境

在新终端用临时数据目录和独立端口启动，避免改动已有图纸库。

Linux Bash

```bash
tmpdir=$(mktemp -d) && DRAWINGAI_DATA_DIR="$tmpdir" PORT=3101 bun run dev
```

PowerShell

```powershell
$env:DRAWINGAI_DATA_DIR = Join-Path $env:TEMP ("drawingai-" + [guid]::NewGuid())
$env:PORT = '3101'
bun run dev
```

使用合成样例检查桌面和窄屏布局。打开“原始 DWG”，确认 MLightCAD 的图层面板、缩放和 PDF 切换正常。检查技术要求末行与表格的间距及中文表头边界。下载默认 PDF，检查页数、图幅和换行与预览一致。切换“可搜索 PDF”后检查能提取中文。阻止加载解析 Worker 后确认能切换至简化视图。`cad:check` 的二维视图检查只覆盖简化视图。临时目录只隔离本地数据，服务仍会读取已有的模型配置。调用[接口示例](api.md)时将端口改为 `3101`。

## CAD 样本验收

原始图纸和标注不随仓库分发。准备好[本地评测集](../eval/README.md)并在 3001 端口启动服务后，在第二个终端运行以下命令。此检查读取原始 DWG，不读取样本 PNG，也不调用模型。

```sh
bun run cad:check all 3001 --save
```

`cad:check` 检查无效输入、JSON 文字、原始 DWG 视图的图元与文字、PDF 可读性、图幅比例、矢量路径、中文和能从实体解析出的图名。可将 `all` 换成 `P01,P27`，省略 `--save` 则不保留 PDF。保留的文件位于 `eval/runs/cad-check/`。该检查不能代替逐图核对尺寸及其他工程内容。

## 模型评测

[模型评测与数据说明](../eval/README.md)记录了独立的模型实验及评分方式。
