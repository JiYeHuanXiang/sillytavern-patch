# SillyTavern-Patch

[**English**](README.md) | **简体中文**

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-green.svg)](https://nodejs.org/)
[![Upstream](https://img.shields.io/badge/based%20on-SillyTavern%201.19.1-orange.svg)](https://github.com/SillyTavern/SillyTavern)
[![Version](https://img.shields.io/badge/version-1.19.1--patch--4-brightgreen.svg)](CHANGELOG.md)

基于 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 的个人定制分支，针对**国内模型**与**大量角色卡**使用场景做了针对性改进。

> ⚠️ 本仓库是个人 fork，与 SillyTavern 官方项目**无任何隶属关系**，亦不代表官方立场。所有定制功能仅做有限测试，请按需评估稳定性。

---

## ✨ 这个分支做了什么

### 定制功能

- **国内模型思考模式开关**：为 DeepSeek、Qwen 等国内大模型增加思考/推理模式的开关控制，便于在角色扮演场景中灵活开关推理过程。
 > 目前主要针对 DeepSeek 适配，其它国内模型未做充分测试。
> 
     思考模式的开关使用 {"thinking": {"type": "enabled/disabled"}}
     这是deepseek的格式，对于其他不使用该格式和未提供关闭方式的模型无效，如GPT仅提供了思考深度，即使设置为low 也无法关闭思考
- **角色卡无限层级子目录**：角色卡文件夹支持任意层级子目录，方便组织与管理大量角色卡。
- **移动角色卡时聊天跟随**：角色编辑「更多」菜单新增「移动到文件夹」。移动卡片时会一并迁移该角色的聊天目录；目标目录已有同名聊天时保留两边文件，并把搬入的旧聊天改名为「原名 (旧聊天 时间)」。在同一菜单中还有「重新同步聊天记录」，用于在资源管理器手动移动卡片后，把 `chats/` 下与当前角色同名的孤立聊天目录合并回来（先预览、不覆盖、冲突改名）。
- **UI 文件夹目录浏览**：角色选择界面集成文件夹目录浏览，可直接在界面上按目录浏览与定位角色卡。
- **并发角色卡扫描**：新增可配置并发数的角色卡列表扫描，角色卡数量巨大时加载显著提速。并发数根据 CPU 核数自动探测（≤4 核 → 8，>4 核 → 32，Android/Termux → 8），也可在 `config.yaml` 中手动指定。
- **移动端世界书搜索**：角色、人格与聊天内 Lorebook / 世界书选择器在移动端替换为带关键词过滤的搜索界面，原生的全屏 `<select>` 选择器无法搜索，这在移动端极不友好。
- **MacroBrowser 扩展**：内置 MacroBrowser 扩展及预设配置，便于浏览与插入宏。
- **群聊定向发送与消息可见性**：群聊中支持定向发送消息（directed send），并可按角色控制消息可见性，提升多人角色扮演的灵活度。
- **HTML 页面沙箱预览**：当消息（包括角色卡 `first_mes`）或代码块内容为完整 HTML 页面时，可选择将其渲染为 sandboxed iframe 预览，而非仅显示源代码。
  > 用户设置的消息显示区域新增"将完整 HTML 页面渲染为沙箱预览"开关（默认开启）。角色卡 `first_mes` 中的完整 HTML 页面会直接以 iframe 形式内嵌在聊天中，并支持源码/预览切换；普通消息中的 HTML 代码块会显示"预览 HTML"按钮，点击后在弹窗中查看渲染效果。
  >
  > 该功能同时修复了原版遇到完整 HTML 页面时只能直接显示代码块的问题。
- **纯净模式**：新增 `pure_mode` 开关（User Settings 面板 + `/pure-mode` 斜杠命令）。开启后禁用酒馆自带的全部系统提示词注入（main / nsfw / jailbreak / 角色描述·性格·场景·人设 / 世界书前后 / 作者备注 / summary / vectors / bias 等），只把对话回合发给模型，适用于角色扮演之外的场景。同时覆盖 Chat Completion 与 Text Completion 两条管线。
- **时间感知**：新增 `time_perception` 开关（含 `default_timeout`、`placeholder`）。AI 回合一结束，由 AI 自己决定等待玩家多久（限制 1~10 分钟，取值失败回退 `default_timeout`）；到点玩家仍无回应则插入一条可见的用户侧占位消息（默认 `(玩家未回应)`）再触发生成，让角色对"沉默"做出反应。监听输入框：框内非空（玩家正在输入）时暂停计时并重置，打字慢不会被误判为无回应。**仅 1 对 1 聊天。**
- **分支导航与可视化分支图谱**：消息新增「分支」按钮，弹窗列表展示该消息的全部分支聊天（时间 / 条数 / 预览），点击即可切换；「更多」菜单新增分支图谱，树状可视化父子分支关系，点击节点跳转。适配 fork 的 swipe 分支快照机制（灵感来源: SillyTavern#5283）。
- **预设行动选项过滤**：可选过滤角色卡附加在 AI 消息末尾的预设行动块（如「1.继续交谈 2.离开现场」）及其引导语（如「请选择你的行动：」），显示与发送给模型的提示词同步过滤，聊天文件不被修改；仅当块内含至少两个编号选项时才移除，普通编号段落不受影响。
- **Reasoning 预填充**：提示词管理器支持 assistant 角色的 Reasoning Prefill 字段，随请求以 `reasoning_content` 发送，用于引导模型推理的起点，令牌计数纳入统计。
- **提示词缓存开关与 DeepSeek 缓存诊断**：Custom 源新增「启用提示词缓存」开关（注入 Anthropic/Gemini 风格 `cache_control`，配合 `config.yaml` 缓存配置）；DeepSeek 源新增缓存诊断面板，展示命中 / 未命中 tokens、命中率与断点消息定位。
- **消息缓存命中率徽标**：每条 AI 消息在角色名旁显示缓存命中徽标（如「缓存命中 87%」），悬停可看命中 tokens / 总 prompt tokens；统一解析 DeepSeek、OpenAI 兼容、Anthropic、Gemini 四种 usage 结构，流式与非流式生成均生效，并随聊天保存。
- **HTML 渲染模式切换**：HTML 沙箱预览功能提供「补丁版 / 原版」渲染模式下拉框，可一键切回上游 Markdown + DOMPurify 行为，切换后重载当前聊天即时生效。
- **用户消息「禁止转译」**：可选让用户发送消息中的 `*`、`#` 等 Markdown 字符按原样显示，不再被解析为格式；仅作用于用户消息，AI 回复与角色卡首条消息不受影响。
- **拓展插件 zip 导入**：拓展设置面板新增「导入拓展」按钮，选择 zip 压缩包即可安装第三方拓展；服务端严格校验（manifest 合法性、拒绝路径穿越 / 符号链接、限制压缩包大小与解压总量防 zip 炸弹）。
- **Custom 端点思考模式手动分类**：Custom 源 API 设置页新增「思考模式类型」下拉框（OpenAI 兼容 / DeepSeek 类 / Qwen 类等），修复非 OpenAI 白名单模型（Qwen3、GLM、Kimi 等）思考模式设置被静默丢弃的问题。

### 稳定性与健壮性

- **多窗口数据安全**：同一账号开两个窗口不再静默损坏数据（settings 乒乓覆盖、聊天消息丢失）。新增乐观锁 + 冲突检测，藏在 `multiWindow.enabled` 配置开关后（默认关，关闭时行为与旧版字节一致）。版本过期返回 HTTP 409 `conflict` 而非静默覆盖，前端提供「重载 / 强制覆盖 / 取消」选项。
- **端口占用自动回退**：配置端口被占用时，启动按后续端口顺序重试（最多 100 个），不再直接启动失败。默认开启（`enableAutoPortFallback`）。
- **怠惰加载默认开启**：`performance.lazyLoadCharacters` 默认值由 `false` 改为 `true`，缓解角色列表过大时的首屏序列化卡顿。

### 精简与优化

- 移除未使用的扩展（caption、gallery、translate 等）及其对应的后端端点、video generation 代码，减小体积、降低维护面（早期版本移除的 regex、tts、stable-diffusion 扩展后续已恢复）。
- 优化 PNG 角色卡元数据处理逻辑，修复角色列表空白状态问题。
- 移除 `getEntitiesList` 的内存缓存以修正过期结果问题。

完整变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 📦 系统要求

- [Node.js](https://nodejs.org/) **>= 20**（推荐 LTS 版本）
- [Git](https://git-scm.com/)（用于克隆与更新）
- 可选：[Docker](https://www.docker.com/)（容器化部署）

---

## 🚀 快速开始

```bash
# 1. 克隆仓库
git clone https://github.com/JiYeHuanXiang/sillytavern-patch.git
cd sillytavern-patch

# 2. 安装依赖（生产模式）
npm install --omit=dev --ignore-scripts

# 3. 启动
node server.js
```

启动后默认在 **http://localhost:8000** 打开管理界面。

### 各平台启动脚本

| 平台 | 命令 / 脚本 |
|------|------------|
| Windows | 双击 `Start.bat`，或运行 `UpdateAndStart.bat`（更新并启动） |
| Linux / macOS / Termux | `bash start.sh` |
| Fork 维护者（Windows） | `UpdateForkAndStart.bat`——自动拉取上游变更并入 fork，详见 [Update-Instructions.txt](Update-Instructions.txt) |

### Docker

仓库已附带 `docker/docker-compose.yml` 与 `Dockerfile`，可一键容器化部署：

```bash
cd docker
docker compose up -d
```

具体挂载与配置参见 [docker/docker-compose.yml](docker/docker-compose.yml)。

---

## ⚙️ 配置

主配置文件为 [`config.yaml`](config.yaml)，常用项：

- `port`：监听端口（默认 `8000`）
- `whitelistMode` / `whitelist`：IP 白名单，默认仅允许本机访问
- `listen`：是否监听所有网卡（默认 `false`，仅本机）
- `performance.characterListConcurrency`：角色卡扫描并发数
- `performance.lazyLoadCharacters`：怠惰加载角色列表以减少首屏卡顿（默认 `true`）
- `enableAutoPortFallback`：端口被占用时自动重试后续端口（默认 `true`）
- `multiWindow.enabled`：开启多窗口乐观锁保护，防止多标签页数据丢失（默认 `false`）
- `securityOverride` / `disableCsrfProtection`：安全相关开关，**请谨慎使用**

> 首次启动会自动在 `data/` 下创建用户数据目录（默认用户 `default-user`），角色卡放在 `data/default-user/characters/`，支持子目录。

更完整的配置说明参见 [SillyTavern 官方文档](https://docs.sillytavern.app/)。

### 修复历史遗留的聊天目录

如果之前用文件管理器把角色卡移进子目录，旧聊天会留在原路径、对卡片不可见。内置维护脚本可以按文件名把孤立聊天目录重新挂回对应角色卡：

```bash
# 只读预览：列出映射、冲突改名和无法匹配的目录
node scripts/repair-moved-character-chats.mjs --data data/default-user

# 执行迁移：先逐文件备份并写 journal，再移动
node scripts/repair-moved-character-chats.mjs --data data/default-user --apply

# 需要时按 journal 回滚
node scripts/repair-moved-character-chats.mjs --rollback data/default-user/_repair-backups/<时间戳>/journal.json
```

执行 `--apply` 前请关闭 SillyTavern，并先完整备份 `data/default-user`。目标目录已有同名聊天时不会覆盖任何文件，而是把搬入的旧聊天改名为 `原名 (旧聊天 <时间>).jsonl`，两边都能在聊天列表里识别。

---

## 🔄 更新

本仓库克隆自 Git，更新非常简单：

```bash
# 拉取最新代码并安装依赖
git pull
npm install --omit=dev --ignore-scripts
node server.js
```

Windows 用户可直接运行 `UpdateAndStart.bat`。

> 如果你维护了自己的 fork，使用 `UpdateForkAndStart.bat` 可从上游（`upstream`）rebase 最新改动并入本地分支。

---

## 📁 项目结构

```
sillytavern-patch/
├── public/              # 前端静态资源（UI、脚本、样式）
├── src/                 # 后端源码
├── data/                # 用户数据目录
│   └── default-user/
│       └── characters/  # 角色卡目录（支持无限层级子目录）
├── docker/              # Docker 相关配置
├── config.yaml          # 服务配置
├── server.js            # 入口文件
└── package.json
```

---

## ⚠️ 已知限制与说明

- **非官方分支**：本仓库不承诺与上游保持同步更新，也不承诺兼容上游的所有扩展与插件。
- **部分扩展已被移除**：caption、gallery、translate 等扩展及对应后端端点已删除，依赖这些功能的用户请使用上游版本。
- **模型适配范围有限**：思考模式开关主要针对 DeepSeek 验证，其它国内模型（如 Qwen）为按需适配，未做全面回归测试。
- **安全性**：默认仅监听本机；如需对外暴露请务必配置 `listen`、白名单、CSRF 及 Basic Auth，并评估风险。

---

## 🗺️ 发展说明

- **跟随上游**：我们会尽量跟进 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 官方的版本更新，但作为补丁版，需要在此基础上重新适配定制功能，因此**不可避免地存在一定时间的落后**，无法保证与上游 release 同步发布。
- **更新节奏**：以「功能可用、基本稳定」为前提推进，不承诺固定的发布周期。重大上游更新会评估合并成本与冲突后决定是否跟进。
- **反馈与需求**：本分支虽基于个人使用需求制作，但我们**仍欢迎问题反馈与合理的功能建议**。遇到 Bug 请提 Issue 并附上复现步骤与日志；功能建议请说明使用场景与预期效果，我们会在精力范围内评估实现。
- **维护优先级**：定制功能（国内模型思考模式、角色卡子目录等）的稳定性优先级高于新功能堆叠；与上游冲突时，以保留定制功能为前提做最小化调整。

---

## 🤝 贡献

欢迎提 Issue 与 Pull Request。开发环境与代码规范请参考 [CONTRIBUTING.md](CONTRIBUTING.md)（沿用上游指南，语言以英文为主）。

基本开发流程：

```bash
git clone <your-fork>
cd sillytavern-patch
npm install          # 安装全部依赖（含 dev）
npm run lint         # 代码检查
```

---

## 📜 许可证

本项目继承上游 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 采用的 **GNU Affero General Public License v3.0 (AGPL-3.0)**，详见 [LICENSE](LICENSE)。

> 网络服务使用者同样受 AGPL-3.0 约束，修改后的代码须按许可证条款公开。

### 关于我们修改部分的额外授权

需要说明的是：项目整体因继承上游而受 AGPL-3.0 约束，这是许可证要求，并非我们的本意选择。我们偏爱开放、宽松的协议。

**对于本仓库新增/修改的部分**，我们在 AGPL-3.0 之外额外授予如下许可：

- 你可以将其视为 **MIT** 或 **BSD** 中的任意一种来使用——选择对你最宽松、最方便的一种即可。
- 换言之，我们对这部分内容**不施加任何额外限制**，仅需在分发时保留原作者署名。

> ⚠️ 以上额外授权**仅适用于本 fork 新增或修改的代码与内容**。上游 SillyTavern 的原始代码仍严格遵循 AGPL-3.0，不可降级。若你仅需复用我们改动的片段（不涉及上游代码），可按上述宽松条款使用；若涉及完整项目或上游代码，则整体仍须遵循 AGPL-3.0。

---

## 🙏 致谢

本项目基于 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 开发，衷心感谢原作者及社区贡献者的杰出工作。
