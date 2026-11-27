# 更新日志

本文件记录 sillytavern-patch 个人 fork 相对于上游 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 的改动。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [1.19.1-patch-4] - 2026-11-28

### 🔧 底座

- **底座切换至上游 1.19.1**：上游 1.19.1 为安全与健壮性补丁版（6 个提交、10 个文件，
  无依赖与配置项变化）；对应代码修复与测试已于 `14f7c9863` 同步，本次补齐版本号、
  README 徽章与本日志。`package-lock.json` 仅更新版本字段。

### ✨ 新增

- **导演（OOC）ai发言修正**：
  人设管理「全局设置」下新增「导演（OOC）」折叠区，可配置启用开关、名称、导演准则与群聊开关（默认关闭）。
  在聊天中使用 `/director <指令>`（别名 `/dr`）对最后一条 AI 回复做一次带导演指示的重写：
  - 指示只注入本次生成的 `quiet_prompt`，不写入聊天记录，也不会残留在后续上下文中；
  - 旧回复保留为新的 swipe，可左滑找回；
  - 群聊默认禁用，手动开启后只重掷最后发言者。

- **角色编辑器补充原始 JSON 与改名入口**：
   在现有角色卡预览/编辑面板中补充两项能力。
  - 「高级定义」底部新增「卡片 JSON（高级）」折叠区，可编辑表单未覆盖的字段
    （如 `extensions`、`spec` 及自定义字段；已链接世界书时 `character_book`
    以世界书为准），支持格式化、重新载入与「应用 JSON」。应用时经现有
    `/api/characters/edit` 表单保存；同名表单字段仍以表单为准，避免与现有
    编辑逻辑冲突。应用前会对比当前卡片键，缺失键先弹窗确认；`alternate_greetings`
    省略键时保留现值，空数组（或空字符串）才清空。
  - 编辑模式下名称输入框可直接输入新名称，旁边新增铅笔按钮；点击铅笔后走现有的
    `/api/characters/rename` 重命名流程（同步卡片文件、标签、世界书链接与聊天
    记录），不再需要到「更多」菜单里找重命名。主「保存」按钮会把名称固定为当前
    卡片名，避免只改 JSON 里的名称却不重命名文件与聊天目录。
  - 安全提示：若卡片含内嵌角色书但未关联世界书文件，应用 JSON 前会提示保存会
    清除内嵌角色书（与现有编辑器行为一致），可取消。

### 🔒 安全

- **同步上游 1.19.1 安全修复**（上游 release 分支，三个补丁原样落地）：
  - `<style>` 块内容转义（`e8f6149`）：消息与作者备注里的 CSS 在写回 HTML 时
    把 `</` 转义为 `<\/`，防止构造内容提前结束 `<style>` 元素并执行脚本。
  - CharX/BYAF 资源目录名守卫（`c954e8f`）：角色名不能作为文件夹名时跳过动画
    资源与 BYAF 备用图标，避免资源落到角色卡目录覆盖其它卡片。
  - 用户备份/删除端点存在性校验（`bbf9b32`）：对不存在的 handle 返回 404；
    备份自己的数据不受影响。
- 补入上游对应的 `charx-assets` 单元测试与 `MessageStyleBlocks` e2e 测试。

## [1.19.0-patch-3.1] - 2026-10-18

### ✨ 新增

- **消息缓存命中率徽标**：每条 AI 消息的作者名旁新增缓存命中徽标（如
  `Cache hit 87%`），悬停显示命中 tokens / 总 prompt tokens 与百分比，
  仅在供应商返回缓存统计时显示。客户端统一解析四种 usage 结构：DeepSeek
  （`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`）、OpenAI 兼容
  （`prompt_tokens_details.cached_tokens`）、Anthropic
  （`cache_read_input_tokens` / `cache_creation_input_tokens`）与 Gemini
  （`cachedContentTokenCount`），流式与非流式生成均生效，数值字符串（常见于
  中转响应）也能识别。结果写入消息 `extra.cache_usage` 并随聊天保存，切换
  聊天或重新加载后仍可见；「文档样式」下自动隐藏。Claude 与 Google
  （MakerSuite / Vertex）响应补充透传 `usage` / `usageMetadata` 供解析。
- **NPC 角色提取拓展**：内置拓展新增 `npc-extractor`，可从单聊 / 群聊记录
  中检索指定 NPC 的台词，按块扫描聊天并调用模型整理后生成新角色卡；新卡
  沿用来源卡的头像底图、内嵌世界书与 `extensions` 元数据，支持候选名字
  点选、分块大小与提取长度配置。

### 🐛 修复

