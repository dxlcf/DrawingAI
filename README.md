# DrawingAI

[![License](https://img.shields.io/badge/license-AGPL--3.0--only-2563eb)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24-43853d)](docs/deployment.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178c6)](tsconfig.json)
[![Python](https://img.shields.io/badge/Python-3.13-3776ab)](server/requirements.lock)

**DrawingAI 是一个可自部署的工程图纸管理与智能检索平台。** 你可以按项目集中管理 CAD 图纸、PDF 和扫描件，用 AI 批量提取图号、材料、尺寸和物料明细，在浏览器里对照原图校对。整理好图纸库后，可以按参数查找零件、用参考图搜索相似设计，或从装配图生成多级物料清单（BOM）。

[快速开始](#快速开始) · [使用指南](docs/usage.md) · [部署与备份](docs/deployment.md) · [接口参考](docs/api.md) · [全部文档](docs/README.md)

## 功能演示

<video src="docs/assets/demo/drawingai-demo.mp4" poster="docs/assets/demo/drawingai-demo-poster.png" controls width="100%"></video>

> 如果当前阅读器未直接渲染视频播放器，可点击查看 [DrawingAI 功能介绍视频（MP4，2 分 46 秒）](docs/assets/demo/drawingai-demo.mp4)。

## 核心功能

| 功能 | 可以完成的操作 |
| --- | --- |
| [图纸管理与预览](docs/usage.md#文件与配对规则) | 按文件夹批量导入 DWG、DXF、PDF 和图片。无需安装商业 CAD 软件，即可在本地将二维 DWG 转成可搜索的矢量 PDF |
| [多图框拆图](docs/usage.md#多图框拆图) | 自动将一份 DWG 中的多个图框拆成独立图纸，保留原件。同图号、同图名时优先选最小图幅，各分图可单独解析、校对和检索 |
| [AI 批量解析](docs/usage.md#批量解析) | 识别标题栏、明细栏和尺寸标注，提取图号、材料、公差、技术要求和物料明细。可查看每张图的解析进度并重试失败任务 |
| [自动审核与人工校对](docs/usage.md#自动审核与人工复核) | 系统对照整页图纸复核标题栏和明细栏。你可以在原图上定位标注，核对并修正识别结果 |
| [图纸检索与以图搜图](docs/usage.md#检索与核对依据) | 按图号、材料、尺寸或关键词查找图纸。启用向量检索后，还可以上传参考图或描述外形，例如“带四个安装孔的圆形端盖”，查找相似零件 |
| [多级 BOM](docs/usage.md#构建与校对-bom) | 将装配图明细与项目中的子图自动关联，人工确认版本或尺寸冲突，逐级展开零件用量，导出 CSV 或 JSON |
| [AI 问答](docs/usage.md#右侧-ai-助手) | 追问单张图纸的技术要求，跨图比较材料和尺寸，或查询零件的装配关系。点击检索回答中的引用可回到原图核对依据 |

## 快速开始

准备 Git、Node.js 24、Bun 和 uv。首次安装需联网。已有仓库时，在项目根目录从 `bun install` 开始。

```sh
git clone https://github.com/dxlcf/DrawingAI.git
cd DrawingAI
bun install --frozen-lockfile
bun run cad:setup
```

按终端选择一条启动命令。

- Linux Bash：`PORT=3001 bun run dev`
- PowerShell：`$env:PORT='3001'; bun run dev`

打开 [CAD 健康检查](http://127.0.0.1:3001/api/convert/health)，确认返回 `"ok": true`。进入[图纸管理](http://127.0.0.1:3001/)，上传一张单图框二维 DWG 并打开预览。如果字体检查失败，先[配置中文字体](docs/deployment.md#cad-环境与中文字体)。

> [!IMPORTANT]
> 同一服务的用户共享图纸库。对外开放前请[配置访问控制](docs/deployment.md#访问控制)。解析、问答和后台索引可能把图纸内容发送给模型服务并产生费用。

**仅试用本地预览时，请使用单图框样例。** 单独上传多图框 DWG 时，即使关闭“其他文件上传后自动解析”，系统也会自动提交分图解析。已配置模型时可能产生费用。

### 按需配置

本地预览和关键词检索无需 Qdrant。如需使用模型，请在「系统设置」中填写你所用服务的连接信息。

- **视觉模型**（解析与问答）：填写 API Base URL、API Key 和视觉模型 ID。
- **检索模型**（向量检索）：先[启动或连接 Qdrant](docs/deployment.md#检索服务)，再填写文本嵌入和整图嵌入的模型 ID，重排模型可选。三个模型可共用一组 URL 和 Key，也可分别填写。检索设置对同一部署下的所有项目生效。

保存后即可[开始解析与校对](docs/usage.md#从上传到检索)。

## 参与开发

从[系统架构](docs/architecture.md)了解数据流，按[开发验证](docs/testing.md)运行测试。提交问题时请附复现步骤、运行环境和脱敏样例，避免上传客户图纸与密钥。

## 致谢

感谢以下开源项目的维护者和贡献者：

- [LibreDWG](https://github.com/LibreDWG/libredwg) 和 [MLightCAD](https://github.com/mlightcad/mlightcad) 让用户可以直接在浏览器中查看 DWG 图纸。
- [ezdxf](https://github.com/mozman/ezdxf) 和 [ReportLab](https://www.reportlab.com/) 帮助 DrawingAI 将 DXF 图纸转换为 PDF。
- [PDF.js](https://github.com/mozilla/pdf.js) 让用户可以在校对时缩放 PDF 图纸，查看标注细节。

也感谢所有为 DrawingAI 提供支持的开源社区。更多组件及其许可证见[第三方组件许可索引](THIRD_PARTY_NOTICES.md)。

## 许可证

DrawingAI 基于 [AGPL-3.0-only](LICENSE) 协议开源。
