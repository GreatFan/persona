# workspace-hub — Persona 工作空间与统一仓库管理中心

`~/workspace-hub` 与 `~/workspace` 为同级双目录：
- `~/workspace-hub`：管理工具、规则、技能、清单，以及统一基础仓池 `~/workspace-hub/repos/`（不再区分 `CodeBase` / `CodeBaseThirdParty` 物理目录，内外网属性记录在 `repositories.json` 的 `kind` 字段中）。
- `~/workspace`：独立项目容器（无公共 `.git`，各项目根也不建 `.git`），每个项目通过 `repos/<repo>` 挂 `git worktree`。

## 核心规则

- **基础仓保持干净**：所有基础仓位于 `~/workspace-hub/repos/<name>`，只维护登记的 `main_branch`（未指定时跟随远端 `default_branch`），绝不在基础仓直接开发。
- **项目命名与编号约定（方案 A）**：项目名中的字母**必须全部小写**（仅允许 `a-z`、`0-9`、`-`、`_`、`.`），新项目默认自动补两位递增序号前缀（如 `02-rts-workbench`、`03-xxx`）；CLI 支持直接用编号（如 `01`、`02`）或完整名定位项目。
- **单一管理入口**：拉取/同步基础仓、建项目、挂 worktree、安全删项目、运行临时验证一律通过 `python3 ~/workspace-hub/scripts/persona_workspace.py` 执行，不手写裸 `git clone` 绕过登记。
- **Persona 看板与工作区 Agent 联动**：`create` 与 `add` 自动向 Persona Hub `/api/v1/workspace-board` 注册项目卡片与子仓卡片；`agent-start` / `agent-list` / `agent-send` 直接对接 Persona Hub `/api/v1/sessions` 拉起、查询与联络项目顶层工作区 Agent（严禁用临时子代理替代）；`delete` 通过安全预检后自动归档对应看板卡片并保留开发分支在基础仓中。
- **临时验证强制在项目内**：所有临时验证 worktree 只能放在所属项目 `.validation/<name>/`，优先 `validation-run` 自动回收，日志保留在所属项目 `build/validation/`。
- **删除前严检**：`delete` 与 `validation-remove` 必须校验未提交修改、未跟踪源码、子模块脏状态及 `alternates` 借用依赖，绝不强删丢代码。