- **DeepSeek 官方源「关闭思考」请求 422**：推理力度选择「关闭」且开启
  「显示思考」时，请求体会同时携带合法的 `thinking: {type: 'disabled'}` 与
  非法的 `reasoning_effort: "disabled"`，DeepSeek 网关在反序列化阶段整包
  拒绝（`unknown variant 'disabled'`，HTTP 422）。现关闭思考只通过
  `thinking.type` 表达，`disabled` 不再作为 `reasoning_effort` 发送。
- **同类问题统一收口**：新增 `normalizeReasoningEffort()` 统一处理关闭哨兵。
  只有真正消费该值的源保留 `disabled`——DeepSeek / SiliconFlow / Moonshot /
  ZAI 的 `thinking.type`、Claude / Google 的思考预算，以及 Custom 源的
  「通过 thinking 关闭」「通过 enable_thinking 关闭」两种手动分类；其余
  OpenAI 兼容源（OpenCode Go、NanoGPT、Chutes、AIMLAPI、ElectronHub、
  Concentrate、Infersia、Perplexity、Pollinations、OpenAI、XAI 等）沿用
  既有策略，将「关闭」映射为最低档 `low`，不再把内部哨兵原样发给供应商。
  确认可触发的路径包括 OpenCode Go 的裸 `deepseek-v4-*` 模型 ID 与 NanoGPT
  的 `deepseek-ai/*`（后者原实现会发送空的 `reasoning` 对象）。
- **GLM 等模型图标回退成问号**：Custom 源（如 SiliconFlow 端点）下的模型
  ID 常带供应商前缀（`zai-org/GLM-4.6`、`THUDM/glm-4-9b-chat`），原先按
  完整 ID 匹配模型图标、不命中后回退到 Custom 源图标 `custom.svg`（本身即
  问号）。现先剥离 `vendor/` 前缀并统一小写，再依次尝试模型专属图标、品牌
  图标（GLM→Z.ai，Claude / GPT-o 系 / Gemini / Gemma / Grok / Kimi /
  Mistral / DeepSeek / MiniMax 复用已有供应商图标）、供应商图标，最后才是
  问号；候选路径自动去重。

### 🔨 工程

- 新增推理力度归一化矩阵测试、DeepSeek 请求体回归测试、缓存命中率解析测试
  （DeepSeek / OpenAI 兼容 / Anthropic / Gemini 四种 usage 结构）与模型图标
  解析测试，全量单元测试 25 个套件、506 个用例通过。

## [1.19.0-patch-3] - 2026-09-20

### ✨ 新增

- **底座切换至上游 1.19.0**：三方合并上游 1.19.0（59 个双方修改文件，
  其中 17 个手工解决冲突），保留 fork 全部自有功能（DeepSeek 思考模式、
  多窗口保护、分支图谱、宏空白哨兵、Unicode 备份名等）；同步吸收上游
  修复：SSRF visit 校验、聊天完整性确认、QR 覆盖 await、Fireworks 模型
  重写、Claude 5 / Fable 5.1 / GPT-6 Astra / Gemini 3.7 模型、zstd 代理
  修复等。依赖零变化，`config.yaml` 新增 `accountsResetMaxAttempts`。
- **自定义端点思考模式手动分类**：Custom 源 API 设置页面新增「思考模式
  类型」下拉框，用户可手动指定自定义模型的思考关闭方式：
  - **不确定（默认，OpenAI 兼容）**：将「关闭思考」映射为最低强度 `low`，
    无条件转发 `reasoning_effort`。
  - **无法关闭（OpenAI 类）**：同上。
  - **通过 thinking 关闭（DeepSeek 类）**：发送 `{thinking:{type:'disabled'}}`
    控制开关，`reasoning_effort` 控制深度。
  - **通过 enable_thinking 关闭（Qwen 类）**：将「关闭思考」映射为
    `reasoning_effort: 'none'`（LM Studio/llama.cpp 原生支持），同时发送
    `chat_template_kwargs:{enable_thinking:false}` 和顶层 `enable_thinking:false`
    作为 vLLM/SGLang 兼容回退。适用于 Qwen3 及类似模型。
  此前 Custom 源的 `reasoning_effort` 仅在模型名命中 OpenAI o-series/gpt-5
  白名单或 `koboldcpp/` 前缀时才被转发，其他模型（Qwen3、GLM、Kimi 等）
  的思考模式设置被静默丢弃。
- **拓展插件 zip 导入**：拓展设置面板新增「导入拓展」按钮，点击后在文件
  浏览器中选择 zip 压缩包即可安装第三方拓展。服务端新增
  `POST /api/extensions/install-zip` 端点，安装前严格校验，不通过的文件
  不会被放入拓展目录、不会被当作拓展加载：`manifest.json` 必须为合法
  JSON 对象并提供 `display_name`/`name` 与 `js` 入口；声明的 `js`/`css`
  文件必须真实存在于包内；拒绝路径穿越、符号链接、盘符绝对路径，并限制
  压缩包大小与解压总量（防 zip 炸弹）。同时支持 GitHub 自动打包的
  「单顶层目录」结构与 manifest 位于根级的扁平结构。URL（Git 仓库）安装
  功能保持不变。
