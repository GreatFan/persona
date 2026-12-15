---
name: persona-workspace
description: 管理 Persona 多仓工作空间（~/workspace-hub 统一基础仓池与 ~/workspace 独立项目容器）：拉取/同步基础仓、创建带两位序号的独立项目并自动注册 Persona 工作流看板、为项目挂载隔离 git worktree、拉起/查看/发消息给项目顶层 Persona 工作区 Agent、运行自动回收的临时验证工程、安全删除项目。当用户要求新建项目、关联/拉取仓库、挂 worktree、启动/派发项目工作区 Agent、清理/删除项目或跑临时基线验证时使用。
---

# persona-workspace — Persona 工作空间与统一仓池管理

本机采用同级双目录架构：
- **管理中心与统一基础仓池**：`~/workspace-hub`（基础 clone 全部放在 `~/workspace-hub/repos/<name>`，不再按内外网拆目录；内外网仅记在 `repositories.json` 的 `kind` 字段中）。
- **独立项目容器**：`~/workspace`（无公共 `.git`，各项目根也不建 `.git`；源码挂在 `<project>/repos/<repo>` 的 `git worktree` 中）。
- **统一入口 CLI**：`python3 ~/workspace-hub/scripts/persona_workspace.py`

## 严禁绕过的边界

1. 绝不在 `~/workspace-hub/repos/<name>` 基础仓中直接开发或修改代码；所有开发必须通过项目内的 `git worktree` 进行。
2. 绝不手写 `git clone` 把重复全量仓库塞进 `~/workspace/<project>/repos/`；先用 `repo` 入池，再用 `add` 挂 worktree。
3. **拉起项目顶层工作区 Agent 严禁用 `invoke_subagent` 代替**：`invoke_subagent` 只是挂载在主对话下的临时子代理（不会出现在 Persona App 右侧「Agent」Tab，也无法长期驻留）；要给某个项目启动/派发长期驻留的顶层工作区 Agent，**必须使用 `persona_workspace.py agent-start` / `agent-send`**。
4. 临时对照/门禁/基线验证只能放在所属项目 `.validation/<name>/`，优先用 `validation-run` 自动回收，日志保留在所属项目 `build/validation/`。
5. 工作区项目 Agent 严禁创建同级主工程、删除项目或跨项目拉起/操控其它工作区 Agent；这些操作仅在用户明确要求时由 Persona 主会话或 `~/workspace-hub` 执行。

## 常用操作速查

### 1. 查看现有项目与基础仓
```bash
python3 ~/workspace-hub/scripts/persona_workspace.py list
```

### 2. 拉取或安全同步基础仓到 `~/workspace-hub/repos/<name>`
```bash
# 按已登记仓名或 Git URL 拉取 / fast-forward 同步
python3 ~/workspace-hub/scripts/persona_workspace.py repo <仓名或URL>

# 指定并持久化团队主线分支（优先于远端默认分支）
python3 ~/workspace-hub/scripts/persona_workspace.py repo <仓名> --main-branch <分支名>
```

### 3. 新建项目并挂接多个仓库（全小写 + 自动补两位编号 + 自动上 Persona 看板）
- **命名硬约束**：项目名中的字母**必须全部小写**（`a-z`、`0-9`、`-`、`_`、`.`）；若用户给了含大写字母的名称（如 `MyApp`），在调用 `create` 前先转为小写短横线形式（如 `my-app`）。
```bash
# 新建项目（自动补两位序号，例如 03-my-task，并自动注册并置顶到 Persona 工作流看板与主会话顶部）
python3 ~/workspace-hub/scripts/persona_workspace.py create <项目名> --description '<项目目标>'

# 挂接一个或多个仓库 worktree（支持直接用两位编号 03 或完整名定位项目）
python3 ~/workspace-hub/scripts/persona_workspace.py add 03 <仓名>
python3 ~/workspace-hub/scripts/persona_workspace.py add 03 <仓名> --branch feat/custom --ref origin/main
python3 ~/workspace-hub/scripts/persona_workspace.py add 03 <仓名> --read-only
```
- 如果用户提到的仓库尚未在 `~/workspace-hub/repositories.json` 中，先执行 `repo <URL>` 入池，再 `add`。
- `create` 与 `add` 均会自动把项目卡片与子仓卡片同步到 Persona `/api/v1/workspace-board`（凭据位于 `~/.config/workspace-hub/persona.json`）；如需离线跳过，传 `--no-persona`。

### 4. 拉起、查看与联络项目顶层工作区 Agent（Persona App 右侧独立展示）
- 通过 Persona Hub `POST /api/v1/sessions` 创建的是**顶层持久工作区 Agent**（会直接出现在 Persona App 对应项目的「Agent」Tab 中），与主对话临时子代理完全不同。
- 默认 `launcher=agy`、`permission-mode=bypassPermissions`，会自动把项目路径加入 `~/.gemini/antigravity-cli/settings.json` 的 `trustedWorkspaces`。
- 默认防重复：若项目下已有活跃工作区 Agent，会拒绝重复创建并提示改用 `agent-send`（确需多开时加 `--allow-duplicate`）。
```bash
# 查看所有或指定项目的顶层工作区 Agent
python3 ~/workspace-hub/scripts/persona_workspace.py agent-list
python3 ~/workspace-hub/scripts/persona_workspace.py agent-list 04

# 为项目拉起顶层工作区 Agent 并下发首条任务指令（支持 --prompt 或 --prompt-file）
python3 ~/workspace-hub/scripts/persona_workspace.py agent-start 04 \
  --prompt '请阅读 AGENTS.md 与 docs/ 下的文档，开始执行任务。'

# 可选指定引擎/模型/思考强度或异步返回
python3 ~/workspace-hub/scripts/persona_workspace.py agent-start 04 \
  --launcher agy --model gemini-4-neon-high --effort high \
  --prompt-file ~/workspace/04-xxx/docs/task.md --async

# 给已有工作区 Agent 发送后续消息（默认发给该项目最近活跃的 Agent，也可用 --session-id 指定）
python3 ~/workspace-hub/scripts/persona_workspace.py agent-send 04 --message '请汇报当前进展'
```

### 5. 项目内临时验证（自动创建与回收 detached worktree）
```bash
# 推荐：自动建 detached worktree → 跑命令 → 落盘日志到 build/validation/ → 安全删除 worktree
python3 ~/workspace-hub/scripts/persona_workspace.py validation-run 01 <验证名> <仓名> --ref <提交或分支> --run <命令...>

# 手动多仓验证（结束后必须执行 validation-remove）
python3 ~/workspace-hub/scripts/persona_workspace.py validation-create 01 <验证名>
python3 ~/workspace-hub/scripts/persona_workspace.py validation-add 01 <验证名> <仓名> --ref <提交>
python3 ~/workspace-hub/scripts/persona_workspace.py validation-remove 01 <验证名>
```

### 6. 安全删除项目（用户明确要求时）
```bash
# 先干跑预检（检查脏工作区、未跟踪源码、子模块、.validation 残留、alternates 借用）
python3 ~/workspace-hub/scripts/persona_workspace.py delete 03 --dry-run

# 预检通过后删除目录并自动归档 Persona 看板卡片（开发分支保留在 ~/workspace-hub/repos/ 中）
python3 ~/workspace-hub/scripts/persona_workspace.py delete 03
```
