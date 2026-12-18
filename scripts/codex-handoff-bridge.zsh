#!/bin/zsh -f
set -eu

# Computer Use 要求桌面端直接启动官方 Codex。让当前进程执行 Codex，另起 Node 转发消息。
# 保留桌面端的输入输出，给 Node 的 5、6 分别接上 Codex 的输出和输入。
# 必须关闭 zsh 的多重重定向，否则两端会互相等待，退出时也收不到管道关闭通知。
unsetopt multios
node=$1
shift
exec 3<&0 4>&1
coproc /usr/bin/env -i HOME="$HOME" "$node" "${0:a:r}.mjs" 5<&0 6>&1 0<&3 1>&4 3<&- 4>&-
exec "$@" <&p >&p 3<&- 4>&-