- **Extras API URL 输入框收缩为按钮**：拓展设置面板的 Extras API URL 输入框
  收缩为「Extras API URL」按钮（点击弹窗编辑并保存），与「导入拓展」按钮
  并排展示，连接逻辑不变；同步修复该行按钮在中文界面下被压成一字一行的
  布局问题（`width: min-content` 对 CJK 的逐字换行）。
- **分支导航与可视化分支图谱**：消息新增「分支」按钮，弹窗列表展示该消息
  的全部分支聊天（时间 / 条数 / 预览），点击即可切换，分支元数据失效时
  支持一键清理；「更多」菜单新增分支图谱，树状可视化父子分支关系，点击
  节点跳转。创建分支不再继承父聊天的分支引用，重命名聊天后同步更新全部
  分支树中的引用元数据。适配 fork 的 swipe 分支快照机制（灵感来源:
  SillyTavern#5283）。
- **Reasoning 预填充**：提示词管理器支持 assistant 角色的 Reasoning
  Prefill 字段，随请求以 `reasoning_content` 发送（仅注入相对位置提示词，
  令牌计数纳入统计），用于引导模型推理的起点。
- **Custom 源提示词缓存开关与 DeepSeek 缓存诊断**：Custom 源设置页新增
  「启用提示词缓存」开关，按开关注入 Anthropic/Gemini 风格
  `cache_control`（配合 `config.yaml` 缓存配置）；DeepSeek 源新增缓存
  诊断面板，展示命中 / 未命中 tokens、命中率与断点消息定位。
- **预设行动选项过滤**：用户设置新增「过滤预设行动选项」开关。角色卡常在
  AI 消息末尾附加预设行动块（如「1.继续交谈 2.离开现场」「A.继续前进
  B.向右转向」）及其引导语（如「请选择你的行动：」），开启后这类块会同时
  从显示内容与发送给模型的提示词中过滤；仅当块内含至少两个编号选项时才
  移除，普通编号段落不受影响；支持竖排（一行一选项）与行内两种排版，
  聊天文件本身不被修改。
- **HTML 渲染模式切换**：「将完整 HTML 页面渲染为沙箱预览」由复选框升级
  为下拉框，可在补丁版（沙盒 iframe 预览 + `window.ST` 桥）与原版（上游
  Markdown + DOMPurify 行为）之间切换，切换后重载当前聊天即时生效；完整
  HTML 页面判定收紧为仅匹配以页面开头的消息，旁白散文 + 围栏 HTML 不再
  被整条吞进预览，围栏页面改走代码块路径并激活预览按钮。
- **用户消息「禁止转译」开关**：用户设置新增开关，开启后用户发送消息中的
  `*`、`#` 等 Markdown 字符按原样显示，不再被解析为格式；仅作用于用户
  消息，AI 回复与角色卡首条消息不受影响。
- **Custom 源视频内联与大体积媒体内存优化**：Custom 源按模型名前缀匹配
  支持视频内联；聊天附件改走 multipart 流式上传（新端点
  `/api/images/upload-form`、`/api/files/upload-form`，复用全局 multer
  流式落盘），不再整体缓冲进浏览器内存；rawPrompt 以占位符替换内联
  base64 媒体，不再持久化全量载荷（基于上游 PR #5872）。

### 🐛 修复

- **`{{if}}` 裸字面量条件被判假**：`{{if true}}` 等字面量条件此前会被当作
  变量名查询（`{{getvar::true}}`），未定义变量解析为空串后整块误判为假，
  then 分支内容（含嵌套宏）直接丢失。改为存在性感知：仅当变量真实存在时
  才采用其值，未定义则保持字面量语义。存量 bug，换底座前后均存在，非
  1.19 合并引入。
- **宏输出空白保护**：`{{newline}}`/`{{space}}`/`{{noop}}` 等宏产生的空白
  不再被引擎 trim / 去缩进 / 旧版 `{{trim}}` 正则吞掉（新增
  protected-whitespace 哨兵模块），作者手写空白仍照常修剪；`{{original}}`
  宏在缺失上下文时回退为空串，不再抛错（灵感来源: SillyTavern#6040、
  #6042，代码自行重写适配 fork 引擎）。
- **世界书 CJK 关键词全词匹配**：开启 `matchWholeWords` 时，中日韩关键词
  因 `\w` 不识别 CJK 字符，边界正则在任何相邻 CJK 字符处都匹配成功，
  产生错误触发。CJK 关键词现直接使用子串匹配（灵感来源:
  SillyTavern#3663）。
