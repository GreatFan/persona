## 工作空间边界（Persona 规范）

- 本工程位于 `~/workspace/` 独立项目容器内（与管理中心 `~/workspace-hub/` 同级），项目根本身不建公共 `.git`；正式源码位于 `repos/` 下各自的 Git worktree，构建输出彼此隔离。
- 管理根目录通过 `workspace.json` 的 `management_root` 解析（`../../workspace-hub`）；统一基础仓池位于 `~/workspace-hub/repos/`，不在基础仓中直接开发。
- agent 需要的临时门禁、基线、对照或基准工程只能创建在本工程 `.validation/<名称>/` 内，禁止在本工程外建立项目、源码副本或 worktree；不得在其它主工程或 `~/workspace` 顶层创建验证工程。
- 优先使用 `python3 ~/workspace-hub/scripts/persona_workspace.py validation-run` 自动创建并回收；手动使用 `validation-create` / `validation-add` 时，验证完成后必须执行 `validation-remove` 回收。
- 需要保留的日志移至本工程 `build/validation/`；有未提交修改、未跟踪源码或新提交时先在主工程妥善保存，不得强删或长期遗留。
- 本工程工作区 Agent 禁止创建同级主工程或操作其他主工程；新建/删除主工程须由用户明确要求并在 Persona 主会话或 `~/workspace-hub` 中执行。
- 进入具体源码仓先读其 `AGENTS.md` / `CLAUDE.md`，保留未提交修改，不自动 reset、stash 或清理其他任务。
