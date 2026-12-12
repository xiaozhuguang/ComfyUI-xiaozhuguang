## v25.0.0 (2026-10-18)

### 新增与优化

- 集成 VNCCS Pose Studio 图片姿态编辑器及所需前后端资源，完善人物分组、轨迹球旋转、轴面拾取与截图投影，补充第三方来源和许可证说明。
- 增强图片加载器的姿态编辑与确认流程，优化批量图片读取和媒体库交互。
- 优化 DaVinci Resolve 音视频加载及桥接流程。
- 新增工作流草稿存储控制，优化工作流管理、配置备份、主题面板、提示词和文本框交互。
- 补充姿态编辑、图片确认和草稿存储回归测试。
- 修复子图编组切换、保存及展开时的图层隔离；修复图片缓存内存限制、旧请求回写和视频追踪补全关节的置信度恢复。
- 补齐 Pose Studio / SAM 3D Body 依赖，并同步 Registry 依赖声明。

### 验证

- 19 个前端测试脚本通过（含子图编组 18 个用例和浏览器草稿存储测试）；303 个 Python 文件语法检查通过。

### 发布

- `pyproject.toml` / `extension.json` 版本统一提升至 `25.0.0`，推送 `v25.0.0` 标签触发 GitHub Release 和 Comfy Registry 发布。

## v24.0.0 (2026-10-09)

### 新增与优化

- 姿态编辑器新增关节轨道视频补全：基于 CPU 光流在手工关键帧之间自动追踪单个关节（单次最多 600 帧），补全区间的端点必须为手工关键帧，支持 `joint` / `set_joint` 两种轨道类型，并提供逐帧失败提示。
- 姿态编辑器新增帧缓存与追踪结果合并，已手工调整的关键帧不会被覆盖（pose-frame-cache.js、video-tracking.js）。
- 姿态编辑器、视频编辑器前端整体增强：编辑器交互、样式、视频同步预览优化（editor.js / editor.css / editor.html / pose-core.js）。
- 姿态核心与路由增强（nodes.py / pose_core.py / routes.py），新增追踪接口请求校验与中文错误提示。
- 新增测试：`tests/test_pose_buffers.mjs`、`tests/test_pose_video_tracking.mjs`、`_xzg_pose/tests/test_video_tracking.py`。
- 若干节点 UI 与快捷键细节优化（node_favorites、big_display、group、shortcuts、slider、theme 等）。
- 中英文节点描述（locales/nodeDefs.json）同步更新。

### 发布

- `pyproject.toml` / `extension.json` 版本提升至 `24.0.0`；推送 `v24.0.0` 标签触发 GitHub Release 和 Comfy Registry 发布。
## v23.0.8 (2026-10-08)

### 新增与优化

- 快捷键配置弹窗新增“一键推荐快捷键”按钮，主动填入原来的推荐键位，点击保存后生效。
- 首次安装不自动绑定小珠光自定义快捷键，避免 `R` 等按键抢占用户已有功能；升级新增动作保持未设置，已有配置和旧遮罩动作的键位迁移继续保留。
- 提示词细分项新增缩略图上传与悬停预览：在预设管理器中通过「编辑内容」的「缩略图上传」设置或更换悬浮预览图，节点「提示词细分」下拉项与管理器细分项均可悬停预览；上传时服务器生成最长边 1024 px 的 WebP 缩略图，保存在 `user/xiaozhuguang/text_box_previews/`，随 ZIP 备份与恢复。
- 优化 ATBC 遮罩裁剪：平滑裁剪保持以遮罩为中心，避免插值尾部噪声把遮罩包围盒扩大为整图，从而规避 auto 启动旁路与 `Box_grow_factor` 失效。
- 更新主题图标资源。

### 发布

- `pyproject.toml` / `extension.json` 版本提升至 `23.0.8`；推送 `v23.0.8` 标签触发 GitHub Release 和 Comfy Registry 发布。

## v23.0.7 (2026-10-07)

### 新增与优化

- GPU/CPU 监测胶囊启动时显示 GitHub 项目地址片头；品牌文案淡出后，监测信息渐入并在胶囊整体扫光一次。

### 发布

- `pyproject.toml` / `extension.json` 版本提升至 `23.0.7`；推送 `v23.0.7` 标签触发 GitHub Release 和 Comfy Registry 发布。

---

## v23.0.5 (2026-10-07)

### 修复

- 系统监控显存总量以 GB 显示时，已用显存低于 1 GB 也使用 GB 小数显示，避免单位混排和过长文本。

### 发布

- `pyproject.toml` / `extension.json` 版本提升至 `23.0.5`；推送 `v23.0.5` 标签触发 GitHub Release 和 Comfy Registry 发布。

---

## v23.0.4 (2026-10-07)

### 修复

- 修复清除自定义快捷键后，ComfyUI 重启时默认快捷键被自动补回的问题；清除状态会持久保存到后端。

### 发布

- `pyproject.toml` / `extension.json` 版本提升至 `23.0.4`；推送 `v23.0.4` 标签触发 GitHub Release 和 Comfy Registry 发布。