- **DeepSeek 思考模式 tool call 后续请求 400**：工具调用回传时优先使用
  消息中已存的 reasoning 作为 `reasoning_content`，并在发送前移除非标准
  `reasoning` 字段。
- **服务端尊重「角色名 None」**：客户端上报 `names_behavior=-1` (None)
  时服务端返回空名字，各转换器与后处理不再强行添加 `{{char}}:` /
  `{{user}}:` 前缀。
- **聊天末行不可解析时返回降级预览**：`.jsonl` 最后一行解析失败或缺少
  已知字段（截断写入、外部编辑）时，该聊天此前会从聊天列表、搜索与最近
  会话中静默消失，但仍占用文件名用于唯一性校验。现返回降级预览（文件名 /
  大小 / 行数 / 占位摘要），搜索仍可用。
- **角色列表解析失败自动重试**：`/api/characters/all` 响应解析失败时客户端
  自动重试一次，防止大角色库下偶发截断导致列表加载失败。
- **标签导入对无标签角色直接返回空数组**：`handleTagImport` 不再对未携带
  `tags` 字段的角色执行无谓的映射与过滤（灵感来源: SillyTavern#5754）。

### 🔨 工程

- **清理 1.19 合并带入的 6 个 typecheck 报错与 1 处 lint 报错**，CI
  lint / build / unit-test / typecheck 全绿（jest 456/456）。

## [1.18.0-patch-2.2.2] - 2026-08-28

### ✨ 新增

- **HTML 预览支持拖拽调整大小**：预览窗口底部新增可拖拽手柄，鼠标与触摸
  均可上下拖动调整 iframe 高度（最小 150px）。移动端适配：`touch-action:
  none` 防止拖拽时页面误滚、`@media (pointer: coarse)` 放大触摸命中区、
  拖拽期间临时禁用 iframe 指针事件防止 iframe 吞掉 `pointermove`。
- **HTML 预览去除沙盒同源限制，与 ST 数据/AI 互联**：iframe sandbox 新增
  `allow-same-origin` / `allow-modals`，预览与 ST 同源。`activateHtmlPreviews`
  在每个预览 srcdoc 顶部注入 boot 脚本，将 `window.ST` 注册为
  `parent.SillyTavern.getContext()` 的实时别名——预览内 HTML 获得与 ST 扩展
  同等的 API 面：可直接读取当前角色卡（`ST.characters[ST.characterId]`）、
  聊天记录（`ST.chat`）、用户/角色名，触发 AI 回复（`ST.generate(...)`
  正常消息流 / `ST.generateQuietPrompt({quietPrompt, quietToLoud})` 静默模式
  返回回复字符串），以及经 `ST.getRequestHeaders()` 调用任意后端 API。
  默认静默模式：回复显示在预览内、不污染聊天流。另派发 `st-bridge-ready`
  事件供异步加载的脚本等待桥接就绪。
- **模型图标优先匹配专属图标，回退供应商图标**：模型列表图标优先匹配
  模型专属图标资源，无匹配时回退到所属供应商图标。
- **SiliconFlow 思考控件显示**：经硅基流动接入时为 DeepSeek V4 等模型显示
  思考（reasoning）模式控件。
- **恢复原生气泡扩展 + 开放时间感知配置 + 移植 Pollinations 匿名端点**：
  恢复上游被改动的原生扩展机制；时间感知相关参数开放用户配置；移植
  Pollinations 匿名调用端点。
- **同步 20 个上游 PR**：含 6 个新供应商/模型 PR、10 个 bug 修复+性能+供应商
  同步 PR、14 个 bug 修复+安全加固 PR。

### 🔧 调整

- **怠惰加载根据角色卡数量自动启用**：根据角色卡数量动态判断是否启用怠惰
  加载，避免角色数量少时无谓的加载开销。

### 🐛 修复

- **lint 报错 no-useless-escape**：HTML 预览 boot 脚本中闭合标签的 `\/`
  不必要转义，改为字符串拼接（`'</' + 'script>'`）消除 lint 错误。
- **MiniMax 响应 typecheck 报错**：`generateResponse.json()` 返回 `unknown`，
  访问 `.content` 触发 `TS18046`/`TS2339`。补 `/** @type {any} */` JSDoc 注解，
  与同文件 Claude 分支既有写法一致，使 `Type check (informational)` CI job 转绿。

## [1.18.0-patch-2.2.1] - 2026-08-23

### 🐛 修复

