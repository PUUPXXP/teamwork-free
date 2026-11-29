#!/usr/bin/env bash
# Teamwork Free — idempotent one-shot installer.
# Installs SKILL.md, scripts/ and web/ into ~/.gemini/config/skills/teamwork-free/
# while leaving any existing runtime data/ directory untouched.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/skills/teamwork-free"
SKILL_PATH="${TARGET_DIR}/SKILL.md"

say() { printf '%s\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

say "Teamwork Free installer"
say "  source : ${REPO_ROOT}"
say "  target : ${TARGET_DIR}"
say ""

# --- 0. Sanity checks on the source tree --------------------------------
[ -f "${REPO_ROOT}/SKILL.md" ] || die "找不到源文件 SKILL.md（请在仓库根目录运行本脚本）"
[ -d "${REPO_ROOT}/scripts" ] || die "找不到源目录 scripts/"
[ -d "${REPO_ROOT}/web" ] || die "找不到源目录 web/"

# --- 1. Node.js requirement --------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  die "未检测到 node 命令。Teamwork Free 零第三方依赖，但需要 Node.js >= 18，请先安装 Node.js。"
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 18 ]; then
  warn "当前 Node.js 版本为 $(node -v)，低于要求的 >= 18，运行期可能失败。"
else
  ok "Node.js $(node -v) 可用"
fi

# --- 2. Idempotent copy of payload files --------------------------------
mkdir -p "${TARGET_DIR}/scripts" "${TARGET_DIR}/web"

install -m 0644 "${REPO_ROOT}/SKILL.md" "${SKILL_PATH}"
# -R keeps scripts/core/, scripts/adapters/ and scripts/config/ alongside the CLI entrypoints.
cp -Rf "${REPO_ROOT}/scripts/." "${TARGET_DIR}/scripts/"
cp -Rf "${REPO_ROOT}/web/." "${TARGET_DIR}/web/"
ok "已安装 SKILL.md / scripts/ / web/"

# --- 3. Private data dir: never overwritten -----------------------------
if [ -d "${TARGET_DIR}/data" ]; then
  ok "检测到已有 data/ 运行数据，已原样保留（不覆盖）"
else
  mkdir -p "${TARGET_DIR}/data"
  ok "已创建空的 data/ 运行数据目录"
fi

# --- 4. Executable bits on the CLI entrypoints -------------------------
chmod +x "${TARGET_DIR}"/scripts/*.mjs
ok "已为 scripts/*.mjs 添加可执行权限"

# --- 5. Detect optional third-party CLIs -------------------------------
say ""
say "检查协作 CLI 安装状态："

MISSING_CLIS="0"

check_cli() {
  local label="$1"
  shift
  local bin
  for bin in "$@"; do
    if command -v "${bin}" >/dev/null 2>&1; then
      ok "${label} 已安装 (命令: $(command -v "${bin}"))"
      return 0
    fi
  done
  warn "${label} 未安装"
  MISSING_CLIS=$((MISSING_CLIS + 1))
  return 1
}

check_cli "豆包 CLI (doubao / DeepSeek V4.1 Flash 免费)" doubao || \
  say "      安装提示：请按官方文档安装豆包 CLI，确保终端可直接执行 \`doubao\`。"
check_cli "CodeBuddy CLI (codebuddy / 混元 4 Flash Free 免费)" codebuddy cbc || \
  say "      安装提示：请按官方文档安装 CodeBuddy CLI，确保终端可直接执行 \`codebuddy\`。"
check_cli "Codex CLI (codex / 两振升级兜底，可选)" codex || \
  say "      安装提示：Codex 仅在两个免费模型连续两次返工未过时才会用到，可稍后再装。"

# --- 6. Final summary ---------------------------------------------------
say ""
say "安装完成 ✅"
say "  技能入口 : ${SKILL_PATH}"
say "  实时看板 : node \"${TARGET_DIR}/scripts/server.mjs\"   →  http://127.0.0.1:8799"
say "  编排命令 : node \"${TARGET_DIR}/scripts/tf.mjs\" status"

if [ "${MISSING_CLIS}" -gt 0 ]; then
  warn "有 ${MISSING_CLIS} 个协作 CLI 尚未安装，装好后重新运行本脚本即可（重复执行安全幂等）"
else
  ok "全部协作 CLI 均已就绪"
fi