---

## v22.0.9 (2026-10-04)

### 新增与优化

- 空白画布双击恢复 ComfyUI 官方节点搜索；收藏管理入口移到官方搜索框，点击后关闭搜索并打开「小珠光节点收藏管理」。
- 收藏管理入口和面板标题更新为环绕星标 SVG 图标，并统一悬浮球各项指标的数值字高，按实际字宽适配显示。
- 扩大 CPU/GPU 监控胶囊的双击判定区域，点击指标数值、标签或胶囊空白均可切换对应悬浮球指标。

### 发布

- `pyproject.toml` / `extension.json` 版本提升至 `22.0.9`；推送 `v22.0.9` 标签触发 GitHub Release 和 Comfy Registry 发布。

---

## v22.0.3 (2026-10-03)

### 新增与优化

- 图像保存、图像保存-化神级新增右键复制图片到剪贴板，优先从原始像素编码全分辨率 PNG，不使用缩小预览图。
- 图像对比、图像对比-化神级新增复制当前 A/B 原图；交换 AB 和批次选择后，复制对应的当前图片。
- 图像对比预览区右键仅显示复制 A/B 图片菜单；标题栏及控件区域保留原有菜单，预览区左键拖动保持可用。
- 复制操作静默执行，不显示进度、成功或失败弹窗；失败信息仅记录到浏览器控制台。
- 本机 Windows 的透明图可通过原生剪贴板写入 PNG 和带 Alpha 的位图；其他环境使用浏览器图片剪贴板。

- 系统监控新增节点执行区间记录，工作流结束后继续采样 2 秒资源释放过程且不计入运行时长；优化历史记录归属和胶囊悬浮拖动、吸附及位置记忆。
- Qwen Image 2.1 编码节点在正常结束或异常退出时释放 CLIP、实际参与编码的 VAE 模型及缓存。

### 升级说明

- 更新后需要重启 ComfyUI、刷新页面并重新执行图像对比节点，建立全分辨率原图缓存。
- Photoshop 对外部剪贴板透明通道的兼容情况依版本而异；透明图需可靠保留 Alpha 时，请保存 PNG 后打开或置入。
- `pyproject.toml` / `extension.json` 版本提升至 `22.0.3`；`v22.0.3` 标签触发 GitHub Release 与 Comfy Registry 发布。

### 验证

- 图片复制、原图缓存、A/B 交换、批次选择、菜单区域拦截、静默复制与 Windows Alpha 格式回归测试。
- 修改过的 Python / JavaScript 文件语法检查。

---

## v22.0.0 (2026-10-02)

### 新增与优化

- **图像、视频与音频媒体库**：视频加载器、音频加载器「化神级」新增独立媒体库，支持上传、搜索、文件夹管理、排序、收藏与载入；媒体原文件、分类和排序保存到 ComfyUI 用户目录，适用于云端部署及同一用户跨浏览器使用。
- **ZIP 一键备份与还原**：统一配置备份改用 ZIP，直接打包媒体原文件，避免 Base64 转码与体积膨胀；图像、视频、音频可分别选择导入，保留旧 JSON 备份导入支持。恢复前验证文件，写入失败时回滚。
- **媒体库界面**：视频与音频使用新的媒体库图标，收藏保留星形图标；音频采用窄长横条预览，增加文件名显示空间。焦点边框改为贴合控件的浅灰色，修复悬浮按钮遮挡媒体库和上传后空状态残留。
- **加载与保存收藏按钮**：视频加载器媒体库和收藏按钮位于预览区左上角，音频加载器位于左下角；视频保存「化神级」收藏位于左上角，音频保存「化神级」位于左下角避开时间码，支持收藏默认输出及自定义目录中的原文件。
- **音视频与达芬奇交互**：增加随插件分发的备用音视频，优化达芬奇切页渲染、导出文件命名、重复导入和轨道放置，支持按需导入音轨。
- **其他界面优化**：节点收藏和工作流删除改用插件确认框；调整系统监控菜单、曲线窗口尺寸与动画；图像加载器中文显示名统一为「小珠光图像加载器-化神级」。

### 升级说明

- 普通「小珠光文本框」改为仅输出 `text` 原文；数字转中文双输出由「小珠光文本框-化神级」保留。旧工作流使用普通版第二输出时，请改用化神级并重新连接。
- 更新后重启 ComfyUI 并刷新浏览器。媒体库持久化依赖 ComfyUI 用户目录；云端部署请将该目录挂载到持久存储。
- `pyproject.toml` / `extension.json` 版本提升至 `22.0.0`；`v22.0.0` 标签触发 GitHub Release 与 Comfy Registry 发布。

### 验证

- 媒体库 ZIP、原文件恢复、分类隔离、路径校验和失败回滚回归测试。
- 配置导入导出与悬浮按钮位置回归测试；修改过的 Python / JavaScript 文件语法检查。

---

## v21.0.0 (2026-10-01)

### 新增与优化

