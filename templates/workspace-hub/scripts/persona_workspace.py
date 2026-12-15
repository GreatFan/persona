#!/usr/bin/env python3
"""Manage unified base clones, Persona project worktrees, and Workspace Board cards."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import subprocess
import sys
import urllib.error
from urllib.parse import quote, urlsplit
import urllib.request
import uuid

DEFAULT_ROOT = Path(__file__).resolve().parents[1]
PERSONA_CONFIG_PATH = Path.home() / '.config/workspace-hub/persona.json'


def _host_set(config_key, env_key):
    raw_env = os.environ.get(env_key, '').strip()
    if raw_env:
        return {h.strip().lower() for h in raw_env.split(',') if h.strip()}
    cfg = read_json(PERSONA_CONFIG_PATH, {}) if PERSONA_CONFIG_PATH.is_file() else {}
    return {str(h).strip().lower() for h in (cfg.get(config_key) or []) if str(h).strip()}


def run(*args, cwd=None):
    result = subprocess.run(list(args), cwd=cwd, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip() or 'Command failed')
    return result.stdout.strip()


def git(path, *args):
    return run('git', '-C', str(path), *args)


def safe_name(value):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', value) or value.endswith('.lock'):
        raise ValueError(f'Invalid name: {value!r}')
    return value


def safe_project_name(value):
    if not re.fullmatch(r'[a-z0-9][a-z0-9._-]*', value) or value.endswith('.lock'):
        raise ValueError(f'Invalid project name (letters must be lowercase a-z): {value!r}')
    return value


def remote_identity(url):
    if url.startswith('/'):
        return 'local', str(Path(url).resolve()).removesuffix('.git')
    if '://' in url:
        parsed = urlsplit(url)
        if parsed.scheme not in {'https', 'http', 'ssh', 'git', 'file'}:
            raise ValueError('Unsupported Git URL scheme')
        if parsed.scheme == 'file':
            return 'local', str(Path(parsed.path).resolve()).removesuffix('.git')
        if parsed.password or (parsed.scheme in {'http', 'https'} and parsed.username):
            raise ValueError('Do not store credentials in repository URLs')
        host, path = (parsed.hostname or '').lower(), parsed.path.strip('/')
        if parsed.port:
            host += ':' + str(parsed.port)
        if parsed.query or parsed.fragment:
            raise ValueError('Use a Git clone URL without a query or fragment')
    else:
        match = re.fullmatch(r'(?:[^/@:]+@)?([^/:]+):(.+)', url)
        if not match:
            raise ValueError('Provide an SSH/HTTPS Git URL or a registered repository name')
        host, path = match[1].lower(), match[2].strip('/')
    if not host or not path or any(p in {'.', '..', ''} for p in path.split('/')):
        raise ValueError('Invalid repository URL')
    return host, path.removesuffix('.git')


def classify(url, kind='auto'):
    host, _ = remote_identity(url)
    if kind != 'auto':
        return kind
    if host == 'local':
        raise ValueError('Local repositories require an explicit --kind')
    internal_hosts = _host_set('internal_hosts', 'WORKSPACE_INTERNAL_HOSTS')
    return 'internal' if host.split(':')[0] in internal_hosts else 'external'


def clone_url(url):
    """Rewrite configured internal HTTP(S) homepage URLs to SSH clone URLs."""
    if url.startswith(('https://', 'http://')):
        parsed = urlsplit(url)
        ssh_hosts = _host_set('ssh_rewrite_hosts', 'WORKSPACE_SSH_HOSTS') | _host_set('internal_hosts', 'WORKSPACE_INTERNAL_HOSTS')
        if parsed.hostname and parsed.hostname.lower() in ssh_hosts and not parsed.port:
            _, path = remote_identity(url)
            return f'git@{parsed.hostname.lower()}:{path}.git'
    return url


def read_json(path, fallback):
    return json.loads(path.read_text()) if path.exists() else fallback


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.tmp-' + uuid.uuid4().hex)
    temp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n')
    temp.replace(path)


def contained(root, relative):
    path = root / relative
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError(f'Path escapes workspace: {relative}')
    return path


@contextmanager
def locked(root):
    root.mkdir(parents=True, exist_ok=True)
    with (root / '.workspace.lock').open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def registry(root):
    return read_json(root / 'repositories.json', {'version': 2, 'repositories': {}})


def projects_root(root):
    path = contained(root.parent, 'workspace')
    if path.is_symlink():
        raise ValueError('Projects root must not be a symlink')
    return path


def project_path(root, name):
    return contained(projects_root(root), safe_name(name))


def project_registry(root):
    return read_json(root / 'projects.json', {'version': 2, 'projects': {}})


def register_project(root, path, description='', number=None):
    data = project_registry(root)
    entry = {'path': os.path.relpath(path, root), 'description': description}
    prefix = re.match(r'^(\d+)-', path.name)
    if number:
        entry['number'] = str(number).zfill(2)
    elif prefix:
        entry['number'] = prefix[1]
    data['projects'][path.name] = entry
    write_json(root / 'projects.json', data)


def unregister_project(root, name):
    data = project_registry(root)
    if name not in data['projects']:
        raise RuntimeError('Project is not registered')
    del data['projects'][name]
    write_json(root / 'projects.json', data)


def resolve_project_name(root, reference):
    """Accept a registered project name, its two-digit number ('01'/'1'), or unique unnumbered slug."""
    projects = project_registry(root)['projects']
    if reference in projects:
        return reference
    norm_num = reference.zfill(2) if reference.isdigit() else reference
    matches = [name for name, entry in projects.items() if (entry or {}).get('number') == norm_num]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise RuntimeError(f'Number {reference} matches several projects; use the full name')
    slug_matches = [name for name in projects if re.sub(r'^\d+-', '', name) == reference]
    if len(slug_matches) == 1:
        return slug_matches[0]
    if len(slug_matches) > 1:
        raise RuntimeError(f'Slug {reference} matches several projects; use the full name')
    raise RuntimeError(f'Unknown project: {reference}')


def numbered_project_name(root, name):
    """Prefix new projects with a two-digit ordinal (Scheme A) for fast references."""
    safe_project_name(name)
    if re.match(r'^\d{2,}-', name):
        return name
    used = []
    for existing, entry in project_registry(root)['projects'].items():
        match = re.match(r'^(\d+)-', existing)
        if match:
            used.append(int(match[1]))
        recorded = (entry or {}).get('number')
        if recorded and str(recorded).isdigit():
            used.append(int(recorded))
    container = projects_root(root)
    if container.is_dir():
        for child in container.iterdir():
            match = re.match(r'^(\d+)-', child.name)
            if match:
                used.append(int(match[1]))
    return f'{max(used, default=0) + 1:02d}-{name}'


def initialize_project_boundary(root, path):
    """Prepare a pure-folder project boundary (no project-root .git) with validation guardrails."""
    (path / '.validation').mkdir(exist_ok=True)
    (path / 'docs').mkdir(exist_ok=True)
    rules = root / 'templates/project-scope.md'
    agents = path / 'AGENTS.md'
    if rules.is_file() and agents.is_file():
        text = agents.read_text()
        if '## 工作空间边界（Persona 规范）' not in text:
            agents.write_text(text.rstrip() + '\n\n' + rules.read_text())
    skill = path / '.agents/skills/code-validation'
    if not (skill / 'SKILL.md').exists():
        skill.mkdir(parents=True, exist_ok=True)
        (skill / 'SKILL.md').write_text(
            '---\nname: code-validation\n'
            'description: 在当前主工程内部创建和回收临时验证 worktree，用于基线对照、门禁复现和临时编译；不创建同级主工程。\n'
            '---\n\n# 工程内验证\n\n'
            '先读本工程 `AGENTS.md`、`workspace.json` 及管理中心 `~/workspace-hub/AGENTS.md`。\n'
            '使用 `python3 ~/workspace-hub/scripts/persona_workspace.py` 的 `validation-run` / `validation-create` / '
            '`validation-add` / `validation-remove` 命令。\n'
            '验证工程只能放本工程 `.validation/<名称>/`，不得在工程外创建主工程、源码副本或验证 worktree。\n'
            '优先 `validation-run`，成功或失败退出后均自动回收，日志写入本工程 `build/validation/`。\n'
            '手动创建时必须在验证结束后运行 `validation-remove`；有修改或新提交先在主工程保存，不能强删。\n'
        )


def enforce_project_scope(root, args):
    """Prevent a project-scoped agent from escaping its own project while allowing Main Chat / hub CLI."""
    if args.command in {'list', 'agent-list'}:
        return
    cwd = Path.cwd().resolve()
    container = projects_root(root).resolve()
    if cwd.is_relative_to(container):
        relative = cwd.relative_to(container)
        if not relative.parts:
            raise RuntimeError('Do not run workspace mutations directly from the workspace container')
        owner = relative.parts[0]
        if args.command in {'create', 'delete', 'agent-start', 'agent-send'}:
            raise RuntimeError('Project agents cannot create/delete peer projects or orchestrate workspace agents; run from Persona Main Chat or workspace-hub')
        target = getattr(args, 'project', None)
        if target:
            resolved = resolve_project_name(root, target)
            if resolved != owner:
                raise RuntimeError('Cannot mutate a workspace outside the current owning project')
        if '.validation' in relative.parts[1:] and args.command in {'validation-create', 'validation-run'}:
            raise RuntimeError('Validation workspaces cannot create nested validation workspaces')


def persona_config():
    cfg = read_json(PERSONA_CONFIG_PATH, {}) if PERSONA_CONFIG_PATH.is_file() else {}
    hub_url = (os.environ.get('PERSONA_HUB_URL') or cfg.get('hub_url') or '').rstrip('/')
    token = os.environ.get('PERSONA_HUB_TOKEN') or cfg.get('token') or ''
    machine_id = os.environ.get('PERSONA_MACHINE_ID') or cfg.get('machine_id') or 'mac'
    manager = os.environ.get('PERSONA_MANAGER') or cfg.get('manager') or 'assistant'
    return {'hub_url': hub_url, 'token': token, 'machine_id': machine_id, 'manager': manager}


def _persona_api(cfg, method, path, body=None, timeout=8):
    url = cfg['hub_url'] + path
    headers = {
        'Authorization': f'Bearer {cfg["token"]}',
        'X-Persona-Manager': cfg['manager'],
        'Content-Type': 'application/json',
    }
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    ctx = ssl._create_unverified_context()
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=timeout) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw.strip() else {'ok': True}
    except urllib.error.HTTPError as err:
        detail = ''
        try:
            detail = err.read().decode().strip()
        except Exception:
            pass
        raise RuntimeError(f'Persona API {method} {path} failed ({err.code}): {detail or err.reason}') from err


def _require_persona_config():
    cfg = persona_config()
    if not cfg['hub_url'] or not cfg['token']:
        raise RuntimeError(f'Persona Hub config not found at {PERSONA_CONFIG_PATH}')
    return cfg


def ensure_agy_trusted_workspace(project_dir):
    """Add project_dir to ~/.gemini/antigravity-cli/settings.json trustedWorkspaces when present."""
    settings_path = Path.home() / '.gemini/antigravity-cli/settings.json'
    if not settings_path.is_file():
        return False
    try:
        data = json.loads(settings_path.read_text())
        trusted = data.get('trustedWorkspaces')
        if not isinstance(trusted, list):
            trusted = []
        norm = str(Path(project_dir).resolve())
        if norm in trusted:
            return False
        trusted.append(norm)
        data['trustedWorkspaces'] = trusted
        settings_path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n')
        return True
    except Exception:
        return False


def _session_belongs_to_dir(session, target_dir):
    target = Path(target_dir).resolve()
    for key in ('cwd', 'workspace_cwd', 'worktree', 'repo_root'):
        val = session.get(key)
        if not val:
            continue
        try:
            p = Path(val).resolve()
        except OSError:
            continue
        if p == target or p.is_relative_to(target):
            return True
    return False


def list_project_agents(root, project=None, include_all=False):
    cfg = _require_persona_config()
    raw = _persona_api(cfg, 'GET', '/api/v1/sessions', timeout=15)
    rows = raw.get('sessions') if isinstance(raw, dict) else raw
    rows = rows or []

    reg = project_registry(root)['projects']
    if project:
        resolved = resolve_project_name(root, project)
        targets = [(resolved, (root / reg[resolved]['path']).resolve())]
    else:
        targets = [(name, (root / entry['path']).resolve()) for name, entry in sorted(reg.items())]

    matched = []
    for s in rows:
        if s.get('machine_id') != cfg['machine_id']:
            continue
        if s.get('assistant') or s.get('is_subagent') or s.get('deleted'):
            continue
        if not include_all and s.get('archived'):
            continue
        owner = None
        for name, pdir in targets:
            if _session_belongs_to_dir(s, pdir):
                owner = name
                break
        if owner is None:
            continue
        matched.append({
            'project': owner,
            'machine_id': s.get('machine_id'),
            'session_id': s.get('session_id'),
            'title': s.get('title') or '',
            'status': s.get('status') or s.get('state') or '',
            'agent': s.get('agent') or s.get('launcher') or '',
            'model': s.get('model') or '',
            'cwd': s.get('cwd') or '',
            'archived': bool(s.get('archived')),
            'updated_at': s.get('updated_at') or s.get('state_since') or '',
        })
    matched.sort(key=lambda item: item['updated_at'], reverse=True)
    return {'machine_id': cfg['machine_id'], 'project': targets[0][0] if project else None, 'agents': matched}


def start_project_agent(
    root,
    project,
    prompt='',
    prompt_file=None,
    launcher='agy',
    model=None,
    effort=None,
    permission_mode='bypassPermissions',
    title=None,
    async_start=False,
    allow_duplicate=False,
):
    cfg = _require_persona_config()
    proj_name = resolve_project_name(root, project)
    entry = project_registry(root)['projects'][proj_name]
    project_dir = (root / entry['path']).resolve()
    if not project_dir.is_dir():
        raise RuntimeError(f'Project directory does not exist: {project_dir}')

    if prompt_file:
        prompt = Path(prompt_file).expanduser().read_text()

    if not allow_duplicate:
        existing = list_project_agents(root, proj_name, include_all=False)['agents']
        if existing:
            ids = ', '.join(a['session_id'] for a in existing)
            raise RuntimeError(
                f'Project {proj_name} already has active workspace agent(s): {ids}. '
                f'Use `agent-send {proj_name}` to message it, or pass `--allow-duplicate` to launch another.'
            )

    if launcher == 'agy':
        ensure_agy_trusted_workspace(project_dir)

    body = {
        'machine_id': cfg['machine_id'],
        'cwd': str(project_dir),
        'launcher': launcher,
        'agent_type': launcher,
        'prompt': prompt or '',
        'tab_name': title or proj_name,
    }
    if permission_mode:
        body['permission_mode'] = permission_mode
    if model:
        body['model'] = model
    if effort:
        body['effort'] = effort
    if async_start:
        body['async'] = True
    if prompt:
        body['client_msg_id'] = str(uuid.uuid4())

    resp = _persona_api(cfg, 'POST', '/api/v1/sessions', body, timeout=30)
    session_id = (
        resp.get('session_id')
        or (resp.get('session') or {}).get('session_id')
        or resp.get('id')
        or ''
    )
    return {
        'ok': True,
        'project': proj_name,
        'cwd': str(project_dir),
        'machine_id': cfg['machine_id'],
        'launcher': launcher,
        'session_id': session_id,
        'response': resp,
    }


def send_project_agent_message(root, project, message='', message_file=None, session_id=None):
    cfg = _require_persona_config()
    proj_name = resolve_project_name(root, project)
    if message_file:
        message = Path(message_file).expanduser().read_text()
    if not (message or '').strip():
        raise RuntimeError('Message text is required (use --message or --message-file)')

    target_sid = session_id
    if not target_sid:
        agents = list_project_agents(root, proj_name, include_all=False)['agents']
        if not agents:
            raise RuntimeError(
                f'No active workspace agent found for project {proj_name}. '
                f'Launch one first with `agent-start {proj_name}`.'
            )
        target_sid = agents[0]['session_id']

    path = f'/api/v1/sessions/{quote(cfg["machine_id"], safe="")}/{quote(target_sid, safe="")}/messages'
    resp = _persona_api(cfg, 'POST', path, {'text': message, 'client_msg_id': str(uuid.uuid4())}, timeout=20)
    return {
        'ok': True,
        'project': proj_name,
        'machine_id': cfg['machine_id'],
        'session_id': target_sid,
        'response': resp,
    }


def persona_register_card(cwd, title, column_id='doing', pinned=False):
    """Idempotently register or unarchive a card on Persona's Workspace Board; never raise."""
    cfg = persona_config()
    if not cfg['hub_url'] or not cfg['token']:
        return {'ok': False, 'error': f'Persona Hub config not found at {PERSONA_CONFIG_PATH}'}
    try:
        board = _persona_api(cfg, 'GET', '/api/v1/workspace-board')
        norm_cwd = str(Path(cwd).resolve())
        existing = next(
            (c for c in board.get('cards', [])
             if c.get('machine_id') == cfg['machine_id'] and str(Path(c.get('cwd', '')).resolve()) == norm_cwd),
            None,
        )
        if existing:
            patch = {}
            if existing.get('archived'):
                patch['archived'] = False
            if existing.get('title') != title:
                patch['title'] = title
            if pinned and not existing.get('pinned'):
                patch['pinned'] = True
            if patch:
                board = _persona_api(cfg, 'POST', '/api/v1/workspace-board', {
                    'revision': board['revision'],
                    'action': 'update_card',
                    'id': existing['id'],
                    **patch,
                })
            return {'ok': True, 'card_id': existing['id'], 'updated': bool(patch)}

        board = _persona_api(cfg, 'POST', '/api/v1/workspace-board', {
            'revision': board['revision'],
            'action': 'add_card',
            'machine_id': cfg['machine_id'],
            'cwd': norm_cwd,
            'title': title,
            'column_id': column_id,
        })
        added = [c for c in board.get('cards', [])
                 if c.get('machine_id') == cfg['machine_id'] and str(Path(c.get('cwd', '')).resolve()) == norm_cwd][-1]
        if pinned and not added.get('pinned'):
            board = _persona_api(cfg, 'POST', '/api/v1/workspace-board', {
                'revision': board['revision'],
                'action': 'update_card',
                'id': added['id'],
                'pinned': True,
            })
        return {'ok': True, 'card_id': added['id'], 'revision': board['revision']}
    except Exception as error:
        return {'ok': False, 'error': str(error)}


