# 系统架构

[文档首页](README.md) · [接口参考](api.md) · [解析原理](drawing-parsing.md) · [检索原理](drawing-search.md)

浏览器通过同一 Express 服务访问图纸库。开发时服务加载 Vite 中间件，生产时提供构建后的静态文件。后台任务由服务端执行，浏览器关闭后仍能继续。

```mermaid
flowchart LR
  UI["浏览器 · React"] --> API["Express"]
  API --> Queue["解析队列"]
  Queue --> CAD["DWG 子进程"]
  CAD --> PDF["DXF → 矢量 PDF"]
  PDF --> Prep["页面预览与文字"]
  Queue --> Prep
  Prep --> Model["视觉模型"]
  Model --> Check["校验与定位"]
  Check --> Audit["原图核验与自动审核"]
  Audit -->|"可定位的疑点"| Repair["裁图、读取局部原文、提出修正"]
  Repair -->|"临时副本复验"| Audit
  Audit -->|"通过或转人工"| DB[("SQLite")]
  API --> DB
  API -->|"普通搜索"| Search["混合检索"]
  API -->|"检索问答"| Route{"可本地核验？"}
  Route -->|"是"| Local["按规则读取字段或统计"]
  Route -->|"否"| Agent["模型选择工具或回答"]
  Agent -->|"请求查询"| Tools["只读工具"]
  Tools --> Search
  Tools -->|"返回观察，按需补查"| Agent
  Search --> DB
  Search --> Q[("Qdrant · 可选")]
```

解析阶段的[纠错循环](drawing-parsing.md#局部取证与纠错循环)在本次任务内部核对候选结果。检索问答的[工具循环](drawing-search.md#原生工具循环)只读已保存的资料。普通搜索直接调用检索引擎。

## 一张图纸如何进入检索结果

1. **保存原件。** [图纸库](../server/drawingStore.ts)将文件与记录写入 SQLite。图纸版本用于防止旧页面覆盖新校对，项目关系版本单独管理 BOM 决策。
   单独上传 DWG 时，[图纸管理页](../src/components/DrawingManagementView.tsx)先保存原件，再检测图框。识别到多个图框后，浏览器按[图幅规则](../src/lib/drawingSheet.ts)筛选分图，创建独立记录并提交分图任务。各记录通过 [`dwgSheet`](api.md) 引用同一原件，分别维护校对版本和检索索引。
2. **准备页面。** [页面处理](../server/prepare.ts)按输入格式生成预览。DWG 由[独立进程](../server/cad-worker.ts)读取实体，通过管道把 DXF 交给 [Python 渲染器](../server/cad_pdf.py)。分图任务从库内读取原件，按图框标识生成对应页图并提取实体。配对 PNG 可直接用作页图。
3. **解析与定位。** [联合解析](../server/agent.ts)结合 CAD 文字与图像。页面定位、尺寸框和检索引用共用[图纸数据类型](../src/types/drawing.ts)，坐标约定见[接口参考](api.md#cad-转换)。
4. **建立索引。** [索引存储](../server/search/store.ts)维护结构化字段、全文索引和向量任务。[后台索引器](../server/search/indexer.ts)处理向量，查询时再检查项目归属和记录版本。

## 数据边界

| 操作 | 数据去向 |
| --- | --- |
| DWG 本地预览 | [MLightCAD 查看器](../src/cadViewer.ts)通过同源消息接收原始文件，在浏览器内只读解码。默认 PDF 使用同一图纸数据库导出矢量轮廓。可搜索 PDF、后台解析及简化二维视图由服务端本地进程完成 |
| 解析、问答、智能 BOM | 根据任务向配置的模型服务发送页图、文字、结构化信息或对话 |
| 向量检索 | 嵌入服务处理文本或页图，Qdrant 保存向量，重排可能再次使用页图 |
| 备份与恢复 | 原件和校对以 SQLite 为准，向量可重建，详见[备份步骤](deployment.md#数据目录与备份) |