- **小珠光系统监控曲线面板优化**（`web/xzg_monitor.js`）：
  - 「清除历史记录」按钮常驻显示在工作流名称右侧，无需展开下拉弹窗即可一键清理；
  - 曲线观察界面右上角新增红色大号关闭按钮（点击热区放大 2 倍，与标题栏对齐）；分割手柄两侧留出间隙避免误触；
  - 独立窗口模式切换右侧曲线类型列表时，左上角标题联动更新；
  - 悬浮球右键直接弹出当前指标的曲线观察窗口（不再弹出设置面板）；
  - 悬浮球内存/显存数值省略单位字母 G（如 `7.8`），字号自动加大；
  - 胶囊模式 LCD 数字时钟整体缩小 3px。

### 变更

- `pyproject.toml` / `extension.json` 版本提升至 `21.0.0`；推送 `v21.0.0` 标签自动创建 GitHub Release 并发布到 Comfy Registry。

---

## v20.0.0 (2026-09-26)

### 新增与优化

- **提示词节点重构并拆分**（`nodes/xzg_h3_prompt.py` + `web/xzg_h3_prompt.js`）：
  - 拆分为两个独立节点：「小珠光提示词」（不含自定义 Skill）与「小珠光提示词-化神级」（含 Skill 预设管理：编辑、导入 TXT/MD、全局云端持久化及配置备份恢复）；
  - 统一支持 MiniMax-H3 / Qwen-Image-2.1 / 通用 Skill 等提示词类型，支持中英文独立输出；自定义 Skill 预设从 ComfyUI 用户目录全局读取，不再依赖工作流节点数据。
- **图像对比-化神级**（`web/xzg_image_compare.js` + `web/xzg_image_loader.js`）：
  - 化神级对比新增棋盘格、红底、蓝底与自定义透明背景四种检视模式；
  - 图片加载器增强并更名为「小珠光图片加载器-化神级」，支持批量追加、覆盖、拖入/粘贴等多入口。
- **uiltnode 徽章隐藏**（新增 `web/xzg_uiltnode_badge.js`）：隐藏加密工作流包装器的来源名称徽章，已接入 `extension.json` 前端资源。
- **达芬奇桥接增强**（`nodes/xzg_davinci_bridge.py` + `web/xzg_video_*_davinci.js`）：播放头时间码捕获/恢复、渲染导出（内置 YouTube-1080p 预设回退）、音频渲染、时间线源匹配等逻辑完善。
- **音频加载/保存节点优化**（`nodes/xzg_audio_loader_davinci.py` / `xzg_audio_save.py` / `xzg_audio_save_lite.py` + 对应前端）。

### 变更

- `pyproject.toml` / `extension.json` 版本提升至 `20.0.0`；推送 `v20.0.0` 标签自动创建 GitHub Release 并发布到 Comfy Registry。

---

## v19.0.0 (2026-09-23)

### 新增与优化

- **小珠光 QWEN 提示词**（`nodes/xzg_h3_prompt.py`）
  - 新增英文提示词、中文提示词两个独立输出端口；支持仅英文、仅中文与中英双语三种输出模式
  - 中英双语模式先生成英文提示词，再将其精确翻译为中文，保证字段、时间点、标签、数字与约束一致
  - Qwen-Image-2.1 不再把画幅比例交给提示词推理；强化人物/物体与环境的空间关系、环境光、投影、反射光、漫反射与材质反光描述

- **小珠光图像加载器**（`web/xzg_image_loader.js`）
  - 多图缩略图右键菜单新增追加图片、替换图片、清除其它；空白区域右键也可直接追加图片
  - 新增图片统一追加到列表末尾，覆盖上传、双击、拖入、粘贴与文件列表选择等入口

- **小珠光图像对比**（`web/xzg_image_compare.js`）
  - 预览区域支持拖动节点；顶部功能按钮与批次标签仍保持可点击

### 变更

- `pyproject.toml` / `extension.json` 版本提升至 `19.0.0`，推送 `v19.0.0` 标签触发 GitHub Release 与 Comfy Registry 发布

---

## v18.0.7 (2026-09-22)

### 优化

- **小珠光视频对比（同步预览）高码率优化**（`web/xzg_video_sync_preview.js` + `web/xzg_video_player.js` + `nodes/xzg_video_loader.py`）
  - 双路/多路对比按数量限制预览解码尺寸（1440p / 1080p / 720p）并缩减至合适的预读帧数，降低高码率原片并发解码压力
  - 高于 10 Mbps 的视频自动生成可复用 H.264/AAC 对比代理（视频 9.5 Mbps + 音频 128 kbps），原视频和节点输出不受影响
  - 增加播放缓冲状态提示；同步校准改为持续明显漂移才 seek，避免短暂掉帧反复抢占解码器
  - 关闭对比窗口主动清理 Canvas、帧缓存和迟到完成的独占解码器，避免内存残留
  - 新增「带鱼屏」布局：双路竖屏视频可居中紧邻显示，避免超宽屏左右间距过大

### 变更

