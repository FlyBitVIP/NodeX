#!/bin/bash
# macOS 默认只绑定 127.0.0.1。多地址竞速、故障切换与局域网监听测试需要
# 在同一端口使用多个回环 IP，不能用公网或真实网卡地址代替这些测试端点。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[[ "$(uname -s)" == Darwin && "$EUID" != 0 ]] || {
  echo "请在 macOS 上以普通用户运行，仅添加和恢复回环地址时使用 sudo。" >&2
  exit 1
}

added=()
cleanup() {
  local status=$? address i
  trap - EXIT HUP INT TERM
  for ((i=0; i<${#added[@]}; i++)); do
    address="${added[$i]}"
    if ! sudo /sbin/ifconfig lo0 -alias "$address"; then
      echo "未能恢复回环地址 $address" >&2
      status=1
    fi
  done
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

# 1～5 是首批入口，11～15 是 TTL 过期后的新一批，9 用于模拟失败。
# 只记录本次成功添加的地址，保留测试前已经存在的配置。
original=$(/sbin/ifconfig lo0 | awk '$1 == "inet" {print $2}')
for suffix in 2 3 4 5 9 11 12 13 14 15; do
  address="127.0.0.$suffix"
  if grep -Fqx "$address" <<< "$original"; then
    continue
  fi
  sudo /sbin/ifconfig lo0 alias "$address" 255.255.255.255
  added+=("$address")
done

# 规则脚本的资源上限和多入口竞速都检查实际墙钟时间。仅在本次命令运行时
# 防止空闲休眠，不修改系统电源设置。分包串行，保留用例内部的并发和超时。
caffeinate -i -s go test -p 1 -count=1 -tags with_gvisor "$@" ./...
