# 第三方组件许可索引

[项目许可证](LICENSE) · [部署与分发](docs/deployment.md#生产启动)

下表按用途列出主要直接依赖。版本以 [Bun 锁文件](bun.lock) 和 [Python 锁文件](server/requirements.lock) 为准。各组件保留其原作者的版权和许可证。

| 用途 | 组件 | 上游许可 |
| --- | --- | --- |
| DWG 浏览器查看 | [MLightCAD](https://github.com/mlightcad/mlightcad) 的 cad-simple-viewer、data-model、three-renderer、mtext-parser、mtext-renderer，以及 Three.js、lodash-es | MIT |
| DWG 浏览器导出 PDF | @mlightcad/cad-pdf-core、@mlightcad/pdf-renderer | MIT |
| DWG 浏览器解码 | @mlightcad/libredwg-converter | GPL-3.0 |
| DWG 读取 | [@mlightcad/libredwg-web 0.9.11](https://github.com/mlightcad/libredwg-web)（含 LibreDWG WebAssembly） | 包元数据标记为 `GPL-3.0` |
| DXF 与 PDF 生成 | ezdxf、ReportLab | 分别为 MIT、BSD（见 ReportLab 的 license.txt） |
| PDF 阅读与导出 | pdfjs-dist、jspdf | 分别为 Apache-2.0、MIT |
| 图像与画布 | @napi-rs/canvas、utif | MIT |
| 页面与动效 | react、react-dom、motion | MIT |
| 图标 | lucide-react | ISC，另请保留包内图标许可声明 |
| HTTP 服务与文件上传 | express、multer | MIT |
| 环境变量 | dotenv | BSD-2-Clause |

本页用于定位上游许可，未列出全部传递依赖。制作发行包时请按实际随包内容收集版权声明、许可全文及所需的对应源码，尤其注意 DWG 引擎、字体与原生二进制文件。