- `pyproject.toml` / `extension.json` 版本提升至 `18.0.7`，推送 `v18.0.7` 标签触发 GitHub Release 与 Comfy Registry 发布

---

## v17.0.0 (2026-09-19)

### 新增

- **「小珠光视频保存-化神级」自定义输出目录**（`nodes/xzg_video_combine.py` + `nodes/xzg_video_save_davinci.py` + `web/xzg_video_combine.js` + `web/xzg_video_save_davinci.js`）
  - 预览区新增第三个悬浮按钮「⚙ 输出设置」（与「导出到达芬奇 / 发送到快剪」同款悬浮文字按钮），点击弹出设置弹窗，交互与「小珠光图像保存-自定义输出」同一套约定
  - 弹窗内：「默认输出」开关（默认开，保持旧行为）+「输出目录」输入框 +「浏览…」目录选择器（复用图像节点同款文件夹浏览器）+ 模板变量提示
  - base_dir 支持：绝对路径直接使用（如 `D:\素材\达芬奇`）/ 相对路径拼到 ComfyUI output/ 下 / `{date}` `{time}` `{datetime}` `{workflow}` `{node_id}` `{format}` 模板变量；路径非法字符自动替换为 `_`（保留盘符与分隔符）
  - 自定义绝对路径输出：文件在 output/ 之外，/view 无法服务 → 保存时注册会话级预览令牌，前端经新路由 `/xzg/davinci/view-abs` 拉流预览（支持 Range，令牌守卫不开放任意文件读取）；ComfyUI 重启后令牌失效，需重新运行节点
  - 达芬奇导入（手动「导出到达芬奇」按钮与「自动导出到达芬奇」开关）均支持自定义路径：绝对路径走令牌解析，相对路径并入 subfolder 后按 output 解析，`_resolve_abs_path` 优先采用保存时写入的 abs_path
  - 「发送到快剪」对绝对路径输出给出明确提示（快剪媒体库仅支持 ComfyUI 目录内文件）；旧工作流参数按位置恢复不受影响（新参数追加在 required 末尾，前端隐藏 widget 仍参与序列化）
- **小珠光视频批处理合并节点（缓冲式过渡节点）**（`nodes/xzg_video_batch_loader.py` + `web/xzg_video_batch.js`）
  - 逐段运行（执行合并=关）：接收上游图像/音频，把当前段流式编码为无音轨视频 + PCM WAV 缓冲到 `input/xzg_batch_buffer/`（ffmpeg 逐帧写 stdin，内存≈单段常数），输入原样直通下游
  - 最终合并（执行合并=开）：concat 分段视频（流复制）→ 解码为帧张量；音频用分段 WAV 样本级拼接，段间无 priming 空隙、按帧数/帧率精确对齐；输出图像/音频供「视频保存」产出完整视频
  - 新增后端路由 `/xzg_video_batch_concat`、`/xzg_video_batch_buffer_reset`、`/xzg_video_batch_buffer_list`，`concat_video_files` 先流复制、编码不一致时自动转码重编（libx264+aac）

- **「小珠光视频加载-化神级」场景逐段批处理**（`nodes/xzg_video_loader.*` + `xzg_video_loader_davinci.*` + `web/xzg_video_batch.js`）
  - 新增「片段起点/片段终点」参数（0 值默认起点 0 / 终点=片尾），`ffmpeg_frame_generator` 支持片段窗口解码，`source_frame_count` 按全片计保证播放条分母不变
  - 前端注入「🎬 场景逐段批处理」按钮：复用快剪场景探测接口取切点 → 相邻切点分片 → 逐片改写起点/终点并只执行该分支（hook queuePrompt 过滤）→ 配合合并节点逐段缓冲、最后置位「执行合并」跑一次；无合并节点时走 `/xzg_video_batch_concat` 回退拼接
  - 批处理运行时红蓝杠按片段在全片时间线的位置定位（`segment_start/segment_end` 换算），支持 `_xzgResetLoaderPreview` 供编排器运行结束后恢复原始预览

### 优化

- **视频加载器：外部连线守卫**（`web/xzg_video_loader.js`）
  - 跳过帧数/帧数上限、自定义宽/高任一来自外部连线时，未运行工作流前不按连线值驱动红蓝杠/预览比例（未执行前读到的只是上游控件默认值），运行后由 onExecuted 的后端权威 video_info 更新
- **视频水印检测：手工跟踪关键帧持久化**（`_xzg_manual_mask_tracking/manual_mask_tracking.py` + `web/xzg_points_editor.js`）
  - 切换样本帧或载入新视频不再清空手工跟踪关键帧画框，后端不再按视频切换作废采样帧号映射；关键帧框与 sample_idx 保留，换视频后仍按上次画框生成遮罩

### 变更

- pyproject.toml / extension.json 版本提升至 17.0.0（大版本），触发 Comfy Registry 发布

---

## v15.0.15 (2026-09-11)

### 变更