- **时间感知计时器启动后被 dryRun 生成误清**：`Generate` 在 dryRun
  （token 计数 / prompt 预览）时也会无条件发射 `GENERATION_STARTED`
  （发射点在 dryRun 判断之前），而 `GENERATION_STARTED` 监听器只守卫了
  `isRunningDurationQuery`、没守卫 `dryRun`。quiet 时长查询一结束
  `isRunningDurationQuery` 即回 false，紧随其后的 dryRun 生成触发的
  `GENERATION_STARTED` 便畅通无阻地调用 `resetTimePerceptionCycle()`，
  把刚启动的 `setTimeout` 和倒计时 UI 一并清掉——表现为计时器永远不出现。
  修复：监听器接收 `dryRun` 参数并跳过（dryRun 不是真实生成，不应取消等待）。
- **新聊天首次保存失败（ENOENT→500）**：多窗口保护在 `trySaveChat` 保存前
  预读旧聊天文件首行以比对版本号，但 `readFirstLine` 对尚不存在的文件会
  直接 reject（ENOENT）。导致**每个全新聊天文件的首次保存**必然返回 500，
  前端弹出「聊天内容无法保存，请检查服务器的连接」。最易复现场景：启动后
  未选角色的基础角色（Assistant）临时聊天里发送第一条消息。加 `fs.existsSync`
  守卫，文件不存在时视为「无首行」（与同文件 `checkChatIntegrity` 既有逻辑
  一致）。附 `tests/chats-save.test.js` 回归测试。

### 🔧 调整

- **怠惰加载默认开启**：`performance.lazyLoadCharacters` 默认值由 `false`
  改为 `true`（`default/config.yaml` + 服务端 `getConfigValue` 默认值同步），
  缓解角色列表过大时的首屏序列化卡顿。
- **时间感知提示文微调**：沉默反应上下文提示语补一处标点空格。

### 🔨 工程

- **类型标注修正**：上述 ENOENT 修复让 `trySaveChat` 向 `checkChatRevision`
  传入 `string | null`，但其 JSDoc 形参仅标注为 `string`，CI 的
  informational typecheck 报错。修正为 `string | null`（运行时行为不变）。

## [1.18.0-patch-2.2] - 2026-08-21

### ✨ 新增

- **纯净模式**：新增 `power_user.pure_mode` 开关（User Settings 面板 +
  `/pure-mode` 斜杠命令）。开启后禁用酒馆自带的全部系统提示词注入
  （main / nsfw / jailbreak / 角色描述·性格·场景·人设 / 世界书前后 /
  作者备注 / summary / vectors / bias 等），只把对话回合发给模型，用于
  角色扮演之外的场景。同时覆盖 Chat Completion（`populateChatCompletion`
  短路）与 Text Completion（`Generate` 置空 storyString）两条管线。
- **时间感知**：新增 `power_user.time_perception` 开关（含 `default_timeout`、
  `placeholder`）。AI 回合一结束，由 AI 自己决定等待玩家多久（限制 1~10 分钟，
  取值失败回退 `default_timeout`）；到点玩家仍无回应则插入一条可见的用户侧
  占位消息（默认 `(玩家未回应)`）再触发生成，让角色对“沉默”做出反应。
  监听输入框：框内非空（玩家正在输入）时暂停计时并重置，打字慢不会被误判
  为无回应。仅 1 对 1 聊天。以 `isRunningDurationQuery` + `timePerceptionCycleId`
  防止 quiet 时长查询的 `GENERATION_ENDED` 递归与跨会话脏写。

## [1.18.0-patch-2.1.3] - 2026-08-20

### ✨ 新增

- **端口占用自动回退**：配置端口被占用时不再直接启动失败。新增
  `enableAutoPortFallback` 配置项（默认开）+ CLI flag，启动时按后续端口顺序
  重试（最多 100 个），兼顾 IPv4/IPv6 双栈。上游 #5349 只把崩溃栈改成
  友好报错并干净退出，不自动换端口；本 fork 额外做了自动回退。

### 🐛 修复

- **character-index 写盘原子性**：异步 `flush()` 原先用非原子 `fsPromises.writeFile`，
  而 `flushSync` 用原子写——写盘中途崩溃会损坏整个 index 文件，违反该类
  "崩溃最多丢一次编辑"的契约。改为统一用 `write-file-atomic`；定时器外层
  `.catch(()=>{})` 改为记录意外错误。
- **浮动 Promise 兜底**：`utils.js` 的 select2 transport 把 `promise.then(success)`
  与独立 `.catch(failure)` 合成链式调用（原 promise 恒 resolve，外层 catch 是死代码）；
  `world-info.js` 内嵌世界书导入弹窗的 `importEmbeddedWorldInfo(true)` 未 await，
  改为 async + try/catch；`server-main.js` 启动链末尾加 `.catch(log + exit)`，
  与既有 port-in-use fatal 模式一致。
