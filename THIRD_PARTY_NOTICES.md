# 第三方组件许可索引

[项目许可证](LICENSE) · [部署与分发](docs/deployment.md#生产启动)

本页按用途列出主要运行时直接依赖。版本以 [Bun 锁文件](bun.lock) 和 [Python 锁文件](server/requirements.lock) 为准。各组件的版权归原作者所有。

## CAD 图纸处理

| 组件名称 | 许可证 | 项目地址 |
| --- | --- | --- |
| `@mlightcad/cad-pdf-core` | MIT | [mlightcad/mlightcad](https://github.com/mlightcad/mlightcad) |
| `@mlightcad/cad-simple-viewer` | MIT | [mlightcad/mlightcad](https://github.com/mlightcad/mlightcad) |
| `@mlightcad/data-model` | MIT | [mlightcad/realdwg-web](https://github.com/mlightcad/realdwg-web) |
| `@mlightcad/libredwg-converter` | GPL-3.0 | [mlightcad/realdwg-web](https://github.com/mlightcad/realdwg-web) |
| `@mlightcad/libredwg-web` | GPL-3.0 | [mlightcad/libredwg-web](https://github.com/mlightcad/libredwg-web) |
| `@mlightcad/mtext-parser` | MIT | [mlightcad/mtext-parser](https://github.com/mlightcad/mtext-parser) |
| `@mlightcad/mtext-renderer` | MIT | [mlightcad/mtext-renderer](https://github.com/mlightcad/mtext-renderer) |
| `@mlightcad/pdf-renderer` | MIT | [mlightcad/mlightcad](https://github.com/mlightcad/mlightcad) |
| `@mlightcad/three-renderer` | MIT | [mlightcad/mlightcad](https://github.com/mlightcad/mlightcad) |
| `ezdxf` | MIT | [mozman/ezdxf](https://github.com/mozman/ezdxf) |
| `three` | MIT | [mrdoob/three.js](https://github.com/mrdoob/three.js) |

## PDF 与图像处理

| 组件名称 | 许可证 | 项目地址 |
| --- | --- | --- |
| `@napi-rs/canvas` | MIT | [Brooooooklyn/canvas](https://github.com/Brooooooklyn/canvas) |
| `jspdf` | MIT | [parallax/jsPDF](https://github.com/parallax/jsPDF) |
| `pdfjs-dist` | Apache-2.0 | [mozilla/pdf.js](https://github.com/mozilla/pdf.js) |
| `reportlab` | BSD | [ReportLab](https://www.reportlab.com/) |
| `utif` | MIT | [photopea/UTIF.js](https://github.com/photopea/UTIF.js) |

## 前端框架与交互

| 组件名称 | 许可证 | 项目地址 |
| --- | --- | --- |
| `lucide-react` | ISC | [lucide-icons/lucide](https://github.com/lucide-icons/lucide) |
| `motion` | MIT | [motiondivision/motion](https://github.com/motiondivision/motion) |
| `react` | MIT | [facebook/react](https://github.com/facebook/react) |
| `react-dom` | MIT | [facebook/react](https://github.com/facebook/react) |

## 服务端与基础组件

| 组件名称 | 许可证 | 项目地址 |
| --- | --- | --- |
| `dotenv` | BSD-2-Clause | [motdotla/dotenv](https://github.com/motdotla/dotenv) |
| `express` | MIT | [expressjs/express](https://github.com/expressjs/express) |
| `lodash-es` | MIT | [lodash/lodash](https://github.com/lodash/lodash) |
| `multer` | MIT | [expressjs/multer](https://github.com/expressjs/multer) |

## 分发注意事项

- `@mlightcad/libredwg-converter` 和 `@mlightcad/libredwg-web` 的包元数据均标记为 `GPL-3.0`。后者包含 [LibreDWG](https://github.com/LibreDWG/libredwg) 的 WebAssembly 版本。
- ReportLab 的 BSD 许可条款见包内的 `license.txt`。
- `lucide-react` 包含源自 Feather 的图标，请保留包内 `LICENSE` 中的相关版权和许可声明。

本索引未列出全部传递依赖。制作发行包时，请按实际分发内容核对各组件的版权声明、许可全文和所需的对应源码，尤其注意 DWG 引擎、字体与原生二进制文件。
