#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STUDIO_DIR="$ROOT_DIR/canvas-studio"
PORT="${PORT:-17371}"
HOST="${HOST:-0.0.0.0}"
MUSE_PY_PORT="${MUSE_PY_PORT:-18765}"
DATA_DIR="${DATA_DIR:-$ROOT_DIR/data}"
PY_DATA_DIR="${MUSE_PY_DATA_DIR:-$DATA_DIR/muse-py}"
PID_FILE="$DATA_DIR/.studio.pid"
LOG_FILE="$DATA_DIR/studio.log"
PY_PID_FILE="$DATA_DIR/.muse-py.pid"
PY_LOG_FILE="$DATA_DIR/muse-py.log"
PY_BRIDGE="$ROOT_DIR/unified_bridge.py"

usage() {
  cat <<'EOF'
muse-canvas 统一画布工作台（Python 调度后端 + MIT 无限画布前端/Node 服务端）一键启动脚本

用法:
  ./start.sh              前台启动统一工作台（同时启动 Python 桥接与 Node 0.0.0.0:17371）
  ./start.sh --bg         后台守护启动，日志输出至 data/studio.log 与 data/muse-py.log
  ./start.sh --build      强制重新构建 canvas-studio 前端与服务端后再启动
  ./start.sh --stop       同时停止 Node 工作台与 Python 桥接进程
  ./start.sh --status     查看运行状态与健康检查

环境变量:
  PORT=17371              统一对外监听端口（默认 17371）
  HOST=0.0.0.0            监听地址（默认 0.0.0.0）
  MUSE_PY_PORT=18765      内部 Python 桥接端口（仅绑定 127.0.0.1，默认 18765）
  DATA_DIR=./data         本地 SQLite、CAS 资产库与加密凭据目录（默认 ./data）
  MUSE_PY_DATA_DIR        Python 后端数据目录（默认 $DATA_DIR/muse-py）
  STUDIO_MASTER_KEY       可选：自定义 AES-256-GCM 单账号凭据加密主密钥
EOF
}

MODE="fg"
FORCE_BUILD=0

for arg in "$@"; do
  case "$arg" in
    --bg) MODE="bg" ;;
    --build) FORCE_BUILD=1 ;;
    --stop) MODE="stop" ;;
    --status) MODE="status" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $arg"; usage; exit 1 ;;
  esac
done

mkdir -p "$DATA_DIR" "$PY_DATA_DIR"

stop_pid_file() {
  local name="$1"
  local file="$2"
  if [[ -f "$file" ]]; then
    local pid
    pid="$(cat "$file")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.25
      done
      kill -9 "$pid" 2>/dev/null || true
      echo "已停止 ${name} (PID $pid)"
    else
      echo "${name} 进程 $pid 未运行"
    fi
    rm -f "$file"
  else
    echo "未找到 ${name} 的 PID 文件 ($file)"
  fi
}

if [[ "$MODE" == "stop" ]]; then
  stop_pid_file "Node 工作台" "$PID_FILE"
  stop_pid_file "Python 桥接服务" "$PY_PID_FILE"
  exit 0
fi

if [[ "$MODE" == "status" ]]; then
  if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "Node 工作台: 运行中 (PID $(cat "$PID_FILE"))"
  else
    echo "Node 工作台: 未通过 --bg 运行（可能在前台运行或已停止）"
  fi
  if [[ -f "$PY_PID_FILE" ]] && kill -0 "$(cat "$PY_PID_FILE")" 2>/dev/null; then
    echo "Python 桥接: 运行中 (PID $(cat "$PY_PID_FILE"), 127.0.0.1:${MUSE_PY_PORT})"
  else
    echo "Python 桥接: 未通过 --bg 运行（可能在前台运行或已停止）"
  fi
  echo -n "Node 健康检查: "
  curl -fsS "http://127.0.0.1:${PORT}/health" && echo "" || echo "失败 (http://127.0.0.1:${PORT}/health)"
  echo -n "Python 桥接检查: "
  curl -fsS "http://127.0.0.1:${PORT}/api/muse-py/health" && echo "" || echo "失败 (http://127.0.0.1:${PORT}/api/muse-py/health)"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未检测到 Node.js (>=22)" >&2
  exit 1