- **chat 加载错误日志级别**：`script.js` 的 chat 加载 catch 原用 `console.log`
  记错误（被默认控制台过滤吞掉），改为 `console.error('Failed to load chat', ...)`。

### 🔒 安全

- **npm audit 非破坏性 bump（44→16）**：在现有 ^range 内升级 lockfile 到补丁版，
  package.json 一字未改（与上游 staging 逐字一致）。覆盖 express/body-parser/
  dompurify/multer/form-data/simple-git/axios/js-yaml/brace-expansion/fast-uri 等。
  webpack build + 351 单元测试全绿。余 16 个为 breaking 或无 fix（protobufjs/
  sillytavern-transformers/image-size/showdown/chevrotain/vectra 等），延后。

## [1.18.0-patch-2.1.2] - 2026-08-15

### 🐛 修复

- **备份文件名冲突（#5780）**：`backupChat` 原先用 `sanitize(name).replace(/[^a-z0-9]/gi,'_')`
  把所有非 ASCII 字符（中/日/韩文角色名）塌缩成下划线，导致不同角色共用一个备份
  清理前缀、互相覆盖/共占配额（数据丢失风险）。改为只做 `sanitize-filename`（保留
  Unicode）+ 去前导点 + 空值兜底 `Unnamed`，每个角色独立备份命名空间。

- **测试目录 ESLint 配置**：删除遗留的 `tests/.eslintrc.js`（CJS 语法被
  `"type":"module"` 误当 ESM 加载，报 "module is not defined"），让更完整的
  `tests/.eslintrc.cjs` 生效，`npm run lint` 恢复正常。

### ✨ 新增

- **多窗口数据安全（#5864，Bug1+Bug2）**：同一账号开两个窗口会静默损坏数据
  （settings 乒乓覆盖、聊天消息丢失）。新增乐观锁 + 冲突检测，全部藏在
  `multiWindow.enabled` 配置开关后（默认关，关闭时行为与旧版字节一致）：
  - settings.json 增加 `_mw_rev` 版本字段、聊天增加 `chat_metadata.rev`，保存时做
    compare-and-swap，版本过期返回 HTTP 409 `{error:'conflict'}` 而非静默覆盖。
  - 前端每个保存点弹「重载 / 强制覆盖 / 取消」冲突确认框，成功后推进本地版本号。
  - 覆盖 settings、单聊、群聊；世界书/角色卡/主题/快捷回复的实时租约（Bug3/4）
    需服务端推送层，留待后续。

## [1.18.0-patch-2.1.1] - 2026-08-14

### 🔧 重构

- **局域网功能调整**
 - 局域网联机功能已从主线移除，移动到dev测试分支

### 🐛 修复
- 通用修复，涵盖安全、性能、稳定性与工程化：

 - SSRF防护(项目2): 新增 src/url-safety.js。CORS代理(/proxy)严格
  拦截私有/环回/云元数据/非http协议；LLM API路径(allowPrivate)
  放行本地推理后端仍拦云元数据与非http。新增 ssrfProtection 配置
  开关(env: SILLYTAVERN_SSRFPROTECTION)。覆盖 chat-completions/
  text-completions/openai/google 各 URL 派生点。

 - DeepSeek思考开关统一(项目5): 抽取 resolveDeepSeekThinking 合并
  四处重复逻辑，修 universal 分支 ===false 与另三处 ! 的不一致。
  非 DeepSeek 模型当 reasoning_effort==='disabled' 时映射为最小
  深度 'low'(无法真正关闭思考)。

 - 子目录缓存失效(项目4): util.js 新增 invalidateDirListCache，
  characters.js 写路径(writeCharacterData/delete/duplicate/rename)
  调用，修复子目录增删卡后 /api/characters/all 返回陈旧列表。
  附回归测试。

 - 同步FS转异步(项目7a): characters.js 19处 + stable-diffusion.js
  6处 readFileSync/unlinkSync/cpSync/writeFileAtomicSync 等转为
  await fsPromises/writeFileAtomic，解除事件循环阻塞。保留
  existsSync 守卫与 getUniqueName/getCacheKey 谓词不动。

 - 上游fetch超时(项目7b): util.js 新增 combineAbortSignals，合并
  客户端断开与服务端超时(AbortSignal.any/.timeout)。两 backend
  14处 fetch 加 requestTimeout(默认0=不启用)。删除 node-fetch v3
  已忽略的死 timeout:0。

 - CI复活(项目6): 删 .gitignore 对 .github/workflows/ 的忽略
  (CI死掉的根因)；新增 ci.yml(lint/build/unit-test硬门 +
  typecheck信息性)；根 package.json 加 test/build/typecheck 脚本；
  新增 scripts/build.mjs 独立 webpack 构建；@types/node ^18→^22
  对齐 engines>=20。jest 排除误拾取的 sample e2e 占位。

 - 顺带清理因 CI从未运行而积累的若干 lint 遗留错误(未用变量/引号/
  逗号/重复键)，含 group-chats.js connectionSnapshot 作用域 bug 修复。

