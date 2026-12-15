# DrawingAI

[![License](https://img.shields.io/badge/license-AGPL--3.0--only-2563eb)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24-43853d)](docs/deployment.md)
[![Python](https://img.shields.io/badge/Python-3.13-3776ab)](server/requirements.lock)

**可自部署的工程图纸管理与检索工具。** 从一张 DWG 出发，在浏览器里核对尺寸、追溯装配关系，或从整套图纸中找到相似零件。

[快速开始](#快速开始) · [使用指南](docs/usage.md) · [部署与备份](docs/deployment.md) · [接口参考](docs/api.md) · [全部文档](docs/README.md)

## 可以做什么

| 工程任务 | 操作与结果 |
| --- | --- |
| 预览供应商发来的图纸 | 在本地将二维 DWG 转成可搜索的矢量 PDF，无需商业 CAD 软件或模型密钥 |
| 核对图签和尺寸 | 用视觉模型提取图号、材料、尺寸与明细，回到原图定位并保存校对 |
| 追溯装配关系 | 从物料清单（BOM）关联子图，展开多级用量，导出 CSV 或 JSON |
| 查找可复用的零件 | 按材料和尺寸筛选，按关键词检索，或启用向量检索后以图搜图 |

## 快速开始

准备 Git、Node.js 24、Bun 和 uv。以下命令使用 PowerShell，首次安装需要联网。已有仓库时直接从项目根目录执行安装命令。

```powershell
git clone https://github.com/dxlcf/DrawingAI.git
Set-Location DrawingAI
bun install --frozen-lockfile
bun run cad:setup
$env:PORT = '3001'
bun run dev
```

打开 [CAD 健康检查](http://127.0.0.1:3001/api/convert/health)，确认返回 `"ok": true`。进入[图纸管理](http://127.0.0.1:3001/)，上传一张二维 DWG 并打开预览。如果字体检查失败，先[配置中文字体](docs/deployment.md#cad-环境与中文字体)。

> [!IMPORTANT]
> 同一服务的用户共享图纸库。对外开放前请[配置访问控制](docs/deployment.md#访问控制)。解析、问答和后台索引可能把图纸内容发送给模型服务并产生费用。

下一步，按[模型配置](docs/deployment.md#模型配置)接入视觉模型，完成[第一次解析与校对](docs/usage.md#从上传到检索)。本地预览和关键词检索无需 Qdrant。

## 参与开发

从[系统架构](docs/architecture.md)了解数据流，按[开发验证](docs/testing.md)运行测试。提交问题时请附复现步骤、运行环境和脱敏样例，避免上传客户图纸与密钥。

## 许可证

DrawingAI 基于 [AGPL-3.0-only](LICENSE) 协议开源。
