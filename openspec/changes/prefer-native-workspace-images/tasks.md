# Tasks

## 1. 图片准备与远端传输

- [x] 1.1 在 CoreEnv 增加可选图片准备契约并在 Node 复用现有 EXIF、区域夹紧和 sharp 解码逻辑输出 PNG，验证 PNG/JPEG/GIF/WebP、方向纠正、区域裁剪及损坏图片降级用例通过。
- [x] 1.2 在 server 图片路由及 client 增加对应数据传输，`/api/env/info` 返回 `imageToText` / `imageToPng` 能力标记，client 仅在能力存在时暴露成员；验证远端返回 PNG 数据、源尺寸和实际区域与本地一致，旧 server 或缺少能力时自动走文字路径且不上传整图。
- [x] 1.3 将新契约补入现有 CoreEnv API 文档并验证各宿主类型检查通过，可选成员缺失时既有调用可用。

## 2. 终端协议和帧提交

- [x] 2.1 实现 `CODENT_TERMINAL_IMAGES` 显式启用与已支持终端应用身份的联合校验，Ghostty/Kitty 直选 Kitty，iTerm2 通过 Feature Reporting 确认并由宿主过滤回复，超时后保留与 Kitty 对等的宽限消费窗口；验证默认关闭、显式关闭、未知身份、多路复用器、超时、半包已到、迟到完整响应、迟到响应与输入同 chunk、输入交织和 screen reader 降级场景。
- [x] 2.2 在 CLI 的 in-process `terminalBuffer` 下使用提交帧后的 `onRender` 回调与宿主图片 provider，同步旧图清理和新图放置；通过回归验证 stdout 写入顺序、快速连续帧的过期版本丢弃及默认/release 构建类型检查。
- [x] 2.3 实现 Kitty 分块上传、图片及 placement ID 定向替换清理，Kitty 放置按终端单元格像素尺寸同时约束并夹紧 `c`/`r` 不越过面板行列，并实现 iTerm2 inline 图片区域替换，验证协议字节、分块边界、尺寸、光标恢复与资源清理回归通过。
- [x] 2.4 在 CLI renderApp 注入终端图片 provider 并接入卸载、编辑器交接、重建连接和退出流程；原生图片默认关闭，只有显式 opt-in 与已支持终端应用身份同时通过时启用。验证资源释放、重新协商、输入恢复和默认文字降级，并补充终端能力文档。

## 3. Workspace 接入

- [x] 3.1 统一 FileContent、WorkspaceFileMode 和 WorkspaceImagePreview 的有效能力选择，验证原生优先、纯原生能力、准备失败降级、文字兼容及屏幕阅读器提示，并验证缩放按键与实际展示状态一致。
- [x] 3.2 扩展 imageViewRegion、imagePanStep 与几何状态以按渲染路径消费像素比例，通过几何与 surface 单元测试验证终端报告单元格尺寸（如每格 9×20）与缺失时 1:2 兜底（CLI 不主动查询单元格尺寸，未上报时走兜底）、文字半块每格 1×2、放大后字符网格填满可用列数、缩放保持当前源图中心、2 倍与 8 倍平移速度、边界夹紧和切文件重置场景。
- [x] 3.3 增加原生准备缓存及终端放置版本管理，验证宿主隔离、文件刷新、像素预算键、失败与超限结果缓存、取消不入负缓存、在飞合并、并发与排队上限、条目及字节上限、清理后晚到结果丢弃、pan/zoom 保留上一帧且完整请求几何进入 version。
- [ ] 3.4 接入图片布局与遮挡状态，扩展现有 render-smoke 验证切文件、连续文本重绘、终端 resize、面板移动、弹窗覆盖与恢复、切 diff 和关闭面板后图片区域正确且无残留。

## 4. 集成验收

- [x] 4.1 执行 pnpm typecheck、pnpm lint、pnpm --filter @codent/app test、pnpm --filter @codent/app validate:render-smoke，运行相关 Node/server 图片验证及默认和 release 构建，记录结果并通过修改文件的 LSP diagnostics 检查。
- [ ] 4.2 在真实 Kitty 和 iTerm2 终端验证本地与远端图片的清晰度、缩放、平移、刷新、弹窗和退出清理，再验证普通终端及 tmux 支持与失败路径，记录终端版本、协商结果及显示证据。