- **CI 类型检查**：修复 `Type check (informational)` 检查项因 6000+ 假错误而始终失败的问题，检查现可通过。
  - 新增 `tsconfig.ci.json`，仅对 `src/` 服务端源码执行类型检查，避免 minified 第三方库与 `public/` 打包产物产生噪音。
  - 新增 `stubs/agnai-sentencepiece-js.d.ts`，为无类型声明的 `@agnai/sentencepiece-js` 包提供最小类型定义。
  - 修正 `src/` 下若干 JSDoc 类型标注（HTTPS server 返回类型、async 函数 Promise 返回类型、Buffer 断言等），均为纯类型标注，零运行时变化。
  - 移除 `src/endpoints/chats.js` 中对 `public/scripts/welcome-screen.js` 的 JSDoc 类型引用（该引用会把整个 `public/` 依赖图拉入检查范围）。

## [1.18.0-patch-2.1] - 2026-08-07

2.0 之后第一个小更新。新增局域网聊天（实验性）与 HTML 沙盒预览，并同步上游多项修复与性能优化。

### ✨ 新增
- **HTML 页面沙盒预览**：当消息（包括角色卡初始对话）或代码块内容为完整 HTML 页面时，可选择将其渲染为 sandboxed iframe 预览，而不是仅显示源代码。
  - 新增"将完整 HTML 页面渲染为沙盒预览"开关（默认开启），位于用户设置的消息显示区域。
  - 角色卡 `first_mes` 中的完整 HTML 页面会直接以 iframe 形式内嵌在聊天中，并支持源码/预览切换。
  - 普通消息中的 HTML 代码块会显示"预览 HTML"按钮，点击后在弹窗中查看渲染效果。
  - 注：该功能修复了原版酒馆遇到 HTML 代码时只能直接显示代码块的问题。
- **局域网（LAN）聊天（实验性）**：该功能为半成品，暂无测试环境覆盖，仅供参考。
  - 新增局域网聊天功能，支持同一本地网络下的多实例相互通信。
  - `config.yaml` 新增 `lanDiscovery` 配置项，可开关局域网聊天与历史持久化。
  - 用户设置面板新增局域网聊天设置：显示面板按钮、加入/离开通知、持久化历史、昵称等选项。
  - 独立的局域网聊天面板，含连接视图、房间管理与消息展示。

### 🔧 重构

- **群聊面板整合**：将局域网聊天面板整合进群聊界面，并改用聊天实体（chat entities）管理。

### 🐛 修复

