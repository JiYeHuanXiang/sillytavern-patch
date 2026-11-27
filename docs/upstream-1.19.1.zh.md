# 上游 SillyTavern 1.19.1 更新整理与同步清单

- 上游仓库：`SillyTavern/SillyTavern`
- 版本：`1.19.1`（发布于 2026-11-19）
- 对比区间：`1.19.0...1.19.1`（tag 对 tag）
- 变更规模：10 个文件，+141 / −11（源码 +27/−6，测试 +92，CI +19/−2，版本元数据 +3/−3）
- 性质：安全与健壮性补丁版；无新功能、无依赖变更、无配置项变更
- 上游 `release` 分支当前头即 `82b64a45c`（1.19.1），此后无新提交

## 官方发布说明（译文）

> SillyTavern 1.19.1
>
> 一个小型补丁版本，包含安全与健壮性修复，建议所有用户更新。
>
> 修复：
>
> - 修复聊天消息与作者备注中 `<style>` 块的处理方式。此前构造内容（来自角色卡、导入的聊天或模型回复）可借机在应用中执行脚本。
> - 修复 CharX 与 BYAF 导入角色时的问题：当角色名不能作为文件夹名使用时，资源文件会被放到其它角色卡旁边，从而可能覆盖它们。
> - 修复用户备份与删除端点接受不存在用户 handle 的问题。
>
> 详细安全公告将随本版本发布。

## 变更构成

| 提交 | 类型 | 内容 | 文件 |
| --- | --- | --- | --- |
| `06bde939f` | CI | npm 发布工作流支持从已有 release tag 重试；发布前校验 tag 与 `package.json` 版本一致；`--allow-directory=all` 仅作用于 publish | `.github/workflows/npm-publish.yml` |
| `e8f6149af` | 安全 | `<style>` 块内容转义，防止提前闭合标签执行脚本 | `public/scripts/chats.js`、`tests/frontend/MessageStyleBlocks.e2e.js` |
| `c954e8f4e` | 安全 | CharX/BYAF 资源目录名守卫 | `src/charx.js`、`src/endpoints/characters.js`、`tests/charx-assets.test.js` |
| `bbf9b3239` | 健壮性 | 用户备份/删除端点校验用户存在，否则 404 | `src/endpoints/users-admin.js`、`src/endpoints/users-private.js` |
| `b0a66841e` | 合并 | PR #6233 合并提交（含上述三个修复） | — |
| `82b64a45c` | 发布 | 版本号 `1.19.0` → `1.19.1` | `package.json`、`package-lock.json` |

## 三项修复的技术细节

### 1. `<style>` 块内容转义（安全）

位置：`public/scripts/chats.js` → `decodeStyleTags()`

```diff
-            return `<style>${css.stringify(ast)}</style>`;
+            // The CSS is placed into HTML as text, so it must not be able to end the style element
+            const styleText = css.stringify(ast).replace(/<\//g, '<\\/');
+            return `<style>${styleText}</style>`;
```

角色卡、导入的聊天或模型回复中的 CSS 若包含 `</style><script>…`，可以提前结束样式元素并注入脚本。现在在 CSS 序列化后统一把 `</` 转义为 `<\/`：对 CSS 解析器仍是等价写法，但 HTML 解析器不会再把它当作结束标签。该函数同时服务于消息样式与作者备注样式。

### 2. CharX / BYAF 资源目录守卫（安全）

- `src/charx.js` → `persistCharXAssets()`：角色名非字符串、为空，或 `sanitize(name) !== name` 时直接跳过动画素材并输出告警。此前 `path.join(characters, characterFolder)` 在名字为空或为 `.`/`..` 时可能落到角色卡根目录。
- `src/endpoints/characters.js` → `importFromByaf()`：先算 `altImagesName = sanitize(card.name)`，不可用时跳过备用图标，避免图标写到角色卡目录本身、覆盖其它卡片文件。
- 测试：`tests/charx-assets.test.js` 覆盖空名、`.`、`..`、`a/b`、`../a`、`undefined`、`null` 共 8 个用例。

