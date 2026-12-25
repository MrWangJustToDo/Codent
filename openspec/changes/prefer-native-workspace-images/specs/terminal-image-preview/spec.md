# Spec Delta

## MODIFIED Requirements

### Requirement: 图片预览只作用于工作区面板的预览模式

工作区面板的文件预览 SHALL 在选中图片文件（`png` / `jpg` / `jpeg` / `gif` / `webp`）且存在有效预览能力时显示图片预览块。有效能力包括已确认支持的原生图片协议及图片准备能力，或宿主的 `imageToText`。两者同时可用时 SHALL 优先显示原生图片。agent 会话中的图片展示 MUST 保持变更前的行为（chip），diff 模式 MUST 保持现状。

#### Scenario: 面板选中图片
- **WHEN** 工作区面板处于 preview 模式且选中 `assets/logo.png`
- **AND** `env.imageToText` 存在
- **THEN** 预览面板显示图片预览（标题行保留文件名）
- **AND** 原生路径可用时显示像素图片，否则显示文本预览
- **AND** 不出现「Cannot preview · Binary file」提示

#### Scenario: 会话里的图片保持不变
- **WHEN** 一条用户消息带一张粘贴的图片
- **THEN** transcript 仍渲染 `[Image #n]` chip 与体积
- **AND** 不渲染像素预览

#### Scenario: 没有能力的宿主保持原提示
- **WHEN** `env.imageToText` 不存在且原生路径不可用
- **THEN** 选中图片文件仍显示原来的二进制提示
- **AND** 其它文件预览不受影响

#### Scenario: 非图片二进制不变
- **WHEN** 选中 `.zip` / `.pdf` / `.woff2`
- **THEN** 仍显示二进制提示，不尝试解码

#### Scenario: 原生预览独立于文本转换能力
- **WHEN** 已确认支持原生图片协议并存在图片准备能力
- **AND** `env.imageToText` 不存在
- **THEN** 图片仍以原生方式显示且预览栏接管缩放和平移按键

### Requirement: 预览尺寸受面板约束

预览的行数/列数 SHALL 由面板实际可用宽高决定，SHALL 使用整个可用区域按等比缩放显示。预览 MUST NOT 溢出面板、产生水平换行或触发预览滚动。文本采样网格的最终安全上限属于宿主的 `imageToText`（宽/高 200）。原生图片 SHALL 按面板像素预算准备，像素预算优先采用当前终端报告的单元格尺寸，缺失时采用宽高比 1:2 的估值，并以面板行列范围约束最终显示；Kitty 放置 SHALL 同时约束 columns 与 rows 不越界。

#### Scenario: 窄预览栏
- **WHEN** 预览栏宽度为 30 列、高度 12 行
- **THEN** 预览至多 30 列宽、11 行高（保留标题行）
- **AND** 文本路径每行是单个 `Text`，不自动 reflow 成两行
- **AND** 原生路径占用同样的可用行列区域

#### Scenario: 宽预览栏不被自己截断
- **WHEN** 预览栏宽 130 列、高 45 行
- **THEN** 预览可以使用超过 96 列 / 32 行的空间
- **AND** 内容按等比缩放填满可用区域

#### Scenario: 原生图片采用终端像素比例
- **WHEN** 终端报告每格宽 9 像素、高 20 像素
- **AND** 图片可用区域为 50 列、20 行
- **THEN** 原生图片适配 450×400 像素区域
- **AND** 图片保持源图比例

#### Scenario: 未报告单元格尺寸时使用 1:2 兜底
- **WHEN** 终端没有上报单元格像素尺寸
- **THEN** 原生图片按宽高比 1:2 估算像素预算与裁剪比例
- **AND** Kitty 放置尺寸被夹紧在面板列数与行数之内

## ADDED Requirements

### Requirement: 原生图片协议协商与降级

终端宿主 SHALL 默认采用保守的 `auto` 策略：仅在直连 Ghostty/Kitty、TTY 和屏幕阅读器状态允许时选择 Kitty graphics，不发送能力查询且保持 renderer 原生 stdin。SSH/mosh、tmux/screen/Zellij（含 TERM 线索）、身份未知、变量关闭或无效时 SHALL 使用可用文本预览。显式应用身份 SHALL 优先于残留 TERM / KITTY_WINDOW_ID。`CODENT_TERMINAL_IMAGES=on`、`1`、`true` SHALL 保留已支持终端的显式启用路径；iTerm2 仍需显式开启并通过 Feature Reporting 确认 inline images，能力无效时降级。屏幕阅读器 SHALL 使用已有的可访问文件提示。非 TTY SHALL 使用现有文本行为。

