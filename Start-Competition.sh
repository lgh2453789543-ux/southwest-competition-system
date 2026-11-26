#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"

PYTHON_BIN=${PYTHON:-python3}
if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
    echo "未找到 Python 3。请安装 Python 3.11 或更高版本后重试。" >&2
    exit 1
fi
if ! "$PYTHON_BIN" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)'; then
    echo "需要 Python 3.11 或更高版本。" >&2
    exit 1
fi

if [ ! -x .venv/bin/python ]; then
    echo "正在创建项目虚拟环境..."
    "$PYTHON_BIN" -m venv .venv
fi

if [ ! -x .venv/bin/python ]; then
    echo "虚拟环境创建失败。请确认 Python 安装包含 venv 模块。" >&2
    exit 1
fi

if [ ! -f .venv/requirements-installed.txt ] || ! cmp -s requirements.txt .venv/requirements-installed.txt; then
    echo "正在安装或更新项目依赖..."
    .venv/bin/python -m pip install -r requirements.txt
    cp requirements.txt .venv/requirements-installed.txt
fi

export APP_ENV=development
exec .venv/bin/python start_local.py "$@"
