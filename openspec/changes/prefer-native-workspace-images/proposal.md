# Proposal

## Why

Workspace 图片预览当前通过 sharp 解码、降采样，再使用 ANSI 半块字符显示。每个单元格仅提供 1×2 个采样像素，截图文字和细节的清晰度受到单元格网格限制，支持图片协议的终端可以直接呈现像素图片。

## What Changes

- 终端宿主协商原生图片能力，在已确认支持的连接上优先使用 Kitty graphics 或 iTerm2 inline images。
- 增加与终端帧提交同步的图片放置和清理机制，覆盖选中文件、缩放、平移、调整面板大小、弹窗遮挡、关闭面板和退出。
- 复用源图坐标、EXIF 纠正、面板预算及输入逻辑。原生路径按可用像素输出图片，文字路径继续提供兼容降级。
- 使用 CoreEnv 读取文件和生成可传输的图片数据，终端宿主管理协议编码与输出，支持远端 workspace。
- 协商失败、协议未知或原生渲染失败时自动选择现有文本预览。屏幕阅读器沿用可访问的文件提示。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `terminal-image-preview` 增加协议协商、原生图片优先、原生图片生命周期及缓存规则，调整预览入口与几何约束。

## Impact

涉及 `@codent/app` 的 WorkspaceImagePreview、FileContent、WorkspaceFileMode、图片缓存和几何工具，以及 `@codent/cli` 的终端生命周期。`CoreEnv`、Node 实现及 server/client 图片传输需要可选的二进制图片准备能力。发布宿主 `codent-cli` 复用 CLI 接入。首轮拟支持 Kitty 与 iTerm2，Sixel 单协议终端使用现有文字路径，后续可扩展适配器。
