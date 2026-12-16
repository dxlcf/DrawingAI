# DrawingAI 文档

[项目首页](../README.md) · [快速开始](../README.md#快速开始)

## 使用图纸库

- [多图框拆图](usage.md#多图框拆图) · [DWG 预览方式](usage.md#dwg-预览方式)
- [上传、解析与校对](usage.md#从上传到检索) · [批量任务与重试](usage.md#批量解析) · [定位校准](usage.md#解析校验和旧库更新)
- [构建装配树与导出 BOM](usage.md#构建与校对-bom) · [查找相似图纸](usage.md#检索与核对依据) · [AI 问答](usage.md#右侧-ai-助手)

## 部署与维护

- [生产启动](deployment.md#生产启动) · [模型配置](deployment.md#模型配置) · [向量检索](deployment.md#检索服务)
- [数据目录与备份](deployment.md#数据目录与备份) · [常见问题](deployment.md#常见问题) · [第三方组件](../THIRD_PARTY_NOTICES.md)

## 集成与开发

- [接口参考](api.md)涵盖本地 CAD 转换、共享图纸库、任务队列与检索。
- [系统架构](architecture.md)说明各模块的职责和数据边界。
- [图纸解析](drawing-parsing.md)说明初次提取、[局部取证与纠错循环](drawing-parsing.md#局部取证与纠错循环)和整页复验。
- [图纸检索](drawing-search.md)说明普通搜索与[问答工具循环](drawing-search.md#原生工具循环)的区别，附[逐轮调用示例](drawing-search.md#逐轮示例)。
- [开发验证](testing.md)用于日常回归。[评测说明](../eval/README.md)、[模型实验](../eval/REPORT.md)和[DWG 渲染对照](../eval/RENDER_REPORT.md)记录评测方法和结果边界。
- 使用编码代理时参阅[仓库指南](../AGENTS.md)。
