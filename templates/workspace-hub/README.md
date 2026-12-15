# workspace-hub — Persona 多仓工作空间管理中心

```text
~/
├── workspace-hub/                    # 管理中心（独立 .git，忽略 repos/ 与本机清单）
│   ├── AGENTS.md
│   ├── README.md
│   ├── repositories.json             # 本机基础仓登记表（gitignored）
│   ├── projects.json                 # 本机正式项目索引（gitignored）
│   ├── scripts/persona_workspace.py  # 统一 CLI（自动对接 Persona 看板）
│   ├── skills/persona-workspace/     # 软链到 ~/.agents/skills/persona-workspace
│   ├── templates/
│   └── repos/<repo>/                 # 统一基础 clone 池（gitignored，不直接开发）
└── workspace/                        # 独立项目容器（无公共 .git，各项目根也无 .git）
    ├── 01-example-a/
    └── 02-example-b/
```

## 常用命令

```bash
# 查看已登记的基础仓与项目
python3 ~/workspace-hub/scripts/persona_workspace.py list

# 获取或安全快进同步基础仓到 ~/workspace-hub/repos/<name>
python3 ~/workspace-hub/scripts/persona_workspace.py repo <仓名或URL>
python3 ~/workspace-hub/scripts/persona_workspace.py repo <仓名> --main-branch <分支>

# 新建独立项目（自动分配两位序号 + 自动挂进 Persona 看板与主会话顶部）
python3 ~/workspace-hub/scripts/persona_workspace.py create <项目名> --description '目标'

# 给项目挂载一个或多个仓库 worktree（支持按编号 02 或全名指定项目）
python3 ~/workspace-hub/scripts/persona_workspace.py add 02 <仓名>
python3 ~/workspace-hub/scripts/persona_workspace.py add 02 <仓名> --branch feat/my-branch --ref origin/main

# 拉起、查看与联络项目顶层 Persona 工作区 Agent
python3 ~/workspace-hub/scripts/persona_workspace.py agent-list 02
python3 ~/workspace-hub/scripts/persona_workspace.py agent-start 02 --prompt '先读 AGENTS.md 和 docs/，再开始开发'
python3 ~/workspace-hub/scripts/persona_workspace.py agent-send 02 --message '请汇报当前进展'

# 项目内临时验证（自动创建 detached worktree、运行命令、落盘日志并安全回收）
python3 ~/workspace-hub/scripts/persona_workspace.py validation-run 02 <验证名> <仓名> --run <命令...>

# 安全删除项目（先预检，再删除目录并归档 Persona 看板卡片；分支保留在基础仓）
python3 ~/workspace-hub/scripts/persona_workspace.py delete 02 --dry-run
python3 ~/workspace-hub/scripts/persona_workspace.py delete 02
```

## Persona 看板连接配置

凭据存放在管理仓外的 `~/.config/workspace-hub/persona.json`（权限 `0600`，不入 Git），也可通过环境变量 `PERSONA_HUB_URL`、`PERSONA_HUB_TOKEN`、`PERSONA_MACHINE_ID`、`PERSONA_MANAGER` 覆盖；传 `--no-persona` 可显式跳过看板同步。