- **index.html**：修复 `index.html` 中的乱码字符与 BOM 头问题。
- **chat**：修复附件文件已不存在时导致界面冻结的问题 (#5828)。
- **openai**：校验非流式响应必须包含消息内容 (#5647)。
- **image**：图片生成时尊重自定义 OpenAI 反向代理 (#5793)。
- **regex**：使用 `Number.isFinite` 进行深度限制检查 (#4919)。
- **regex**：修复欢迎页切换预设时重新载入聊天的问题 (#5718)。
- **config**：启动时容忍只读的 `config.yaml` (#4950)。
- **proxy**：校验前修剪代理 URL (#4883)。
- **proxy**：规范化 `no_proxy` 通配符绕过规则 (#5787)。
- **backup**：按聊天而非按用户限制备份频率 (#5796)。
- **ra**：恢复 `RA_autoconnect` 指数退避重试 (#5696)。
- **openrouter**：启用网页搜索时为 claude 模型添加原生 `web_search` 工具 (#5812)。
- **comfyui**：仅从历史端点获取当前提示词 (#5790)。

### ⚡ 性能优化（上游同步）

- **world-info**：优化世界书条目排序，避免 O(n²) 查找 (#5809)。
- **util**：`getImages` 按日期排序时每个文件仅读取一次 mtime (#5689)。
- **plugins**：列出插件目录时不再逐项 `statSync` (#5690)。

### 🔨 构建

- **macros**：新增 `{{currentMessageId}}` 宏 (#5018)。
- **lint**：忽略本地第三方扩展与 `.windsurf` 目录 (#5847)。

## [1.18.0-patch-2] - 2026-07-28

### ✨ 改进

- **群聊定向发送列表优化**：选择收件人的弹出列表不再显示头像，仅显示角色名称，避免头像变形问题。
- **世界书搜索**：已启用的世界书默认置顶。

### 🔧 其他

- 主界面版本号 patch 字段新增点击事件，点击可跳转项目地址。

## [1.18.0-patch-pre2] - 2026-07-27

第二个预览版本。在 1.1 基础上新增群聊增强、TTS/Stable Diffusion 扩展恢复、角色导出等功能，并同步上游多项修复。

### ✨ 新增

- **群聊定向发送与消息可见性**：群聊中支持定向发送消息（directed send）及按角色控制消息可见性，提升多人角色扮演的灵活度。
- **TTS 与 Stable Diffusion 扩展**：恢复 TTS（文字转语音）和 Stable Diffusion（AI 绘图）扩展支持，含对应后端端点。
- **角色卡批量导出**：支持将角色卡批量导出为 ZIP 压缩包。
- **正则扩展功能完善**：完善正则脚本扩展的文档与交互体验。

### 🌐 国际化

- **中文翻译**：为收件人选择（recipient selection）和多视角导出（multi-perspective export）界面添加中文翻译。

### 🐛 修复（上游同步）

- **macros**：修复管道符/过滤器导致宏中断的问题；修复 `{{//}}...{{///}}` 作用域注释宏未移除内容的问题；修复变量宏尾部空白字符问题；新增数组和对象按索引/键访问元素支持。
- **reasoning**：修复纯空白推理块控件显示问题；修复推理/工具调用边界情况。
- **world-info**：修复世界书重命名后 persona lore 未同步更新及聊天绑定 lore 名称过期问题。
- **markdown**：修复相同分隔符嵌套强调渲染问题。
- **chats**：修复聊天文件首行不可解析时静默重置的问题。
- **expressions**：补充缺失的 `default-expressions/null.png`。
- **novelai**：将用户订阅状态 API 调用切换至 `image.novelai.net`。

### 🔨 构建

- **Docker**：移除预构建镜像，改为本地构建。

### 📝 文档

- **README 中英双语**：README 翻译为英文并添加双语链接。
- 调整 README 目录结构。

## [1.18.0-patch-1.1] - 2026-07-24

恢复正则扩展功能，并增强不规范角色卡的正则脚本防护。

- 从上游 staging 恢复 regex 扩展（含调试器）及相关前端/后端集成。
- 新增 `validateRegexScript` 字段验证：自动过滤 placement 非数组、findRegex 缺失等不规范脚本，防止崩溃。
- 新增 ReDoS 超时降级：单次替换超过 100ms 降级返回原文并 console 警告。
- 新增"启用正则规范检查"开关（默认开启），关闭后跳过格式验证仅保留上游原生弹窗。
- 切换角色卡时自动检测内置正则：规范脚本弹窗确认允许，不规范脚本追加具体无效脚本名称及跳过提示。
- 版本号升级至 `1.18.0-patch-1.1`。

## [1.18.0-patch-1.0] - 2026-07-19

首个正式版本。

相对于预览版 `1.18.0-patch-1-pre.1` 的主要变化：

- 精简依赖与代码体积，移除未使用的扩展（caption、gallery、regex、stable-diffusion、translate、tts 等）及其对应后端端点与 video generation 代码。
- 优化 PNG 角色卡元数据处理逻辑，修复角色列表空白状态问题。
- 更新 README，明确模型支持范围与修改内容。
- 调整 `jsconfig.json` 模块解析配置并清理。
- 移动端支持对世界书的手动搜索

### ✨ 新增

- **移动端世界书手动搜索**：为移动端添加世界书/lorebook 的手动搜索功能，提升移动端使用体验。

### 🔧 其他

- 添加协议说明。

## [1.18.0-patch-pre1] - 2026-07-17

首个预览版本。基于上游 SillyTavern `1.18.0` release 快照，针对国内模型使用场景做初步定制。

### ✨ 新增

- **DeepSeek 思考模式开关**：为 DeepSeek、Qwen 等国内大模型增加思考/推理模式开关，便于在角色扮演场景中灵活切换。
- **角色卡子目录支持**：角色卡文件夹支持无限层级子目录，便于组织和管理大量角色卡。
- **UI 文件夹目录浏览**：角色选择界面集成文件夹目录浏览功能，可直接在界面上按目录浏览角色卡。
- **MacroBrowser 扩展**：添加 MacroBrowser 扩展及预设配置。
- **并发角色卡扫描**：新增可配置并发数的角色卡列表扫描，提升大量角色卡时的加载速度。

### ⚡ 性能优化

- 优化角色卡列表渲染，修复子目录标签同步问题。
- 移除 `getEntitiesList` 的内存缓存以修正过期结果问题。

### 🐛 修复

- 修正 shell 脚本的 LF 行尾符及 `start.sh` 中的 ANSI 转义码。

### 🔧 其他

- 清理上游 CI 配置，更新 README 与项目配置，使其贴合个人 fork 定位。