### 3. 用户备份/删除端点存在性校验（健壮性）

- `POST /api/users/delete`（`users-admin.js`）：`handle` 必须是非空字符串；`storage` 中查无此用户时返回 404，不再静默删除不存在的键。
- `POST /api/users/backup`（`users-private.js`）：`handle` 必须是非空字符串；既不是本人、存储中也不存在的用户返回 404，不再为空 handle 创建备份流。
- 原管理员/本人权限校验保持不变；备份自己的数据不受影响。

## 与本 fork 的同步状态

本地已在 `14f7c9863 fix(security): 同步上游 1.19.1 安全修复` 中落地全部代码修复与测试。

| 项目 | 上游提交 | 本地状态 | 说明 |
| --- | --- | --- | --- |
| `<style>` 转义 | `e8f6149af` | 已同步 | `chats.js` 仍有 fork 自有差异（+70/−26，样式前缀等）；该修复已落在 `decodeStyleTags()` 内 |
| CharX/BYAF 目录守卫 | `c954e8f4e` | 已同步 | `charx.js` 与 1.19.1 完全一致；`characters.js` 因角色卡子目录等改动差异较大（+442/−86），该 hunk 已正确落地 |
| 用户端点 404 | `bbf9b3239` | 已同步 | `users-admin.js`、`users-private.js` 与 1.19.1 完全一致 |
| `charx-assets` 单测 | `c954e8f4e` | 已同步 | 仅导入路径改为 `../src/charx.js`（本仓库 ESM 解析需要） |
| `MessageStyleBlocks` e2e | `e8f6149af` | 已同步 | 与上游一致 |
| npm 发布工作流 | `06bde939f` | 不同步（不适用） | 本 fork 在 `98c10ad7b` 清理了上游 CI，无 npm 发布流程 |
| 版本号 1.19.1 | `82b64a45c` | 已同步 | 版本号已更新为 `1.19.1-patch-4` |

## 底座同步执行记录（2026-11-28 已完成）

1. **版本号**已更新（沿用「底座切换 +1 patch」惯例）：
   - `package.json`、`package-lock.json`（2 处 version）→ `1.19.1-patch-4`；`package-lock.json` 中 `axios` 的 `1.19.0` 版本字段未动
   - `README.md`、`README.zh-CN.md` 徽章：`based on-SillyTavern 1.19.1`、`version-1.19.1--patch--4`
   - `CHANGELOG.md`：新增 `[1.19.1-patch-4] - 2026-11-28`，原 `[Unreleased]` 内容整体归档，并补充底座说明
2. **未搬** `.github/workflows/npm-publish.yml`（fork 已移除上游 CI）。
3. **package-lock**：仅改版本字段，未重装；依赖无增删。
4. 本次变更尚未提交（工作区改动 + 未跟踪文档保持原样）。

## 本地验证记录

- 全量单元测试：35 个套件 / 586 个用例通过（2026-11-28）
- `lint` / `typecheck`：本地 `node_modules` 未安装 devDependencies（缺少 `eslint` / `tsc`），未运行
- e2e `MessageStyleBlocks`：未运行（需要先启动本地服务，`ST_BASE_URL` 默认 `http://127.0.0.1:8000`）
- `tests/charx-assets.test.js`：8/8 通过（2026-11-27）
- 依赖：1.19.0 → 1.19.1 无任何 `dependencies` 变化

## 注意事项

- 本次「同步」实质是版本元数据归档：三个代码修复已在 1.19.0 底座上全部落地，不需要再做三方合并。
- `public/scripts/chats.js` 与 `src/endpoints/characters.js` 相对上游差异较大，未来整体 rebase 时勿整文件覆盖，需保留 fork 行为。
- 上游表示安全公告（GHSA）将随版本发布；如需在 CHANGELOG 引用公告编号，可后续补充。
