# Design

## Context

动机见 proposal.md。当前 WorkspaceImagePreview 调用 loadImagePreview，再由 CoreEnv.imageToText 解码为文本行。Node 使用 sharp，server/client 已有图片转换路由。imageViewRegion 和 imagePanStep 按每格 1×2 采样计算窗口比例。

FileContent 与 WorkspaceFileMode 分别使用 env.imageToText 判断图片展示和按键接管，需要共同消费新的能力选择结果。缓存已有 size/mtime、32 条 LRU、在飞请求合并和 generation 清理保护。

终端使用 @my-react/react-terminal 0.0.31，公开接口包含布局测量、onRender 和 stdout。CLI host.tsx 使用同进程 terminal buffer，因此 onRender 在文本缓冲写入后回调。图片写入复用同一 stdout 流并保持顺序；这不是终端硬件 flush 确认。

现有 terminal-image-preview 规范将展示入口和尺寸约束绑定到文本行。本变更扩展这两条规范并增加原生路径的契约。

## Goals / Non-Goals

设计以 workspace preview 为边界，提供可协商、可清理、可降级的原生图片层。第一轮适配 Kitty 和 iTerm2，Sixel 终端继续通过文字路径预览。该协议范围是本提案的实现取舍，供审阅。

## Decisions

### 协议能力由本地终端宿主提供

在 CLI 首帧提交后检查 TTY、屏幕阅读器状态、`CODENT_TERMINAL_IMAGES` 和当前终端应用身份。缺失、空值或 `auto` 采用保守自动策略：仅直连 Ghostty/Kitty 自动选择 Kitty 协议，不发能力查询且保持 renderer 的原生 stdin。SSH/mosh、tmux/screen/Zellij（含 TERM 身份线索）、身份未知和 screen reader / 非 TTY 自动降级。`off`、`0`、`false` 及无效值关闭；`on`、`1`、`true` 保留已支持终端的显式启用路径。显式应用身份优先于残留的 TERM / KITTY_WINDOW_ID，不能据后者将 iTerm2 或未知应用误判为 Kitty。

协议选择和输入过滤共用同一策略。iTerm2 仍需显式开启，通过 Feature Reporting 确认 inline images，并由宿主过滤匹配响应。探测具有超时和与 Kitty 对等的回复宽限窗口，处理半包已到、超时后完成、迟到回复以及与用户输入同 chunk 交织的情况。由于编辑器交接当前尚未等待宽限窗口排空，iTerm2 不纳入默认自动范围；此限制不能宣称已修复。重建终端连接后重新协商。

自动策略不扩大协议范围或引入新的输入包装；缺少图片准备能力或准备失败时仍采用现有文本路径。每次 renderer 挂载绑定独立的帧租约，在编辑器交接及退出卸载前失效，旧 onRender、旧协商结果及旧 stdout 回调不得更新下一次挂载的图片状态。交接防重入，退出开始后不启动编辑器或重新挂载 UI。

### 终端图片输出跟随渲染器已提交帧

app 层增加可选终端图片 provider，携带协议能力并登记当前图片、布局区域、源视图版本和可见状态。默认 provider 提供文字兼容路径。CLI 在 renderApp 中注入该 provider。

`@my-react/react-terminal` 的 `onRender` 在 CLI 的 in-process terminal buffer 写入完成后回调。CLI 在回调中按 stdout 写入顺序提交与最新帧对应的旧图清理、新图放置，并在写入失败时撤下原生 provider。输出复用 renderer 当前 stdout；回调是同进程提交顺序点，不宣称为异步终端硬件 flush 确认。

组件向 provider 登记布局测量和图像载荷。CLI 在当前文本帧提交后生成定位与协议控制序列。图片区域使用渲染器测量到的绝对行列坐标，并与当前可见滚动视口相交。普通文本帧更新需要重绘覆盖了图像的行时，按最新帧重新放置图片。

`onRender` 并不覆盖所有 renderer 输出：0.0.31 的延迟 backbuffer verification/fullRender 会在该回调之外清屏并重写历史行。Kitty placement 因滚动或清屏失效时，app 的几何 revision 可能完全不变。宿主因此为 renderer 注入透明 stdout 代理，在滚动/清屏输出后合并调度一次失效刷新；图片输出直接写原始 stdout，避免递归。回调受同一挂载租约保护，单纯选中项/CUP/SGR 更新不使图片失效。iTerm2 不进入此 post-paint 刷新路径，避免 ECH 擦除刚绘制的文字。

`pnpm --filter @codent/cli validate:terminal-image-renderer` 挂载真实 Banner/CommandOutput/AutocompleteList，将 renderer 与图片控制序列送入 VT 解析器，并按实际文字边框校验最终图片锚点，覆盖延迟重建、长短会话、列表变化、关闭与旧租约。负对照 `CODENT_IMAGE_TEST_LEGACY=1` 绕过 stdout 监听，必须在长会话的延迟重建后失败。VT 使用 marker 模拟 Kitty 锚点，不解码像素，不替代 Ghostty/Kitty 的真实视觉验收。validator 入口自行构建 render-smoke fixture，再通过子进程载入断言，因 CI 会直接调用 `node scripts/validate-*.mjs`，不能依赖 npm 脚本前缀或本地残留的 fixture dist。

Kitty 使用图片 ID 和 placement ID 定向替换、删除以及分块传输。iTerm2 使用 inline=1 的图片序列，按单元格限定区域，替换时遵循帧队列顺序先擦除旧区域，再绘制新图片。两条路径均保存和恢复光标，保持终端行列状态。