def persona_archive_project_cards(project_dir):
    """Archive all Persona Workspace Board cards belonging to a deleted project; never raise."""
    cfg = persona_config()
    if not cfg['hub_url'] or not cfg['token']:
        return {'ok': False, 'error': f'Persona Hub config not found at {PERSONA_CONFIG_PATH}'}
    try:
        board = _persona_api(cfg, 'GET', '/api/v1/workspace-board')
        target = Path(project_dir).resolve()
        archived_ids = []
        for card in list(board.get('cards', [])):
            if card.get('machine_id') != cfg['machine_id'] or card.get('archived'):
                continue
            cpath = Path(card.get('cwd', '')).resolve()
            if cpath == target or cpath.is_relative_to(target):
                board = _persona_api(cfg, 'POST', '/api/v1/workspace-board', {
                    'revision': board['revision'],
                    'action': 'update_card',
                    'id': card['id'],
                    'archived': True,
                    'pinned': False,
                })
                archived_ids.append(card['id'])
        return {'ok': True, 'archived_cards': archived_ids}
    except Exception as error:
        return {'ok': False, 'error': str(error)}


def default_branch(url):
    output = run('git', 'ls-remote', '--symref', url, 'HEAD')
    match = re.search(r'^ref: refs/heads/(.+)\tHEAD$', output, re.MULTILINE)
    if not match:
        raise RuntimeError('Remote HEAD has no default branch; inspect the remote before continuing')
    return match[1]


