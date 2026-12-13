# Codex 用量工作台

[English](README.md) · **中文**

一个本地运行、只读的 Codex 用量面板。支持中英文界面、响应速度、会话及子代理合计、历史版本费用、额度变化和手动重置卡次数查询。

## 快速开始

Windows x64 发行包内含 Rust 主程序、界面资源和固定版本的 ccusage。需要本机 Codex 日志，无需安装 Node.js、Rust 或另建 API 密钥。

1. 从 [GitHub Releases](https://github.com/hoffmanimp/codex-usage-desk/releases/latest) 下载文件名以 `windows-x64.zip` 结尾的压缩包。将整个文件夹解压到可写的长期目录。
2. 双击 `start.cmd` 即可打开 [本地面板](http://127.0.0.1:48765/)。需要桌面快捷方式或随 Codex 启动时，双击 `setup.cmd`。
3. 使用 `stop.cmd` 正常停止。请保留同目录下的 `bin` 文件夹。

**从 0.3.x 升级** 时，先用旧版的 `stop.cmd` 停止面板并备份 `.state`。把新版压缩包内层文件夹的内容覆盖到原安装目录，保留原有 `.state` 或 `CODEX_DESK_STATE` 路径。下次启动会读取原有账本、价表和采集进度。沿用原浏览器和地址即可继续使用自选背景。

## 选择启动方式

重新运行 `setup.cmd` 即可更改设置，也可直接调用：

```powershell
# 创建桌面快捷方式：黑月亮启动，红月亮停止
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode shortcuts -Language zh

# 随 Codex 桌面版在后台启动
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode codex -Language zh

# 关闭跟随启动，恢复手动模式
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode manual -Language zh
```

- **快捷方式**：建立启动和停止快捷方式，引用当前解压目录，不含开发者电脑的固定路径。
- **随 Codex 启动**：在当前用户的 Windows“启动”文件夹中注册一个轻量后台监听器。登录 Windows 后，每 5 秒检查一次 Codex 桌面进程；发现桌面版启动时启动面板服务，不自动打开浏览器。
- **手动模式**：移除本安装创建的跟随启动入口，监听器在下一次检查时退出。已有桌面快捷方式保留。

跟随模式默认关闭，必须在设置向导中主动选择。它不改 Codex 安装或账户设置，不监视对话内容，也不会把 `app-server`、命令行或重置卡查询进程当成桌面启动。手动停止面板后，同一次 Codex 运行期间不会反复拉起；关闭 Codex 不会强行停止面板。

默认识别 Microsoft Store 的 `OpenAI.Codex` 桌面应用（进程名可能为 ChatGPT）。其他安装方式可用 `-CodexPath "完整主程序路径.exe"` 指定桌面程序。安装目录移动后，请在新目录重新运行设置；先在旧目录选择手动模式可以移除旧的启动入口。

## 中英文切换

页面顶部可选择 **中文 / English**，选择保存在当前浏览器中。切换语言会刷新界面，日期和图表偏好保留。会话标题、项目名、代理名、模型名、响应 ID 和账本内容不翻译、不改写。界面语言不改变统计时区；日期仍按 **Asia/Shanghai** 计算。

## 自选背景

打开**外观**，在“深色背景”或“浅色背景”下点**更换**，选择一张不超过 25 MB 的 PNG、JPEG 或 WebP 图片。“随主题”会自动使用对应的图片。点**还原**可以单独恢复该主题的内置插画。自选图片保存在当前浏览器和面板地址对应的 IndexedDB 中。清除该站点的数据也会清除自选图片。

## 功能与统计口径

| 功能 | 说明 |
| --- | --- |
| 总览 | 今天、近 7 天、近 30 天的 Token、缓存、输出与估算费用 |
| 会话合计 | 按明确的父子关系汇总主会话及各级子代理，每条响应计一次；可切换代理明细 |
| 响应详情 | 搜索、排序、固定列表、分页、CSV 导出及费用计算式 |
| 费用 | 匹配当时保存的模型、档位及上下文价格版本；已有费用不因新价表重算 |
| 速度 | 生成速度、含等待速度和窗口吞吐量分别计算；缺少计时只显示未知，不丢弃用量 |
| 额度 | 从本机日志读取剩余百分比、自动重置时间和最近观测时间 |
| 额度历史 | 按需查看近 24 小时、7 天、30 天的观测；启用后积累，不启动回扫旧日志 |
| 手动重置卡 | 独立显示可用次数和上次查询时间，只有点击刷新才查询 |

Token 总量为输入＋输出；缓存已包含在输入中，推理已包含在输出中，不重复相加。费用为 **API 等价美元估算**，不是订阅扣费或官方账单。缺少价格的响应显示未计价，不当作免费。

总览由固定版本 `ccusage 20.0.30` 生成，响应与会话统计来自逐响应索引，二者覆盖和更新时间可能不同。总览自动更新最多每 15 分钟一次；响应采集持续增量进行。最近响应表默认保留 200 条，会话详情不受此限制。

Fast 依据日志档位识别，采用对应模型及档位价格。未记录档位时标注 Standard 假设。平台实际降档若没有写入日志，面板无法核实。

## 只读重置卡查询

重置卡使用本机已安装的 Codex 客户端，临时启动 stdio `app-server`，只发送初始化和 `account/rateLimits/read`。以 `rateLimitResetCredits.availableCount` 为准，不按明细数组长度推算。

- **不会使用或消耗重置卡**，没有兑换按钮或消耗接口。
- 启动和页面轮询只读本地缓存；点击刷新才查询。
- 查询最多并发一个，间隔至少 30 秒，15 秒超时后关闭临时进程。
- 真实的零显示为 0，缺失字段显示未知；失败保留上次结果和时间。
- 认证由 Codex 客户端处理；面板不保存密钥、卡片 ID 或账户详情。切换登录账户后需再次刷新。

[官方协议说明](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)

## 本地数据与配置

统计读取 `CODEX_HOME` 下的 `.jsonl` 和 `.jsonl.zst`，原日志保持只读。面板自己的数值索引、历史价格、额度观测和缓存放在 `.state/`。启动、语言显示及账户查询不会重算冻结费用。

| 环境变量 | 默认 / 用途 |
| --- | --- |
| `CODEX_HOME` | 用户目录下的 `.codex`，日志及 Codex 登录上下文 |
| `CODEX_DESK_PORT` | `48765`，只监听 `127.0.0.1` |
| `CODEX_DESK_STATE` | 项目目录的 `.state`，可改为独立数据目录 |
| `CODEX_DESK_CODEX_BIN` | 可选：重置卡查询使用的原生 Codex 可执行文件 |

不要上传 `.state`、原始日志、认证文件、密钥或 `.env`。发行打包按白名单复制程序文件，并检查常见凭据格式和开发者绝对路径。公开价格检查会访问 OpenAI 官方文档；账户查询只在手动刷新重置卡时发生。

跟随启动配置始终保存在安装目录的 `.state/launch.json`，不随 `CODEX_DESK_STATE` 移动。正常统计可使用独立数据目录。

## 开发与打包

从源码运行需要支持 Rust 2024 的稳定工具链、C/C++ 编译器和 Node.js 24.16 或更高版本。Windows 使用 x64 MSVC 工具链。npm 用于取得固定版本的 ccusage、测试前端和制作发行包。源代码中的网页资源在编译时嵌入主程序，改动后需重新编译。

```text
npm ci
cargo run --release --locked
```

停止服务后可执行以下检查。Windows x64 上的打包命令将 ZIP、SHA-256 校验文件和逐文件清单写入 `dist/`。源码可从对应 Git 标签获取。

```text
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
npm test
npm run package
```

需要核对早期版本的生成计时时，先关停面板，再执行 `.\codex-usage-desk.exe --repair-timing` 预览。仅显式追加 `--apply` 才会备份旧计时并更新匹配记录的计时字段。用量与已计价费用保持原值。

代码使用 MIT 许可证。背景插画不包含在 MIT 授权内，具体说明见 [资源说明](public/assets/README.md)。