- **小珠光图像保存 / 图像保存-化神级：右键保存行为统一为保存模式逻辑**（`__init__.py` + `nodes/xzg_image_save.py` + `nodes/xzg_image_save_custom.py` + `web/xzg_image_save.js` + `web/xzg_save_utils.js`）
  - 懒编码路由 `/xzg_save_real` 支持 format(png/jpg)+quality，预览模式与保存模式右键下载完全一致（PNG 全分辨率无损 / JPG 全分辨率），唯一区别为是否落盘
  - 画布预览 JPG 质量固定 80；磁盘保存与右键 JPG 质量统一 90；reduce_lag 仅控制预览降采样上限（3840/6400px）
  - 预览降采样改用 PIL Lanczos（替代 torch bicubic），并移除 PIL fromarray mode 参数（兼容 Pillow 13）
  - 预览模式下 JPG/PNG 开关可切换，作为右键保存格式选择器（含 alpha 通道时仍强制 PNG）

### 优化

- **系统侧边栏：云恢复不再自动刷新页面**（`web/xzg_comfy_sidebar.js`）
  - 打开页面/切换工作流不被强制重载打断；页面关闭/刷新前 sendBeacon 同步推送最后一次拖动的宽度，下次打开恢复最新值

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.15

---

## v15.0.14 (2026-09-10)

### 变更

- **小珠光帧优化节点：移除后补帧 / 首帧 / 尾帧输出端**（`nodes/xzg_duplicate_first_frame.py`）
  - 仅移除输出端口，内部补帧计算不变（前补帧公式、多参补帧尾补到 73 帧逻辑原样保留）
- **小珠光帧提取节点：移除后补帧输入口及相关功能，新增「原始帧数」输入口**（`nodes/xzg_frame_extract.py`）
  - 前补帧 N：裁剪掉最前面的 N 张图像
  - 原始帧数 M：踢掉前补帧后，从第 N+1 张起获取 M 张图像（超出末尾自动钳制；默认 99999 时等价于踢掉前补帧后全部保留）
  - 端口顺序：原始帧数置于前补帧上方

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.14

---

## v15.0.7 (2026-09-08)

### 修复

- **依赖清单补充 pycryptodome，修复插件因缺少该依赖无法导入**（`requirements.txt` + `pyproject.toml`）
  - 内置工具组件 `_xzg_tool/__init__.py` 初始化块在导入期即加载 `Crypto.Cipher.AES` / `Crypto.Util.Padding`（由 pycryptodome 提供）
  - 缺失时插件整体加载失败（ModuleNotFoundError），安装 pycryptodome 后恢复正常
  - requirements.txt 必需依赖段与 pyproject.toml dependencies 同步补充 pycryptodome

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.7

---

## v15.0.6 (2026-09-07)

### 优化

- **工作流管理器：只读工作流名称不再变暗**（`web/xzg_workflows.js`）
  - 切换只读后，工作流名称保持原色，不再变灰、不再降低透明度
  - 只读标识保留：🔒 只读金色标签 + 左侧图标金色，辨识依旧清晰

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.6

---

## v15.0.5 (2026-09-06)

### 修复

- **小珠光图片加载器：裁剪区域与图片名称绑定保存，修复切换图片时旧裁剪被错误应用的 bug**（`web/xzg_image_loader.js` + `nodes/xzg_image_loader.py`）
  - crop_data widget 从纯数组 `[x,y,w,h]` 改为映射格式 `{"图片名": [x,y,w,h], ...}`
  - 前端新增 `_cropByImage` 映射，每张图独立维护裁剪区域
  - 切换图片时从映射中加载对应图片的裁剪区域，图片没变时裁剪不丢失
  - 切换回之前裁剪过的图片时，裁剪区域自动恢复
  - 后端 `_parse_crop_data()` 支持映射格式，按当前图片名提取裁剪区域
  - 完全兼容旧格式（纯数组），旧工作流无需迁移
  - `_commitCropToWidget()` 提交后标记 graph dirty，确保切换工作流时最新值被序列化

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.5

---

## v15.0.4 (2026-09-06)

### 新增

- **工作流管理器：右键切换工作流只读属性**（`web/xzg_workflows.js` + `workflows.py`）
  - 右键菜单新增「🔒 切换只读」项，点击即时切换
  - 只读工作流列表显示：名称变灰、左侧图标变金色、meta 行显示「🔒 只读」金色标签
  - 只读保护：禁止删除、禁止重命名、禁止移动分类，操作时弹出提示
  - 不影响：打开/加载工作流、使用频率计数、搜索排序
- **工作流文件系统只读属性**（`workflows.py`）
  - 切换只读后同步设置 .json 文件的操作系统只读属性
  - Windows 用 SetFileAttributesW 设置 FILE_ATTRIBUTE_READONLY，Linux/Mac 用 chmod -w
  - 文件只读后 ComfyUI 按 Ctrl+S 覆盖保存会失败，从根本上防止误覆盖
  - 新增 POST /xzg/workflows/set-readonly API
  - 删除/重命名/移动工作流时后端自动先解除只读属性，确保操作成功
  - 元数据 readOnly 字段随本地/云端持久化

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.4

---

