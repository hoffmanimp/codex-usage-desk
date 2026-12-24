# Codex 用量工作台

[English](README.md) · **中文**

本地只读面板，支持 Codex、Pi、DeepSeek Harness 和 Claude Code。可分别查看用量、响应速度、会话和模型分布，也可以在 Windows 任务栏查看当前模式的剩余额度。

## 快速开始

Windows x64 发行包内含 Rust 主程序、界面资源和固定版本的 ccusage。独立窗口使用 [Microsoft Edge WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)，统计来自本机保存的会话日志。无需启动 Chrome、安装 Node.js 或 Rust，也无需另建 API 密钥。

1. 从 [GitHub Releases](https://github.com/hoffmanimp/codex-usage-desk/releases/latest) 下载文件名以 `windows-x64.zip` 结尾的压缩包。将整个文件夹解压到可写的长期目录。
2. 双击 **`codex-usage-desk.exe`** 或 `start.cmd` 打开独立窗口。再次启动会唤回原窗口。请保留同目录下的 `bin` 文件夹。
3. 点 **×**、按 **Alt+F4** 或 **Ctrl+W** 关闭窗口，面板会一并停止采集和本地服务。最小化或刷新不会退出。也可使用 `stop.cmd` 停止。

**升级时**，先用旧版的 `stop.cmd` 停止面板并备份 `.state`。把新版压缩包内层文件夹的内容覆盖到原安装目录，保留原有 `.state` 或 `CODEX_DESK_STATE` 路径。下次启动会读取原有账本、价表和采集进度。独立窗口使用单独的 WebView2 配置，首次使用时请在窗口内重新选择语言、外观和自选背景。原浏览器中的设置会保留。

如需浏览器模式，可运行 `start.cmd --browser`。只启动后台服务可用 `start.cmd --server`、原来的 `start.cmd --no-browser` 或 `codex-usage-desk.exe --server`。这两种模式下，关闭浏览器标签页后仍可访问[本地面板](http://127.0.0.1:48765/)。此时打开独立窗口会接管原服务，关闭窗口即退出服务。

## 选择启动方式

重新运行 `setup.cmd` 即可更改设置，也可直接调用：

```powershell
# 创建黑月亮桌面快捷方式
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode shortcuts -Language zh

# 随 Codex 桌面版在后台启动
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode codex -Language zh

# 关闭跟随启动，恢复手动模式
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -Mode manual -Language zh
```

- 在 `setup.cmd` 选择 **创建黑月亮快捷方式**，桌面只需一个图标。双击打开或唤回面板，关闭窗口即可退出。再次运行会更新本安装已有的启动快捷方式。
- **随 Codex 启动**：在当前用户的 Windows“启动”文件夹中注册一个轻量后台监听器。登录 Windows 后，每 5 秒检查一次 Codex 桌面进程；发现桌面版启动时启动面板服务，不自动打开浏览器。
- **手动模式**：移除本安装创建的跟随启动入口，监听器在下一次检查时退出。已有桌面快捷方式保留。

跟随模式默认关闭，必须在设置向导中主动选择。它不改 Codex 安装或账户设置，不监视对话内容，也不会把 `app-server`、命令行或重置卡查询进程当成桌面启动。手动停止面板后，同一次 Codex 运行期间不会反复拉起；关闭 Codex 不会强行停止面板。

默认识别 Microsoft Store 的 `OpenAI.Codex` 桌面应用（进程名可能为 ChatGPT）。其他安装方式可用 `-CodexPath "完整主程序路径.exe"` 指定桌面程序。安装目录移动后，请在新目录重新运行设置；先在旧目录选择手动模式可以移除旧的启动入口。

## 切换智能体

点左上角月亮旁的名称切换模式。面板会记住选择，切换后重新载入对应的总览、任务、近期速度、响应和额度。每种模式单独索引和去重，日期选择、暂停状态、速度样本和额度历史彼此独立。语言、外观和任务栏开关共用。

| 模式 | 默认日志目录 | 可设置的根目录 |
| --- | --- | --- |
| Codex | `~/.codex/sessions`、`~/.codex/archived_sessions` | `CODEX_HOME` |
| Pi | `~/.pi/agent/sessions` | `PI_CODING_AGENT_DIR` |
| DeepSeek Harness（`dsh`） | `~/.dsh/sessions` | `DSH_HOME` |
| Claude Code | `~/.claude/projects` | `CLAUDE_CONFIG_DIR` |

后三种模式首次打开时读取最近 90 天的 JSONL 会话，也支持 Zstandard 压缩文件。较早的活动可以在 **近 90 天** 查看。索引位于 `.state/agents/<模式>/timing.sqlite`，接口通过 `?mode=pi`、`?mode=dsh` 或 `?mode=claude` 选择，省略时使用 Codex。更换 `CODEX_DESK_STATE` 时，所有模式一起使用新的数据目录。

- 输入包含普通输入、缓存读取和缓存写入。推理是输出的一部分。Claude Code 同一会话中重复上报的消息按消息 ID 合并。
- 含等待的速度使用已记录的请求用时，生成速度还需要流式计时。DeepSeek Harness 可使用匹配步骤和首个输出事件。缺少计时的响应仍计入用量。
- 新模式仅累计各自日志中记录的美元费用。下文的 ccusage 快照、历史 API 单价、账户查询和重置卡只适用于 Codex。

## 天气右侧的额度条

Windows 11 独立窗口默认在主任务栏天气与开始按钮之间显示可穿透点击的浮层，依次显示周额度和 5 小时额度的**剩余百分比**。最小化后继续显示，关闭面板时一起退出。关闭天气、空间不足或无法定位时会自动隐藏。可在顶部的采集状态菜单中关闭 **任务栏显示剩余额度**。浏览器和纯后台模式不创建额度条。

额度条跟随 Windows 系统明暗主题。只有周额度时只显示周额度，缺失或过期的窗口会自动隐藏。两个窗口都没有有效数据时，整条隐藏。已用完的额度仍显示 `0%`。面板不会根据 Token 数推算订阅限额。Pi、DeepSeek Harness 和 Claude Code 只读取该模式明确提供的限额。对于仅记录用量的客户端，两个值都可能为空。

Claude Code 用户可以选择把 [状态栏](https://code.claude.com/docs/en/statusline) 的 JSON 通过标准输入交给 `"安装目录/codex-usage-desk.exe" --statusline claude`。请使用实际的完整路径。已有状态栏脚本可将同一份输入转交此命令并忽略其输出，保留原显示。面板不会修改客户端设置。

该命令输出剩余百分比，只把 `rate_limits.five_hour` 与 `rate_limits.seven_day` 中的 `used_percentage` 和 `resets_at`（Unix 秒）保存到 `.state/agents/claude/quota.json`。Pi 或 DeepSeek Harness 的扩展也可传递同样格式的标准输入，将参数换成 `pi` 或 `dsh`。若使用自定义状态目录，请让命令和面板共用此目录。

## 桌面总览

顶部导航可直接跳到任务、速度和单次响应列表。点击采集状态可查看 CPU、内存、日志提示，或暂停和恢复采集。语言、外观和明暗主题都在插画上方。

- **今天** 按北京时间显示已索引响应的完成小时。上方用量数字依然来自 ccusage 快照，覆盖范围和更新时间可能与小时图不同。切到近 7 天或 30 天可查看每日统计。
- 点击图例能单独隐藏或显示缓存读取、未命中输入和输出。将焦点移到柱状图后可用左右方向键查看各列，按 Esc 关闭提示。
- **模型用量占比** 显示用量最高的三个模型，其他模型合并。点击“用量明细”可查看全部模型和精确 Token 数。

## 中英文切换

面板顶部可选择 **中文 / English**，偏好保存在当前窗口或浏览器的配置中。切换语言会刷新界面，日期和图表偏好保留。会话标题、项目名、代理名、模型名、响应 ID 和账本内容不翻译、不改写。日期仍按 **Asia/Shanghai** 计算。

## 自选背景

打开**外观**，在“深色背景”或“浅色背景”下点**更换**，选择一张不超过 25 MB 的 PNG、JPEG 或 WebP 图片。“随主题”会自动使用对应的图片。点**还原**可以单独恢复该主题的内置插画。自选图片保存在当前桌面窗口或浏览器配置和面板地址对应的 IndexedDB 中。清除该站点的数据也会清除自选图片。

## 功能与统计口径

| 功能 | 说明 |
| --- | --- |
| 总览 | 今天、近 7 天、近 30 天的 Token、缓存、输出与估算费用 |
| 会话合计 | 按明确的父子关系汇总主会话及各级子代理，每条响应计一次；可切换代理明细 |
| 响应详情 | 搜索、排序、固定列表、分页、CSV 导出及费用计算式 |
| 费用 | 匹配当时保存的模型、档位及上下文价格版本；已有费用不因新价表重算 |
| 速度 | 生成速度、含等待速度和窗口吞吐量分别计算；缺少计时只显示未知，不丢弃用量 |
| 额度 | 分别显示 5 小时和 7 天等窗口的剩余百分比、重置时间和最近观测时间 |
| 额度历史 | 按需查看近 24 小时、7 天、30 天的观测；启用后积累，不启动回扫旧日志 |
| 手动重置卡 | 显示可用次数和上次查询时间，和额度共用一次只读查询 |

Token 总量为输入＋输出；缓存已包含在输入中，推理已包含在输出中，不重复相加。费用为 **API 等价美元估算**，不是订阅扣费或官方账单。缺少价格的响应显示未计价，不当作免费。

总览由固定版本 `ccusage 20.0.30` 生成，响应与会话统计来自逐响应索引，二者覆盖和更新时间可能不同。总览自动更新最多每 15 分钟一次；响应采集持续增量进行。最近响应表默认保留 200 条，会话详情不受此限制。

Fast 依据日志档位识别，采用对应模型及档位价格。未记录档位时标注 Standard 假设。平台实际降档若没有写入日志，面板无法核实。

## 查看 5 小时额度和重置卡

如果额度卡只显示 7 天，点击 **查询额度**。有多个额度类别时，下拉菜单会列出各类别的窗口。若日志和账户都未提供 5 小时数据，面板会提示缺失，无法从周额度推算剩余值。

同一类别的日志只更新一个窗口时，另一个窗口保留有效读数并标明上次记录时间。到达重置时间后等待新记录。首次索引可显示启动前仍有效的窗口。变化历史只包含启用后实际收到的日志观测，手动查到的额度窗口只保留在内存中。

**查询额度** 和重置卡旁的 **刷新** 都会通过本机 Codex 客户端临时启动 stdio `app-server`，只发送初始化和 `account/rateLimits/read`。重置卡次数取自 `rateLimitResetCredits.availableCount`。

- **不会使用或消耗重置卡**，没有兑换按钮或消耗接口。
- 启动和页面轮询只读本地数据，手动点击上述按钮才查询账户。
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
| `CODEX_DESK_CODEX_BIN` | 可指定查询额度和重置卡的原生 Codex 可执行文件 |

不要上传 `.state`、原始日志、认证文件、密钥或 `.env`。发行打包按白名单复制程序文件，并检查常见凭据格式和开发者绝对路径。公开价格检查会访问 OpenAI 官方文档。账户查询只在手动查询额度或刷新重置卡时发生。

跟随启动配置始终保存在安装目录的 `.state/launch.json`，不随 `CODEX_DESK_STATE` 移动。正常统计可使用独立数据目录。

## 开发与打包

从源码运行需要 Rust 1.92 或更高版本、C/C++ 编译器和 Node.js 24.16 或更高版本。Windows 使用 x64 MSVC 工具链和 Windows SDK。npm 用于取得固定版本的 ccusage、测试前端和制作发行包。源代码中的网页资源在编译时嵌入主程序，改动后需重新编译。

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