def get_repo(root, source, name=None, kind='auto', main_branch=None, follow_remote_default=False, full=False):
    if main_branch is not None and follow_remote_default:
        raise ValueError('--main-branch and --follow-remote-default cannot be combined')
    if main_branch == '':
        raise ValueError('Main branch cannot be empty; use --follow-remote-default to clear the override')
    data = registry(root)
    entries = data['repositories']
    known = entries.get(source)
    registered_name = source if known else None
    if not known:
        requested_identity = remote_identity(source)
        matches = [(alias, entry) for alias, entry in entries.items()
                   if remote_identity(entry['url']) == requested_identity]
        if len(matches) > 1:
            raise RuntimeError('Repository has duplicate registry records; inspect before continuing')
        if matches:
            registered_name, known = matches[0]
    if registered_name and name and name != registered_name:
        raise RuntimeError(f'Repository already registered as {registered_name}; use that name')
    url = known['url'] if known else clone_url(source)
    identity = remote_identity(url)
    name = safe_name(name or registered_name or identity[1].split('/')[-1])
    category = classify(url, kind if kind != 'auto' or not known else known['kind'])
    previous = entries.get(name)
    if previous and remote_identity(previous['url']) != identity:
        raise RuntimeError(f'{name} is registered to another repository; use --name')
    for alias, entry in entries.items():
        if alias != name and remote_identity(entry['url']) == identity:
            raise RuntimeError(f'Repository already registered as {alias}; use that name')
    relative = f'repos/{name}'
    path = contained(root, relative)
    remote_default = default_branch(url)
    override = main_branch if main_branch is not None else (known or {}).get('main_branch')
    if follow_remote_default:
        override = None
    branch = override or remote_default
    if run('git', 'check-ref-format', '--branch', branch) != branch:
        raise ValueError('Main branch must be a literal branch name')
    if override:
        run('git', 'ls-remote', '--exit-code', '--heads', url, f'refs/heads/{branch}')
    if path.exists():
        if path.is_symlink() or Path(git(path, 'rev-parse', '--show-toplevel')).resolve() != path.resolve():
            raise RuntimeError('Destination is not an independent base clone')
        if not (path / '.git').is_dir():
            raise RuntimeError('Base destination is a worktree/submodule, not a standalone clone')
        if remote_identity(git(path, 'remote', 'get-url', 'origin')) != identity:
            raise RuntimeError('Destination origin does not match requested repository')
        if git(path, 'status', '--porcelain=v1', '--untracked-files=all'):
            raise RuntimeError('Base clone has local changes; leave them intact')
        current = git(path, 'branch', '--show-current')
        changing_mainline = main_branch is not None or follow_remote_default
        if current != branch and not changing_mainline:
            raise RuntimeError(f'Base clone is not on configured main branch {branch}')
        if current != branch:
            expected = (known or {}).get('main_branch') or (known or {}).get('default_branch') or remote_default
            if current != expected:
                raise RuntimeError(f'Base clone is not on previously configured main branch {expected}')
        git(path, 'fetch', 'origin')
        target = f'refs/remotes/origin/{branch}'
        git(path, 'rev-parse', '--verify', target + '^{commit}')
        if current != branch:
            if git(path, 'rev-list', '--count', f'refs/remotes/origin/{current}..HEAD') != '0':
                raise RuntimeError('Base mainline has local commits; refusing to switch branches')
            local_target = git(path, 'for-each-ref', '--format=%(refname)', f'refs/heads/{branch}')
            if f'refs/heads/{branch}' in local_target.splitlines():
                if git(path, 'rev-list', '--count', f'{target}..refs/heads/{branch}') != '0':
                    raise RuntimeError('Target mainline has local commits; refusing to switch branches')
                git(path, 'switch', branch)
            else:
                git(path, 'switch', '--create', branch, '--track', f'origin/{branch}')
        ahead = git(path, 'rev-list', '--count', f'{target}..HEAD')
        if ahead != '0':
            raise RuntimeError('Base mainline has local commits; refusing to overwrite or merge them')
        git(path, 'merge', '--ff-only', target)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name('.clone-' + name + '-' + uuid.uuid4().hex[:8])
        try:
            clone = ['git', 'clone', '--branch', branch]
            if not full:
                clone.extend(['--depth', '1', '--no-single-branch'])
            clone.extend(['--', url, str(staging)])
            run(*clone)
            staging.rename(path)
        except Exception as error:
            raise RuntimeError(f'Clone failed; inspect any partial checkout at {staging}: {error}') from error
    if git(path, 'rev-parse', 'HEAD') != git(path, 'rev-parse', f'refs/remotes/origin/{branch}'):
        raise RuntimeError('Base mainline differs from fetched origin')
    entry = {**(previous or {}), 'url': url, 'kind': category, 'path': relative, 'default_branch': remote_default,
             'last_synced_commit': git(path, 'rev-parse', 'HEAD'),
             'last_synced_at': datetime.now(timezone.utc).isoformat()}
    if override:
        entry['main_branch'] = override
    else:
        entry.pop('main_branch', None)
    entries[name] = entry
    write_json(root / 'repositories.json', data)
    return {'name': name, 'absolute_path': str(path), **entry}


