# 学习通 WPS 在线文档助手

![版本](https://img.shields.io/badge/version-1.0.0-1769d2)
![类型](https://img.shields.io/badge/userscript-Tampermonkey%20%2F%20Violentmonkey-14815f)
![许可证](https://img.shields.io/badge/license-MIT-d9822b)

**GitHub 仓库：** [fengmas/chaoxing-wps-documents](https://github.com/fengmas/chaoxing-wps-documents)

> 在学习通学生学习页自动识别真正的 WPS 在线文档，支持打开 WPS、下载原文件和复制链接。

![学习通 WPS 在线文档助手运行效果](https://i.ibb.co/XxyyHT8Y/panel-overview.png)

## GitHub 地址

| 用途 | 地址 |
| --- | --- |
| 仓库主页 | [https://github.com/fengmas/chaoxing-wps-documents](https://github.com/fengmas/chaoxing-wps-documents) |
| 脚本页面 | [https://github.com/fengmas/chaoxing-wps-documents/blob/main/chaoxing-wps-documents.user.js](https://github.com/fengmas/chaoxing-wps-documents/blob/main/chaoxing-wps-documents.user.js) |
| 直接安装 / Raw | [https://raw.githubusercontent.com/fengmas/chaoxing-wps-documents/main/chaoxing-wps-documents.user.js](https://raw.githubusercontent.com/fengmas/chaoxing-wps-documents/main/chaoxing-wps-documents.user.js) |
| 问题反馈 | [https://github.com/fengmas/chaoxing-wps-documents/issues](https://github.com/fengmas/chaoxing-wps-documents/issues) |

克隆仓库：

```bash
git clone https://github.com/fengmas/chaoxing-wps-documents.git
```

## 为什么需要这个脚本

学习通课程页面中的文档可能以图片预览、PDF 阅读器或 WPS 在线文档三种形式出现。图片预览只能翻页查看，下载按钮也不一定始终显示；真正可编辑、可完整查看的版本通常需要通过“其他方式打开”进入 WPS。

这个脚本直接读取学习通页面中的真实文档信息，再通过页面自身使用的接口解析 WPS 地址，因此：

- 不把图片预览地址当作文档；
- 不扫描视频、测验等无关对象；
- 可以批量遍历整门课程的章节；
- 可以打开真正的 WPS 在线文档；
- 可以根据 `objectId` 获取并下载原始文件；
- 所有请求都由当前浏览器直接发往学习通或 WPS，不经过第三方服务器。

## 核心功能

| 功能 | 说明 |
| --- | --- |
| 当前章节扫描 | 自动递归读取同源 iframe、`objectid` 和 `mArg.attachments` |
| 整门课程扫描 | 解析课程目录并并发读取各章节中的文档 |
| 打开 WPS | 使用 `/ananas/wpsview` 返回的 `originPlayUrl` 或 `playUrl` |
| 下载原文件 | 通过 `/ananas/status/{objectId}` 获取 `download` 或 `http` 地址 |
| 复制链接 | 复制单份文档的 WPS 地址，或一次复制全部链接 |
| 动态内容监听 | 页面异步更新或切换章节后自动重新扫描 |
| 重复请求抑制 | 已解析文档不会因 DOM 变化而反复请求接口 |
| 错误隔离 | 单个章节或文档失败不会影响其他文档 |

## 界面说明

![功能按钮编号标注](https://i.ibb.co/nx3vVP8/panel-annotated.png)

1. **扫描整门课程**：读取课程目录，扫描所有章节中的文档。
2. **复制全部链接**：把当前列表中的文档名称和 WPS 地址复制到剪贴板。
3. **打开 WPS**：在新标签页中打开真正的 WPS 在线文档。
4. **下载原文件**：先获取原文件地址，再通过 `GM_xmlhttpRequest` 下载；失败时自动回退到浏览器直链。
5. **复制链接**：只复制当前这一份文档的 WPS 地址。

页面右下角会显示 `WPS 文档` 按钮，右侧数字表示已经解析出的可用文档数量。

## 工作流程

![脚本工作流程图](https://i.ibb.co/1tJBCLxk/workflow.png)

脚本首先在学习页面及其同源 iframe 中查找文档候选：

- 模块为 `insertdoc` 的附件；
- 扩展名为 PDF、Word、PowerPoint、Excel、WPS 等文档；
- `iframe.ans-attach-online` 中的 `objectid`；
- 页面直接给出的 WPS 在线链接。

视频、测验、图片和普通数据对象会被忽略，不会发送到 WPS 接口。

## 安装

### 环境要求

- Microsoft Edge、Google Chrome 或兼容 Chromium 的浏览器；
- Tampermonkey 或 Violentmonkey 用户脚本管理器；
- 已登录学习通的学生账号。

### 从脚本网站安装

1. 在脚本详情页确认版本为 `1.0.0`。
2. 点击“安装脚本”。
3. 在用户脚本管理器中确认安装。
4. 打开或刷新学习通课程的学生学习页面。

也可以直接访问 GitHub 仓库中的 [`chaoxing-wps-documents.user.js`](./chaoxing-wps-documents.user.js) 查看、下载或导入正式版脚本。

### 从本地文件安装

1. 打开 Tampermonkey 或 Violentmonkey 管理面板。
2. 新建脚本，或选择“实用工具 → 导入文件”。
3. 导入 [`chaoxing-wps-documents.user.js`](./chaoxing-wps-documents.user.js)。
4. 保存并启用脚本。
5. 刷新学习通学生学习页面。

安装成功后，控制台会显示：

```text
[学习通 WPS 文档 v1.0.0]
```

## 使用教程

### 1. 进入学生学习页面

打开课程并进入带有课程目录和章节内容的“学生学习”页面。页面地址通常包含：

```text
/mycourse/studentstudy
```

脚本只在学生学习页面显示按钮，不会在其他学习通页面注入面板。

### 2. 等待当前章节扫描

进入页面后，脚本会自动扫描当前章节的 iframe 和附件数据。右下角按钮会从 `WPS 文档 0` 更新为实际文档数量。

### 3. 扫描整门课程

点击右下角“WPS 文档”打开面板，再点击“扫描整门课程”。

状态栏会显示：

```text
已找到 4 份 WPS 文档 · 整课扫描 8/16
```

全部章节请求完成后会显示已扫描章节数。某个章节读取失败时，其他章节和文档仍会继续处理。

### 4. 打开 WPS 在线文档

点击任意文档下方的“打开 WPS”：

- 在新标签页中打开 WPS；
- 如果主地址不可用，则使用备用 `playUrl`；
- 页面中的图片预览地址不会作为打开目标。

### 5. 下载原文件

点击“下载原文件”后，脚本会：

1. 请求同源接口 `/ananas/status/{objectId}?flag=normal`；
2. 优先读取 `download`，其次读取 `http`；
3. 使用 `GM_xmlhttpRequest` 获取 Blob 并触发浏览器保存；
4. 如果脚本管理器不支持或 Blob 下载失败，则改用浏览器直链。

下载得到的是原始文件，不是学习通图片预览页。直接粘贴的外部 WPS 链接没有 `objectId`，因此只显示“打开 WPS”和“复制链接”。

### 6. 复制链接

- “复制链接”：复制当前文档的 WPS 地址；
- “复制全部链接”：每行复制为 `文档名称 + 制表符 + WPS 地址`。

复制的 WPS 地址可能包含临时签名参数，不要公开转发给他人。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `GM_xmlhttpRequest` | 下载原文件并绕过跨域限制；失败时自动回退 |
| `unsafeWindow` | 读取学习通页面自身的 `_from`、`AttachmentSetting` 等官方上下文 |
| `@connect chaoxing.com` | 请求学习通状态接口和下载地址 |
| `@connect cldisk.com` | 下载学习通文档存储域名中的原始文件 |
| `@connect *` | 兼容学习通接口返回的其他文件下载域名 |

脚本不读取账号密码、登录令牌或其他无关页面数据。

## 隐私与安全

- 脚本没有自建服务器，也不会上传文档内容；
- 文档解析请求只发送到当前学习通页面使用的同源接口；
- WPS 地址由学习通 `wpsview` 接口生成；
- 原文件地址由学习通 `status` 接口返回；
- 脚本不会修改学习进度、作业、考试或账号设置；
- 只有用户主动点击下载时才会请求原文件；
- 公开日志不会输出 WPS 签名参数和完整文档地址。

## 故障排查

| 现象 | 可能原因 | 处理方式 |
| --- | --- | --- |
| 右下角没有按钮 | 当前不是学生学习页，或脚本未启用 | 确认地址包含 `/mycourse/studentstudy`，然后刷新页面 |
| 一直显示 0 份文档 | 当前章节没有支持 WPS 的文档 | 打开面板并点击“扫描整门课程” |
| 点击下载提示失败 | 登录状态失效或章节访问权限变化 | 重新登录学习通并刷新页面 |
| WPS 接口请求未成功 | 网络错误、登录过期或接口升级 | 检查控制台中的 HTTP 状态，重新进入章节 |
| 某份文件不支持 WPS | `wpsview` 返回空数据，说明没有可用 WPS 版本 | 该文件会被自动忽略，不再重复请求 |
| Blob 下载失败 | 脚本管理器限制或跨域响应变化 | 脚本会自动改用浏览器直链 |
| 不再出现旧版重复按钮 | 旧版会在多个 iframe 中重复注入 | 确认脚本版本为 `1.0.0`，并禁用旧脚本 |
| 日志出现其他 `[Chaoxing Helper]` | 来自其他用户脚本 | 与当前脚本无关，可在管理器中逐个禁用排查 |

## 浏览器兼容性

| 浏览器 | 推荐管理器 | 支持情况 |
| --- | --- | --- |
| Microsoft Edge | Tampermonkey / Violentmonkey | 推荐 |
| Google Chrome | Tampermonkey / Violentmonkey | 推荐 |
| Firefox | Tampermonkey | 支持 |

## 项目文件

```text
.
├── chaoxing-wps-documents.user.js   # 用户脚本正式版 1.0.0
├── README.md                         # 使用教程
├── LICENSE                           # MIT 许可证
└── docs
    └── images
        ├── panel-overview.png        # 实际运行截图
        ├── panel-annotated.png       # 功能标注截图
        ├── workflow.svg              # 流程图源文件
        └── workflow.png              # Markdown 使用的流程图
```

## 版本记录

### 1.0.0

- 完成 WPS 文档、下载、课程扫描和界面重构；
- 使用独立的 DOM 与接口解析流程；
- 支持真实 WPS 在线文档；
- 支持原始文件下载及直链回退；
- 过滤视频、测验和图片预览；
- 修复脚本管理器中 `Window.frames` 索引为空的问题；
- 补全页面官方 `ext` 上下文；
- 已解析文档不再重复请求 WPS 接口。

## 注意事项

- 学习通或 WPS 调整页面结构后，接口和 DOM 选择器可能需要同步更新；
- 文档是否支持 WPS 打开由学习通接口决定；
- 下载权限和可用性由当前账号、课程及章节权限决定；
- 请遵守所在学校、课程和平台的使用规定。

## 许可证

本项目使用 [MIT License](./LICENSE)。