## v15.0.3 (2026-09-06)

### 优化

- **小珠光视频保存节点：MP4 编码质量提升，消除块状马赛克伪影**(`nodes/xzg_video_combine.py` + `web/xzg_video_combine.js`)
  - 默认 CRF 从 19 降至 16（越低画质越好）
  - 新增 `-preset slow`：更慢的压缩速度换更高压缩效率
  - 新增 `-tune film`：优化胶片/视频内容的压缩策略
  - 新增 `-aq-mode 3`：自适应量化，减少平坦区域块效应
  - 前端 CRF 注释文字同步更新为默认 16
- **小珠光视频加载器：scale 缩放滤镜默认从 bicubic 改为 lanczos**(`nodes/xzg_video_loader.py`)
  - 8 处尺寸缩放滤镜全部添加 `:flags=lanczos`
  - 缩小时抗混叠能力更强、高频细节保留更好
  - 覆盖帧提取与预览转码两条路径、三种 fit 模式（crop/fill/letterbox）

### 变更

- pyproject.toml / extension.json 版本提升至 15.0.3

---

## v14.1.3 (2026-09-03)

### 新增

- **小珠光系统监控悬浮窗**（`nodes/xzg_monitor.py` + `web/xzg_monitor.js`）
  - 提供 `/xzg/system_monitor_stats` 接口，实时返回 GPU / CPU / 内存状态
  - 前端自动加载可拖拽悬浮窗，每秒轮询展示
- **新增若干节点工具与组合辅助功能**（`web/xzg_node_tools.js`、`web/xzg_compose_core.js`、`web/xzg_compose_tool.js`、`web/xzg_device_code.js`、`_xzg_tool/`）
- **主题面板增强**（`web/xzg_theme.js`、`web/xzg_theme_panel.js`）
- **修复**：节点收藏面板细节调整（`web/node_favorites.js`），更新依赖声明（`requirements.txt`）

### 变更

- pyproject.toml / extension.json 版本提升至 14.1.3

---

## v14.1.2 (2026-09-02)


### 变更

- **GitHub Actions 发布流程：升级 action 版本，消除 Node.js 20 弃用警告**（`.github/workflows/publish_action.yml`）
  - `actions/checkout@v4` → `v5`（release / publish-node 两处）
  - `softprops/action-gh-release@v2` → `v3.0.3`
  - 说明：`actions/setup-python@v5` 警告来自 Comfy 官方 `Comfy-Org/publish-node-action` 第三方 action 内部，无法在本仓库修改消除

### 变更

- pyproject.toml / extension.json 版本提升至 14.1.2

---

## v14.1.1 (2026-09-02)

### 修复

- **小珠光箭头：新打开工作流"先绘制错误位置/大小内容、节点出现后再绘制正确"**（`web/xzg_arrow_tool.js`）
  - 根因：延迟期强制隐藏标志（`_newOpenHoldHide`）设置过晚，transformTracker 的 150ms 渐入在 configure 完成前触发、把 opacity 设回 1，onDrawBackground 用尚未适配的 transform 先绘制出错误位置/大小的内容
  - 修复：loadGraphData 加载开始即置位延迟期隐藏标志，从源头拦截 150ms 提前渐入；onDrawBackground 在延迟期不绘制箭头，画布节点 / 视图稳定后一次性绘制正确内容，杜绝"先错后对"

### 变更

- pyproject.toml / extension.json 版本提升至 14.1.1

---

## v14.1.0 (2026-09-02)

### 新增