def create_project(root, name, description='', register_persona=True):
    safe_project_name(name)
    path = project_path(root, name)
    if path.exists():
        raise RuntimeError('Project already exists; inspect it and use add instead')
    (path / 'repos').mkdir(parents=True)
    data = {
        'version': 3,
        'name': name,
        'description': description,
        'project_kind': 'persona-workspace',
        'management_root': os.path.relpath(root, path),
        'validation_root': '.validation',
        'node': {'kind': 'folder', 'path': str(path)},
        'repositories': {},
    }
    write_json(path / 'workspace.json', data)
    (path / 'AGENTS.md').write_text(
        f'# {name}\n\n目标：{description or "按用户任务补充目标。"}\n\n'
        '仓库清单与创建基线见 `workspace.json`，源码位于 `repos/`。\n'
        '进入各仓先读其 `AGENTS.md` / `CLAUDE.md` 等入口。\n'
        '使用项目独立分支，构建输出各自隔离；不在基础仓（`~/workspace-hub/repos/`）中直接开发。\n'
    )
    initialize_project_boundary(root, path)
    register_project(root, path, description)
    result = {'name': name, 'project': str(path)}
    if register_persona:
        result['persona'] = persona_register_card(path, title=name, column_id='doing', pinned=True)
    return result


def add_repo(root, project, name, ref=None, branch=None, read_only=False, *, validation=None, register_persona=True):
    safe_name(project)
    safe_name(name)
    if read_only and branch:
        raise ValueError('--read-only and --branch cannot be combined')
    entries = registry(root)['repositories']
    if name not in entries:
        raise RuntimeError(f'Repository {name!r} is not registered; get it with `repo` first')
    entry = entries[name]
    base = contained(root, entry['path'])
    path = validation_path(root, project, validation) if validation else project_path(root, project)
    manifest = path / 'workspace.json'
    if not manifest.is_file():
        raise RuntimeError('Create or register the project before adding worktrees')
    data = read_json(manifest, {})
    data.setdefault('repositories', {})
    destination = contained(path, f'repos/{name}')
    if destination.exists():
        if name not in data['repositories']:
            raise RuntimeError('Destination exists without a manifest record; inspect before retrying')
        expected = data['repositories'][name]
        if destination.is_symlink() or not (destination / '.git').is_file():
            raise RuntimeError('Destination is not the expected linked worktree')
        common = Path(git(destination, 'rev-parse', '--path-format=absolute', '--git-common-dir')).resolve()
        base_common = Path(git(base, 'rev-parse', '--path-format=absolute', '--git-common-dir')).resolve()
        if common != base_common:
            raise RuntimeError('Existing checkout belongs to a different base repository')
        if ref or branch or read_only:
            raise RuntimeError('Already attached; explicit version/mode changes require a separate operation')
        actual_branch = git(destination, 'branch', '--show-current') or None
        recorded_branch = expected.get('branch') or None
        if recorded_branch == actual_branch:
            return {'project': str(path), 'repository': name, 'already_exists': True}
        if recorded_branch is None or actual_branch is None:
            raise RuntimeError('Checkout mode differs from the manifest; inspect before retrying')
        expected['branch'] = actual_branch
        data['repositories'][name] = expected
        write_json(manifest, data)
        return {'project': str(path), 'repository': name, 'already_exists': True, 'synced_branch': actual_branch}
    if name in data['repositories']:
        raise RuntimeError('Manifest references a missing worktree; inspect git worktree list before repair')
    ref = ref or f'origin/{entry.get("main_branch") or entry["default_branch"]}'
    commit = git(base, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
    destination.parent.mkdir(parents=True, exist_ok=True)
    branch = None if read_only else branch or f'feat/{project}/{name}'
    if branch:
        run('git', 'check-ref-format', '--branch', branch)
        local_branches = git(base, 'for-each-ref', '--format=%(refname:short)', f'refs/heads/{branch}').splitlines()
        if branch in local_branches:
            git(base, 'worktree', 'add', str(destination), branch)
        else:
            git(base, 'worktree', 'add', '-b', branch, str(destination), commit)
    else:
        git(base, 'worktree', 'add', '--detach', str(destination), commit)
    repo_record = {
        'repository': name,
        'path': f'repos/{name}',
        'worktree': str(destination),
        'base_repository': entry['path'],
        'url': entry['url'],
        'role': 'reference' if read_only else 'development',
        'read_only': bool(read_only),
        'branch': branch,
        'base_ref': ref,
        'base_commit': commit,
    }
    data['repositories'][name] = repo_record
    write_json(manifest, data)
    res = {'project': str(path), 'repository': name, **repo_record}
    if not validation and register_persona:
        res['persona'] = persona_register_card(destination, title=f'{project} / {name}', column_id='doing', pinned=False)
    return res


def validation_path(root, project, name):
    owner = project_path(root, project)
    if not (owner / 'workspace.json').is_file():
        raise RuntimeError('Owning project does not exist')
    container = contained(owner, '.validation')
    if container.is_symlink():
        raise ValueError('Validation container must not be a symlink')
    path = contained(container, safe_name(name))
    if path.is_symlink():
        raise ValueError('Validation workspace must not be a symlink')
    return path


def create_validation(root, project, name, description=''):
    path = validation_path(root, project, name)
    if path.exists():
        raise RuntimeError('Validation workspace already exists; inspect before reuse')
    (path / 'repos').mkdir(parents=True)
    write_json(path / 'workspace.json', {
        'version': 3, 'name': name, 'description': description,
        'project_kind': 'validation', 'owner_project': project,
        'management_root': os.path.relpath(root, path), 'repositories': {}})
    (path / 'AGENTS.md').write_text(
        f'# Temporary validation: {name}\n\nOwner: {project}\n'
        'All work must stay inside the owning project. Remove this workspace after validation.\n'
        'Preserve required logs under the owner build/validation/ before removal.\n'
        'Do not create peer projects or nested validation workspaces.\n')
    return {'project': project, 'validation': str(path)}


def alternate_borrowers(root, checkout):
    """Find object stores that would lose a worktree-owned submodule donor."""
    admin = Path(git(checkout, 'rev-parse', '--path-format=absolute', '--git-dir')).resolve()
    checkout = checkout.resolve()
    borrowers = []
    directory = root / 'repos'
    if directory.is_dir():
        for base in directory.iterdir():
            common = base / '.git'
            if not common.is_dir():
                continue
            candidates = [common / 'objects/info/alternates']
            candidates.extend(common.glob('worktrees/*/modules/**/objects/info/alternates'))
            candidates.extend(common.glob('modules/**/objects/info/alternates'))
            for alternate in candidates:
                if not alternate.is_file() or alternate.resolve().is_relative_to(admin):
                    continue
                for line in alternate.read_text().splitlines():
                    donor = (alternate.parent.parent / line).resolve()
                    if donor.is_relative_to(admin) or donor.is_relative_to(checkout):
                        borrowers.append(str(alternate))
    return borrowers


def _resolve_repo_paths(root, project_dir, alias, entry):
    rel = entry.get('path') or f'repos/{alias}'
    repo = contained(project_dir, rel)
    base_rel = entry.get('base_repository') or f'repos/{entry.get("repository") or alias}'
    base = contained(root, base_rel)
    return repo, base


def delete_project(root, project, dry_run=False, sync_persona=True):
    """Remove one registered project while preserving repository branches in workspace-hub/repos."""
    safe_name(project)
    path = project_path(root, project)
    projects = project_registry(root)
    registered = projects['projects'].get(project)
    if not registered:
        raise RuntimeError('Project is not registered')
    expected = os.path.relpath(path, root)
    if registered.get('path') != expected:
        raise RuntimeError('Project registry path differs from the managed project path')
    if path.is_symlink() or not path.is_dir():
        raise RuntimeError('Project directory is missing or is not a managed directory')
    manifest = path / 'workspace.json'
    data = read_json(manifest, {})
    if data.get('project_kind') not in {'primary', 'persona-workspace'}:
        raise RuntimeError('Only a managed primary project can be deleted with this command')
    validation = contained(path, data.get('validation_root', '.validation'))
    if validation.is_symlink():
        raise RuntimeError('Validation root must not be a symlink')
    if validation.is_dir() and any(validation.iterdir()):
        raise RuntimeError('Project has validation workspaces; remove them before deletion')

    checkouts = []
    preserved = []
    for alias, entry in data.get('repositories', {}).items():
        safe_name(alias)
        repo, base = _resolve_repo_paths(root, path, alias, entry)
        if repo.is_symlink() or not (repo / '.git').is_file():
            raise RuntimeError(f'{alias} checkout is missing or not a linked worktree')
        if not (base / '.git').is_dir():
            raise RuntimeError(f'{alias} base repository is missing or not a standalone clone')
        common = Path(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).resolve()
        base_common = Path(git(base, 'rev-parse', '--path-format=absolute', '--git-common-dir')).resolve()
        if common != base_common:
            raise RuntimeError(f'{alias} checkout belongs to a different repository')
        if git(repo, 'status', '--porcelain=v1', '--untracked-files=all'):
            raise RuntimeError(f'{alias} has local changes; preserve them before project deletion')
        if alternate_borrowers(root, repo):
            raise RuntimeError(f'Another Git object store borrows {alias} objects; dissociate it before deletion')
        status = git(repo, 'submodule', 'status', '--recursive')
        if any(line and line[0] != '-' for line in status.splitlines()):
            dirty = git(repo, 'submodule', 'foreach', '--quiet', '--recursive',
                        'git status --porcelain=v1 --untracked-files=all')
            if dirty:
                raise RuntimeError(f'{alias} submodules have local changes; preserve them')
        branch = git(repo, 'branch', '--show-current')
        expected_branch = entry.get('branch')
        head = git(repo, 'rev-parse', 'HEAD')
        if expected_branch:
            if not branch or git(base, 'rev-parse', '--verify', f'refs/heads/{branch}^{{commit}}') != head:
                raise RuntimeError(f'{alias} current branch does not preserve its HEAD in the base repository')
            preserved.append({'repository': alias, 'branch': branch, 'commit': head})
        elif branch or (entry.get('base_commit') and head != entry.get('base_commit') and head != entry.get('detached_head')):
            raise RuntimeError(f'{alias} reference worktree contains commits or is not detached')
        checkouts.append((base, repo))

    if dry_run:
        return {'project': str(path), 'ready': True, 'preserved_branches': preserved}
    for base, repo in checkouts:
        git(base, 'worktree', 'remove', '--force', str(repo))
    shutil.rmtree(path)
    unregister_project(root, project)
    result = {'removed': str(path), 'preserved_branches': preserved}
    if sync_persona:
        result['persona'] = persona_archive_project_cards(path)
    return result


def remove_validation(root, project, name):
    path = validation_path(root, project, name)
    data = read_json(path / 'workspace.json', {})
    if data.get('project_kind') != 'validation' or data.get('owner_project') != project:
        raise RuntimeError('Not a validation workspace belonging to this project')
    checkouts = []
    for alias, entry in data['repositories'].items():
        repo, base = _resolve_repo_paths(root, path, alias, entry)
        if not (repo / '.git').is_file() or repo.is_symlink():
            raise RuntimeError('Validation checkout is missing or not a linked worktree')
        if git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') != git(
                base, 'rev-parse', '--path-format=absolute', '--git-common-dir'):
            raise RuntimeError('Validation checkout belongs to a different repository')
        if git(repo, 'status', '--porcelain=v1', '--untracked-files=all'):
            raise RuntimeError('Validation has local changes; preserve them before cleanup')
        if git(repo, 'branch', '--show-current'):
            raise RuntimeError('Validation cleanup only accepts detached reference worktrees')
        if git(repo, 'rev-parse', 'HEAD') != entry['base_commit']:
            raise RuntimeError('Validation contains new commits; preserve them before cleanup')
        if alternate_borrowers(root, repo):
            raise RuntimeError('Another Git object store borrows validation objects; dissociate it before cleanup')
        status = git(repo, 'submodule', 'status', '--recursive')
        if any(line and line[0] != '-' for line in status.splitlines()):
            dirty = git(repo, 'submodule', 'foreach', '--quiet', '--recursive',
                        'git status --porcelain=v1 --untracked-files=all')
            if dirty:
                raise RuntimeError('Validation submodules have local changes; preserve them')
        checkouts.append((base, repo))
    for base, repo in checkouts:
        git(base, 'worktree', 'remove', '--force', str(repo))
    shutil.rmtree(path)
    return {'removed': str(path)}