fi
if ! command -v pnpm >/dev/null 2>&1; then
  echo "错误: 未检测到 pnpm（可通过 corepack enable 或 npm i -g pnpm 安装）" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "错误: 未检测到 Python 3 (>=3.10)" >&2
  exit 1
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "警告: 未检测到 ffmpeg，视频拼接与合片导出接口将不可用" >&2
fi

cd "$STUDIO_DIR"

if [[ ! -d "$STUDIO_DIR/node_modules" ]]; then
  echo "[1/3] 安装 canvas-studio 依赖..."
  pnpm install --no-frozen-lockfile
fi

if [[ "$FORCE_BUILD" -eq 1 || ! -f "$STUDIO_DIR/apps/cli/dist/index.js" || ! -f "$STUDIO_DIR/apps/cli/dist/ui/index.html" ]]; then
  echo "[2/3] 构建 canvas-studio 前端与服务端..."
  pnpm run build:cli
fi

start_python_bridge() {
  if [[ -f "$PY_PID_FILE" ]] && kill -0 "$(cat "$PY_PID_FILE")" 2>/dev/null; then
    echo "Python 桥接服务已在运行 (PID $(cat "$PY_PID_FILE"))，监听 127.0.0.1:${MUSE_PY_PORT}"
    return 0
  fi
  echo "[3/3] 启动 Muse Python 统一桥接服务 (127.0.0.1:${MUSE_PY_PORT})..."
  nohup python3 "$PY_BRIDGE" --host 127.0.0.1 --port "$MUSE_PY_PORT" --data-dir "$PY_DATA_DIR" >"$PY_LOG_FILE" 2>&1 &
  local py_pid=$!
  echo "$py_pid" >"$PY_PID_FILE"
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${MUSE_PY_PORT}/api/healthz" >/dev/null 2>&1; then
      echo "Python 桥接服务已就绪 (PID $py_pid)"
      return 0
    fi
    sleep 0.25
  done
  echo "Python 桥接启动超时，请检查日志: $PY_LOG_FILE" >&2
  tail -n 30 "$PY_LOG_FILE" >&2 || true
  exit 1
}

export INFINITE_CANVAS_HOST="$HOST"
export INFINITE_CANVAS_ALLOW_REMOTE="1"
export MUSE_PY_PORT="$MUSE_PY_PORT"
export MUSE_PY_BASE_URL="http://127.0.0.1:${MUSE_PY_PORT}"

start_python_bridge

if [[ "$MODE" == "bg" ]]; then
  if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "Node 工作台已在运行 (PID $(cat "$PID_FILE"))，监听 ${HOST}:${PORT}"
    exit 0
  fi
  nohup node "$STUDIO_DIR/apps/cli/dist/index.js" serve --host "$HOST" --port "$PORT" --data-dir "$DATA_DIR" >"$LOG_FILE" 2>&1 &
  NEW_PID=$!
  echo "$NEW_PID" >"$PID_FILE"
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:${PORT}/api/muse-py/health" >/dev/null 2>&1; then
      echo "muse-canvas 统一工作台已在后台启动 (Node PID $NEW_PID, Python PID $(cat "$PY_PID_FILE"))"
      echo "统一入口: http://127.0.0.1:${PORT} (监听 ${HOST}:${PORT})"
      echo "原生 P5 调度台: http://127.0.0.1:${PORT}/py-console/"
      echo "日志文件: ${LOG_FILE} | ${PY_LOG_FILE}"
      exit 0
    fi
    sleep 0.25
  done
  echo "启动超时，请检查日志: $LOG_FILE" >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  exit 1
fi

cleanup_fg() {
  stop_pid_file "Python 桥接服务" "$PY_PID_FILE" >/dev/null 2>&1 || true
}
trap cleanup_fg EXIT INT TERM

node "$STUDIO_DIR/apps/cli/dist/index.js" serve --host "$HOST" --port "$PORT" --data-dir "$DATA_DIR"