- **BrushNet 复刻节点：`CutForInpaint` / `BlendInpaint`**（`nodes/xzg_brushnet_inpaint.py`）
  - 完全复刻自 [ComfyUI-BrushNet](https://github.com/nullquant/ComfyUI-BrushNet)（MIT License），算法逐字一致，仅依赖 torch / torchvision（本插件已有）
  - `CutForInpaint`：以 mask 区域为中心裁剪出指定 width×height 画布窗口，输出 IMAGE + MASK + VECTOR（origin 裁剪坐标）
  - `BlendInpaint`：把 inpaint 结果按高斯模糊后的 mask 软融合回原图；可选 `origin` 输入时按裁剪坐标原位贴回（与 CutForInpaint 配对使用）
  - 典型流程：`CutForInpaint` 裁出画布 → 局部采样 → `BlendInpaint` 融合回原图

### 变更

- pyproject.toml / extension.json 版本提升至 14.1.0

---

## v14.0.11 (2026-09-02)

### 修复

- **小珠光箭头（`web/xzg_arrow_tool.js`）：新工作流串台 / 关闭残留 / 已保存丢失 / 显示时机** 系列回归修复
  - 新建工作流偶发出现上一工作流图形（画圆 → 新建 Unsaved Workflow (2)/(3) 概率串台）：configure 阶段立即提交切换 + 清除临时缓存，杜绝前端 `rootGraph.serialize()` 把残留旧图形写进新工作流
  - 关闭未保存工作流后新建同名 tab 旧箭头重现：关闭 / 删除工作流时同步清理插件内存缓存与 localStorage 备份，新建同名工作流不再从备份恢复旧图形
  - 已保存工作流重开绘图丢失：关闭仅清临时、保存保留、重开按需恢复备份，绘图内容完整保留在工作流里
  - 绘图显示时机：切换 tab 快速显示；**新打开工作流延迟 3 秒**等画布节点 / 视图完全加载稳定后再显示绘图，杜绝"先以错误大小显示、随后随画布缩放"

### 变更

- pyproject.toml / extension.json 版本提升至 14.0.11

---

## v14.0.10 (2026-09-01)

### 修复

- **快捷键 D / F 裸键在输入框内被拦截，导致无法输入 D / F**（`web/xzg_shortcuts.js`）
  - 修复前：只要匹配到已配置快捷键（含 D、F 裸键）就无条件 `preventDefault()`，输入框内打字也被拦截，D / F 打不进去
  - 修复后：输入框 / 文本域 / 可编辑元素内的裸键（无任何修饰键）完全放行，正常输入字符；带修饰键的组合（如 Ctrl+D）仍阻止浏览器默认行为（防误触收藏框）但不触发动作；画布上快捷键行为不变

### 变更

- pyproject.toml / extension.json 版本提升至 14.0.10

---

## v14.0.7 (2026-09-01)

### 修复

- **视频加载器 4K 高清预览偶发丢失 / 回退「双击上传视频」空态**（`web/xzg_video_loader.js`、`web/xzg_video_player.js`、`web/xzg_frame_decoder.js`）
  - 执行后不再把已加载的预览重置回原视频（`_applyLoadRange` 替代 `_syncLoadRange`），消除预览闪烁 / 丢失
  - 预览解码优先全分辨率（覆盖 4K，消除降采样锯齿），解码失败自动降级重试
  - 高分辨率解码按内存预算动态收紧帧缓存上限，防止 4K 预览撑爆浏览器内存
  - 解码池失败时清理残留状态，后续可正常重新解码
- **工作流管理器左侧栏「分类」列宽度打开时跳变**（`web/xzg_workflows.js`）
  - 打开面板首帧即按本地存储宽度渲染，异步云宽度再兜底覆盖，不再先渲染默认宽度再跳变

### 变更

- pyproject.toml / extension.json 版本提升至 14.0.7

---

## v14.0.5 (2026-08-31)

### 修复

- **快捷键配置丢失（整体替换插件目录后归零）**（`nodes/../__init__.py`）
  - 快捷键配置从插件目录 `xzg_shortcuts.json` **迁移到 ComfyUI 用户目录 `user/xiaozhuguang/xzg_shortcuts.json`**，位于插件目录之外——无论 git pull 还是整体替换 / 重装插件目录，快捷键都不再丢失
  - 升级后首次启动自动把旧版插件目录下的配置文件迁移至新位置，用户快捷键原样保留
  - 全新安装时依旧仅从 `xzg_shortcuts.default.json` 复制一份，绝不覆盖用户已保存的配置
- **快捷键设置对话框偶发显示为空 / 误清空配置**（`web/xzg_shortcuts.js`）
  - 打开「配置快捷键」对话框时强制重新拉取后端最新配置，不再依赖启动时的一次性内存缓存
  - `GET /xzg/shortcuts` 增加 `no-store` 防止被浏览器缓存读到旧值
  - 后端加载失败时不再清空内存列表（返回 `null` 兜底到现有缓存）
  - 新增保存安全护栏：当「本次刷新后端失败 且 列表为空」时禁止保存并提示，杜绝把真实快捷配置误写为空
- **图像保存节点「另存为」选项误显示**（`web/xzg_image_save.js`、`nodes/xzg_image_save_custom.py`）
  - 「另存为」仅在快剪导出时显示，图像保存节点对话框中隐藏
  - 输出设置拆为两行：第①行默认输出 + 另存为；第②行自定义目录 + 自定义前缀 + 日期戳 + 时间戳
  - 「选择保存目录」对话框 `z-index` 提升至 1000001，避免被快剪全屏弹层（999999）遮挡无法操作
  - 绝对路径输出场景：媒体资产展示复用真实输出文件名的临时预览图（`{前缀-序号}.jpg`），文件名与实际保存一致
  - 媒体资产只登记实际产物：保存模式下指向 `output` 文件，避免「保存模式 + 预览模式」并存时出现冗余预览图
- **图像加载器底部控件样式/显示逻辑**（`web/xzg_image_loader.js`）
  - 底部控件（多图/单图、列表/批次、列表数量）字号固定为 10px，不再随节点高度缩放，布局稳定不位移
  - 单图加载模式下隐藏「批次/列表」切换；批次模式下仅在加载多张图时显示「裁剪/留边」

### 变更

- pyproject.toml / extension.json 版本提升至 14.0.5

---

## v14.0.4 (2026-08-30)

### 新功能

- **文本框数字转中文优化**（`nodes/xzg_text_box.py`）
  - 中文口语时间：`6点15分` → `六点十五分`（此前"六点一五分"）
  - 身高/长度口语读法：`1.72米` → `一米七二`
  - 纯数字完整读数：`62` → `六十二`、`720` → `七百二十`（6 位以内整数）
  - 分辨率后缀例外：`720分辨率` → `七二零分辨率`（数字按位读，不误伤普通数字）
- **菜单隐藏面板新增「使用说明」标签页**
  - 画布菜单 / 节点菜单标签右侧新增「使用说明」，5 步说明鼠标中键隐藏与恢复操作
  - 样式优化：字号 12px、行高 1.8、无外高亮框、撑满面板不留白不出现滚动条
- **快捷键 Ctrl+D 交互改进**（`web/xzg_shortcuts.js`）
  - 屏蔽浏览器默认 Ctrl+D（收藏当前页），误触不再弹出收藏框
  - 设置对话框打开时放手键盘给对话框捕获，可正常添加 / 设置快捷键
  - 输入框内匹配到快捷键仅拦截浏览器默认行为、不触发动作

### 修复

- 快捷键设置对话框内按键无法正常捕获 / 添加快捷键的问题

### 变更

- pyproject.toml / extension.json 版本提升至 14.0.4

---

## v14.0.3 (2026-08-30)

### 变更

- 版本号提升至 14.0.3 并重新发布，递增 Comfy Registry 版本编号（代码与 14.0.1 一致）
- pyproject.toml / extension.json 版本提升至 14.0.3

---

## v14.0.2 (2026-08-30)

### 变更

- 版本号提升至 14.0.2 并重新发布，递增 Comfy Registry 版本编号（代码与 14.0.1 一致）
- pyproject.toml / extension.json 版本提升至 14.0.2

---

## v14.0.1 (2026-08-30)

### 新功能

- **菜单隐藏（鼠标中键直选）**
  - 在任意画布菜单 / 节点菜单项上用鼠标中键点击，弹窗一键隐藏该菜单项
  - 主题面板新增「菜单隐藏」页：仅展示已隐藏的菜单项，支持逐个「恢复」，彻底砍掉原先的搜索框/刷新列表/隐藏全部/显示全部
  - 修复菜单项因空白/全角字符差异导致的重复条目与隐藏失效；画布与节点两类菜单配置清晰区分、切换标签即时联动

- **配置后端云持久化（云端换浏览器不丢失）**
  - 菜单隐藏配置、工作流管理器左侧栏宽度写入后端（`/xzg_cloud_store`，存储于 ComfyUI 用户目录磁盘），云端环境跨会话 / 跨浏览器共享
  - 工作流管理器左侧栏宽度改用专用云端键独立持久化，不再受 ComfyUI 原生侧栏 / 共享几何键影响而重置默认
  - 主题导出 / 导入纳入菜单隐藏配置，刷新内存实例并同步云端

### 修复

- 菜单隐藏：部分菜单项隐藏后重开又出现（强归一化匹配 + DOM 观察器无条件重试）
- 中键隐藏后菜单立即关闭、重开隐藏项复现等问题

### 变更

- pyproject.toml / extension.json 版本提升至 14.0.1

---

## v14.0.0 (2026-08-30)

### 新功能

- **自定义快捷键系统（后端持久化）**
  - 新增快捷键配置面板，支持自定义按键组合绑定动作
  - 配置存储于插件目录 `xzg_shortcuts.json`，换浏览器/换服务器不丢失
  - 支持动作：执行全图、执行选中节点、执行鼠标所在编组
  - 设置面板"配置快捷键"入口，支持捕获按键、增删保存
  - 主题导出/导入包含快捷键配置，可跨机器备份恢复

- **Ctrl+G 编组类型选择**
  - 按 Ctrl+G 弹出选项菜单，可选择创建"官方编组"或"小珠光编组"
  - 不再吞掉官方编组快捷键，两种编组方式都可通过 Ctrl+G 访问
  - 菜单屏幕中央显示，点击空白处或按 Esc 关闭

- **D 键执行选中节点（自研，替代 rgthree）**
  - 移除对 rgthree 插件的依赖，小珠光自行实现执行选中节点
  - 选中非静音节点时执行节点及上游依赖，无选中时回退执行全图
  - 修复种子随机化（control_after_generate）正常生效
  - 修复节点校验断链（字符串 ID 连接、嵌套数组连接正确识别）

- **F 键执行编组内节点（支持双编组）**
  - 支持小珠光编组和 ComfyUI 原生编组
  - 原生编组通过画布坐标检测，鼠标所在编组内节点执行

### 修复

- 工作流管理器重命名后，顶部标签名和保存路径同步更新
- 删除工作流/分类后，自动关闭对应顶部标签，避免保存重生旧文件
- 修复工作流标签右键菜单偶尔失效的问题
- 移除硬编码 D 键/F 键及相关死代码（getOutputNodes、recursiveAddQueueNodes、queueSelectedOutputNodes）

### 变更

- pyproject.toml 版本提升至 14.0.0

---

## v13.0.4

- 历史版本，请参考 GitHub Releases