#### Scenario: 直连 Ghostty/Kitty 默认自动启用
- **WHEN** 当前为直连 Ghostty 或 Kitty，TTY 和屏幕阅读器状态允许，变量缺失、为空或为 `auto`
- **THEN** 有图片准备能力时预览使用 Kitty 原生图片
- **AND** 不发送能力查询，不包装 renderer stdin

#### Scenario: 自动模式拒绝不确定的连接
- **WHEN** `auto` 模式检测到 SSH/mosh、复用器身份、未知终端或 iTerm2
- **THEN** 预览继续使用现有文字图片路径
- **AND** 不发送图片能力查询或改变 renderer 输入流

#### Scenario: 显式启用且终端身份已通过校验
- **WHEN** `CODENT_TERMINAL_IMAGES=on` 且当前终端应用身份为 Ghostty 或 Kitty
- **AND** 图片准备能力可用
- **THEN** workspace 使用 Kitty 原生图片且不发能力查询

#### Scenario: 显式启用 iTerm2
- **WHEN** `CODENT_TERMINAL_IMAGES=on` 且当前终端应用身份为 iTerm2
- **AND** iTerm2 Feature Reporting 报告 inline images 可用且图片准备能力可用
- **THEN** workspace 使用 iTerm2 原生图片
- **AND** capability report 不进入用户输入

#### Scenario: 未知终端身份
- **WHEN** `CODENT_TERMINAL_IMAGES=on` 但当前终端应用身份不在支持列表中
- **THEN** 预览继续使用可用文字图片路径
- **AND** 宿主不发送能力查询

#### Scenario: 多路复用器身份不通过校验
- **WHEN** `TMUX`、`STY`、Zellij 标记或 `TERM` / `TERM_PROGRAM` 表明当前连接处于复用器中，即使环境变量启用且继承了已支持终端应用身份
- **THEN** 预览继续使用可用文字图片路径
- **AND** 宿主不发送能力查询

#### Scenario: 显式关闭原生图片
- **WHEN** `CODENT_TERMINAL_IMAGES=off` 且终端应用身份属于支持列表
- **THEN** 预览继续使用可用文字图片路径

#### Scenario: 协议响应和键盘输入交织
- **WHEN** 探测响应被拆分或与用户输入合并到同一个输入片段
- **THEN** 宿主消费匹配的协议响应，用户输入正常交给输入系统
- **AND** 探测超时后的宽限窗口内，已完成半包或在迟到响应中完整到达的匹配响应也被消费
- **AND** 迟到响应与用户输入在同一 chunk 时只移除协议响应

#### Scenario: 原生渲染失败
- **WHEN** 原生图片准备或显示发生可检测的失败
- **THEN** 当前预览自动降级到可用文本路径
- **AND** 同一失败不会导致每次重绘都重复探测和重试

#### Scenario: 屏幕阅读器和非交互输出
- **WHEN** 屏幕阅读器启用或输出为非 TTY
- **THEN** 宿主分别采用已有可访问提示或文本行为
- **AND** 不向该输出发送原生图片控制序列

### Requirement: 原生图片与终端帧同步

原生图片 SHALL 与终端帧按顺序提交，在可见预览区域内正确定位和裁剪，保持终端光标及滚动状态。切文件、面板移动或缩放、覆盖层出现、切模式、关闭面板、外部编辑器交接和退出时 SHALL 清理旧图。清理 SHALL 仅影响本预览拥有的图片或区域。过期的异步结果 SHALL 丢弃。普通重绘 SHALL 复用有效图像资源。

#### Scenario: 切换文件时旧结果晚到
- **WHEN** A 图片正在准备时用户选中 B，随后 A 的结果完成
- **THEN** 界面仅呈现 B 对应的内容，A 的结果不会重新放置

#### Scenario: 调整面板和重绘
- **WHEN** 用户改变终端或面板尺寸并发生连续文本帧更新
- **THEN** 图片跟随新布局且旧区域恢复，图片控制序列和帧字节保持提交顺序
- **AND** 无关帧不重复上传已有的有效图片

#### Scenario: 弹窗遮挡预览
- **WHEN** 弹窗覆盖图片预览区域
- **THEN** 图片被移除或裁剪至可见区域，弹窗内容完整可读
- **AND** 弹窗关闭后图片恢复显示

#### Scenario: 生成预览下方列表改变高度
- **WHEN** 长会话中生成预览已打开，命令输出或自动补全列表独立打开、切换、缩短或关闭
- **THEN** Kitty 宿主在每次文本帧提交后重新测量预览正文的屏幕坐标，图片保持在预览框内
- **AND** 不依赖 banner 自身 React 提交，不因列表变化重新解码图片
- **AND** 仅改变列表选中项而几何不变时不重复提交图片
- **AND** iTerm2 保留原有组件提交路径，直到提供可在文字绘制前清理旧区域的布局接入点