图片区域受当前 workspace 可见区域约束。弹窗与其它覆盖层出现时先撤下被遮挡图片，恢复可见后重新放置。切文件、切模式、关闭面板、退出 alternate buffer、外部编辑器交接和退出都释放相关资源。异步图片结果携带 generation，旧版本完成后直接丢弃。协议失败只使当前连接的对应原生适配器失效。

### 图片准备属于 CoreEnv，协议输出属于终端宿主

增加可选 imageToPng 能力，输入原始文件字节、源 region 和目标像素预算，输出标准 PNG 二进制、纠正后的源尺寸以及实际 region。最终名称在实现时与现有 CoreEnv 类型约定对齐。

Node 复用 sharp 的 EXIF 纠正、区域夹紧和缩放逻辑，将结果编码为 PNG。PNG 统一覆盖现有 png/jpg/jpeg/gif/webp 输入，以静态帧呈现。通过现有 server 图片路由及 client 增加对应传输，使用项目现有二进制/base64 约定。远端只返回图像数据与几何信息，本地宿主生成终端控制序列。`/api/env/info` 同时返回 `imageToText` / `imageToPng` 能力标记；远端 client 仅在标记为真时暴露对应成员，旧服务端（无标记）或缺少解码器时保持二进制占位且不执行全量上传。

复用 CoreEnv 让远端文件及远端解码可以服务本地终端，同时减少 UI 中的解码器依赖。imageToText 保留文字兼容契约。只有可用图片准备能力和终端协议能力同时存在时才选择原生路径。

### 两种路径共享源坐标和交互

FileContent、WorkspaceFileMode、WorkspaceImagePreview 使用同一个有效能力选择逻辑。原生准备失败会通知该逻辑重新选择文字路径，避免展示状态和按键状态分离。

原生路径优先采用终端上报的单元格像素尺寸（通过 native image surface 的 cell pixel size 传递），缺失时按宽高比 1:2 的默认单元格估算面板像素预算和裁剪比例；CLI 不额外发送单元格像素查询序列以避免回复进入渲染器输入，因此宿主未上报时统一使用 1:2 兜底。Kitty 放置同时计算并夹紧 columns/rows，保证不会越过面板行列范围。文字路径按半块字符每格一列、两行采样计算裁剪比例，避免用物理像素宽高比把文字预览缩成面板宽度的约 90%。两条路径按各自的像素比例计算 imageViewRegion 和 imagePanStep，源尺寸始终为 EXIF 纠正后的原图尺寸。

文字路径复用当前 1×2 采样比例。缩放和平移仍按可视源窗口计算；缩放级别变化时保存当前窗口中心对应的源图坐标，再计算新窗口的 pan，使内容不会因缩放突然向左或向右跳动。切文件重置，连续平移合并等待 16ms 帧级窗口。实际原生目标像素预算独立于 imageToText 的采样上限。

### 缓存分开记录准备数据与终端放置

图片准备缓存复用现有 LRU 和在飞合并模式，并额外限制并发解码/上传数量与队列长度；请求携带 `AbortSignal`，effect 清理会取消已过期的在飞请求，连续 pan/zoom 只保留最新请求。原生键加入渲染种类、像素预算（由终端单元格像素尺寸推导）和源窗口，保持 env 实例隔离。设置总字节上限以控制 PNG 载荷内存，准备失败（包括超限失败）同样缓存且取消不会被缓存为失败。原生与文字的失败分别记录，原生失败可以立即走文字准备。

终端放置状态按连接、图片版本和布局版本管理。普通无关帧在图片区域未被擦除时复用已放置资源，需要重绘时由工作进程重新放置，避免每帧重复上传。原生结果携带完整请求几何（路径、像素预算与取整后的源窗口）作为请求键，只有与当前请求匹配的结果才更新 frame version；原始 pan/zoom 浮点不进入键，边界夹紧或亚像素移动落到同一窗口时不会重复清帧；pan/zoom 时保留上一帧避免空白和高度塌缩，旧结果不会配上新 version。原生准备失败会按文件版本记忆，后续 zoom/pan 窗口不再重复上传，缓存清理后允许重试。刷新和缓存清理递增 generation，在飞结果失效时也释放对应终端资源。

## Risks / Trade-offs

- renderer 的 `onRender` 只提供同进程提交顺序点，不是终端硬件 flush 确认；因此图片写入仍必须复用同一 stdout 流并按顺序清理/放置。
- iTerm2 的清理语义依赖区域擦除。针对替换、面板移动和覆盖层验证旧区域恢复与新区域放置。
- 二进制载荷大于 ANSI 预览。按面板像素预算准备 PNG，复用图片资源，限制缓存总字节。
- 终端和复用器版本差异影响协议能力。对当前连接协商并验证透传，保留文字降级。
- Sixel 专用终端首轮仍显示半块预览。后续可增加编码与区域清理适配器。

## Migration Plan

1. 增加可选 CoreEnv 图片准备能力及对应远端传输，已有宿主可以继续走文字路径。
2. 在 CLI 的 in-process terminal buffer 提交回调之后写入原生图片，并连接 app 的统一能力选择。
3. 通过协议字节、缓存、输入与真实帧回归后，在成功协商的终端启用原生路径。
4. 回退时撤下原生 provider，使 workspace 自动使用现有文字路径。

## References

- Kitty graphics 的查询、传输、placement 与删除规则。[协议文档](https://sw.kovidgoyal.net/kitty/graphics-protocol/)
- iTerm2 inline images 的尺寸、分块与能力检测规则。[协议文档](https://iterm2.com/documentation-images.html)