def run_validation(root, project, name, repository, argv, ref=None):
    if not argv:
        raise ValueError('Supply a validation command with --run')
    path = validation_path(root, project, name)
    owner = project_path(root, project)
    logs = contained(owner, f'build/validation/{safe_name(name)}-{uuid.uuid4().hex[:8]}')
    with locked(root):
        create_validation(root, project, name)
    logs.mkdir(parents=True)
    try:
        with locked(root):
            add_repo(root, project, repository, ref=ref, read_only=True, validation=name, register_persona=False)
        with (logs / 'command.log').open('w') as output:
            completed = subprocess.run(argv, cwd=path / 'repos' / repository,
                                       stdout=output, stderr=subprocess.STDOUT)
        result = {'return_code': completed.returncode, 'logs': str(logs),
                  'argv': argv, 'validation': str(path)}
        write_json(logs / 'result.json', result)
        return result
    finally:
        with locked(root):
            remove_validation(root, project, name)


def list_all(root):
    repos = registry(root).get('repositories', {})
    projects = project_registry(root).get('projects', {})
    return {
        'management_root': str(root),
        'projects_root': str(projects_root(root)),
        'projects': projects,
        'repositories': {
            k: {
                'kind': v.get('kind'),
                'path': v.get('path'),
                'main_branch': v.get('main_branch') or v.get('default_branch'),
            }
            for k, v in sorted(repos.items())
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=DEFAULT_ROOT)
    commands = parser.add_subparsers(dest='command', required=True)

    commands.add_parser('list', help='List registered projects and base repositories')

    repo = commands.add_parser('repo', help='Clone or fast-forward a base repository into repos/')
    repo.add_argument('source')
    repo.add_argument('--name')
    repo.add_argument('--kind', choices=['auto', 'internal', 'external'], default='auto')
    repo.add_argument('--full', action='store_true', help='Clone full history')
    mainline = repo.add_mutually_exclusive_group()
    mainline.add_argument('--main-branch', help='Persist a base mainline override and safely switch to it')
    mainline.add_argument('--follow-remote-default', action='store_true',
                          help='Clear the mainline override and safely follow the remote default')

    create = commands.add_parser('create', help='Create an independent numbered project under ~/workspace')
    create.add_argument('name')
    create.add_argument('--description', default='')
    create.add_argument('--no-persona', action='store_true', help='Skip registering card on Persona Workspace Board')

    delete = commands.add_parser('delete', help='Safely remove a registered project and archive Persona cards')
    delete.add_argument('project')
    delete.add_argument('--dry-run', action='store_true', help='Run all preflight checks without deleting')
    delete.add_argument('--no-persona', action='store_true', help='Skip archiving Persona Workspace Board cards')

    add = commands.add_parser('add', help='Attach an isolated worktree from workspace-hub/repos to a project')
    add.add_argument('project')
    add.add_argument('repository')
    add.add_argument('--ref')
    add.add_argument('--branch')
    add.add_argument('--read-only', action='store_true')
    add.add_argument('--no-persona', action='store_true', help='Skip registering child repo card on Persona board')

    vc = commands.add_parser('validation-create', help='Create a temporary validation workspace inside its owner')
    vc.add_argument('project')
    vc.add_argument('name')
    vc.add_argument('--description', default='')

    va = commands.add_parser('validation-add', help='Attach a detached reference to a validation workspace')
    va.add_argument('project')
    va.add_argument('name')
    va.add_argument('repository')
    va.add_argument('--ref')

    vr = commands.add_parser('validation-remove', help='Remove a clean owned validation workspace')
    vr.add_argument('project')
    vr.add_argument('name')

    vx = commands.add_parser('validation-run', help='Run a command in a detached worktree and clean up')
    vx.add_argument('project')
    vx.add_argument('name')
    vx.add_argument('repository')
    vx.add_argument('--ref')
    vx.add_argument('--run', dest='argv', nargs=argparse.REMAINDER, required=True)

    al = commands.add_parser('agent-list', help='List top-level Persona workspace agents (all or for one project)')
    al.add_argument('project', nargs='?', help='Optional project number, slug, or full name')
    al.add_argument('--all', dest='include_all', action='store_true', help='Include archived workspace agents')

    as_cmd = commands.add_parser('agent-start', help='Launch a top-level Persona workspace agent for a project')
    as_cmd.add_argument('project', help='Project number (e.g. 04), slug, or full name')
    as_cmd.add_argument('--prompt', default='', help='Initial prompt sent to the workspace agent')
    as_cmd.add_argument('--prompt-file', help='Read initial prompt from a file')
    as_cmd.add_argument('--launcher', default='agy', choices=['agy', 'claude', 'codex'], help='Agent engine (default: agy)')
    as_cmd.add_argument('--model', help='Optional model override (e.g. gemini-4-neon-high)')
    as_cmd.add_argument('--effort', help='Optional reasoning effort override (e.g. high)')
    as_cmd.add_argument('--permission-mode', default='bypassPermissions', help='Permission mode (default: bypassPermissions; pass "" to use engine default)')
    as_cmd.add_argument('--title', help='Optional session/tab title (defaults to project name)')
    as_cmd.add_argument('--async', dest='async_start', action='store_true', help='Return immediately while the agent starts in background')
    as_cmd.add_argument('--allow-duplicate', action='store_true', help='Launch even if the project already has an active workspace agent')

    am = commands.add_parser('agent-send', help='Send a message to an existing top-level Persona workspace agent')
    am.add_argument('project', help='Project number (e.g. 04), slug, or full name')
    am.add_argument('--message', default='', help='Message text to send')
    am.add_argument('--message-file', help='Read message text from a file')
    am.add_argument('--session-id', help='Target session_id (defaults to the project most recently active agent)')

    args = parser.parse_args()
    root = args.root.expanduser().resolve()
    try:
        enforce_project_scope(root, args)
        if args.command == 'list':
            print(json.dumps(list_all(root), indent=2, ensure_ascii=False))
            return 0
        if args.command == 'agent-list':
            print(json.dumps(list_project_agents(root, args.project, include_all=args.include_all), indent=2, ensure_ascii=False))
            return 0
        if args.command == 'agent-start':
            result = start_project_agent(
                root,
                args.project,
                prompt=args.prompt,
                prompt_file=args.prompt_file,
                launcher=args.launcher,
                model=args.model,
                effort=args.effort,
                permission_mode=args.permission_mode,
                title=args.title,
                async_start=args.async_start,
                allow_duplicate=args.allow_duplicate,
            )
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0
        if args.command == 'agent-send':
            result = send_project_agent_message(
                root,
                args.project,
                message=args.message,
                message_file=args.message_file,
                session_id=args.session_id,
            )
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0
        if args.command == 'validation-run':
            proj = resolve_project_name(root, args.project)
            result = run_validation(root, proj, args.name, args.repository, args.argv, args.ref)
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return result['return_code']
        with locked(root):
            if args.command == 'repo':
                result = get_repo(root, args.source, args.name, args.kind,
                                  args.main_branch, args.follow_remote_default, args.full)
            elif args.command == 'create':
                name = numbered_project_name(root, args.name)
                result = create_project(root, name, args.description, register_persona=not args.no_persona)
            elif args.command == 'delete':
                result = delete_project(root, resolve_project_name(root, args.project),
                                        dry_run=args.dry_run, sync_persona=not args.no_persona)
            elif args.command == 'add':
                result = add_repo(root, resolve_project_name(root, args.project), args.repository,
                                  args.ref, args.branch, args.read_only, register_persona=not args.no_persona)
            elif args.command == 'validation-create':
                result = create_validation(root, resolve_project_name(root, args.project),
                                           args.name, args.description)
            elif args.command == 'validation-add':
                result = add_repo(root, resolve_project_name(root, args.project), args.repository,
                                  ref=args.ref, read_only=True, validation=args.name, register_persona=False)
            else:
                result = remove_validation(root, resolve_project_name(root, args.project), args.name)
        print(json.dumps(result, indent=2, ensure_ascii=False))
    except (ValueError, RuntimeError, OSError) as error:
        print(f'Error: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