#### Scenario: renderer 延迟重建滚动历史
- **WHEN** Kitty 预览已放置，renderer 在 `onRender` 之外延迟清屏并重建滚动历史
- **THEN** 宿主在 renderer 输出之后恢复图片到当前预览框内，即使 app 的坐标和 revision 没变
- **AND** 原生图片写入不递归触发输出监听，旧挂载的排队回调和迟到写入错误不能影响新挂载
- **AND** 回归检查终端输出解析后的边框与图片锚点，而不只比较布局测量值

#### Scenario: 卸载后的旧帧与协商结果失效
- **WHEN** 交接编辑器或退出前撤销当前 renderer 的帧租约
- **THEN** 后续到达的旧 onRender 不发送光标或图片序列，不发起协商
- **AND** 旧协商和 stdout 异步回调不修改恢复后新挂载的图片状态

#### Scenario: 面板关闭及宿主交接
- **WHEN** 用户切换到 diff 模式、关闭面板、进入外部编辑器或退出应用
- **THEN** 本预览的图片被清理，相关终端资源释放且光标状态正确
- **AND** 其它图片资源不受清理影响

### Requirement: 原生图片准备与源图几何

宿主 SHALL 提供可选的原生图片准备能力，将原始文件字节及源矩形、目标像素预算转换为标准图像数据，并回报 EXIF 纠正后的源尺寸及实际源矩形。远端 workspace SHALL 能通过同一契约提供图像数据。本地终端宿主 SHALL 根据协商能力生成协议序列。原生缩放和平移 SHALL 复用既有源坐标、边界夹紧、切文件重置及按可视窗口比例平移的交互规则。

#### Scenario: 带方向信息的照片
- **WHEN** 准备带 EXIF 方向信息的照片及其局部区域
- **THEN** 显示方向、回报源尺寸和局部矩形均处于方向纠正后的原图坐标系

#### Scenario: 远端 workspace 图片
- **WHEN** 文件由远端 workspace 提供而本地终端支持原生协议
- **THEN** 通过宿主文件和图片准备能力取得图像数据，再由本地终端原生显示
- **AND** 远端返回的任意控制序列不会直接写入终端

#### Scenario: 原生缩放与平移
- **WHEN** 用户放大图片后连续按方向键，再按 `0`
- **THEN** 图片按可视窗口比例平移且窗口位于源图边界内，随后恢复整图适配
- **AND** 在 2 倍和 8 倍下的每次平移屏幕距离基本相同
- **AND** 新窗口结果就绪前保留上一帧且不塌缩高度，旧结果不会被标上新请求版本

### Requirement: 远端图片能力探测与降级

远端 client SHALL 通过能力探测（如 `/api/env/info`）决定是否暴露 `imageToText` 与 `imageToPng`。旧服务端未返回能力标记或服务端缺少解码器时，client SHALL 省略对应能力，界面保持二进制占位且不发起文件上传。远端图片准备 SHALL 支持取消信号，取消的请求不得被缓存为失败。

#### Scenario: 旧服务端或无解码器降级
- **WHEN** 远端服务端未返回图片能力标记，或标记表明缺少 `imageToText` / `imageToPng`
- **THEN** 对应能力在远端 CoreEnv 上不存在
- **AND** 工作区预览保持原有二进制占位，不读取或上传整张图片

### Requirement: 原生图片缓存和失效

原生图片准备结果 SHALL 按宿主实例、文件身份、渲染种类、像素预算及源窗口缓存，设置条目及总字节上限，限制并发准备数量与排队上限，并合并相同在飞请求。准备失败（包括超限结果）SHALL 缓存并允许文字路径独立降级，取消的请求 MUST NOT 被缓存为失败。文件刷新和缓存清理 SHALL 使对应数据和终端资源失效，清理前启动的任务 SHALL 无法恢复已失效内容。

#### Scenario: 缓存按模式隔离
- **WHEN** 同一文件的原生图片准备失败且文本准备成功
- **THEN** 后续重绘复用对应失败和成功结果，继续显示文本图片

#### Scenario: 文件更新与刷新
- **WHEN** 文件 size 或 mtime 改变，或用户显式刷新图片预览
- **THEN** 重新准备图片并替换旧终端资源

#### Scenario: 清理在飞任务
- **WHEN** 清空缓存后此前的图片准备任务完成
- **THEN** 该结果不会写回缓存或重新放置到终端

#### Scenario: 多宿主隔离及容量限制
- **WHEN** 浏览不同宿主上路径相同的图片或连续浏览大量图片
- **THEN** 不同宿主结果分别缓存，缓存维持条目与字节上限并释放淘汰资源

#### Scenario: 超限结果与取消
- **WHEN** 原生准备返回超出字节上限的 PNG，或调用方取消在飞请求
- **THEN** 超限结果以失败形式缓存，后续重绘不重复准备
- **AND** 取消的请求立即返回且不写入失败缓存，也不占用后续并发槽位
