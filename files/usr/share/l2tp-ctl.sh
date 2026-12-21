#!/bin/sh
# Runtime actions for the LuCI VPN page. Output is a single JSON object.

json_escape() {
	printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

fail() {
	printf '{"ok":false,"error":"%s"}\n' "$(json_escape "$1")"
	exit 1
}

ok() {
	printf '{"ok":true}\n'
}

valid_id() {
	case "$1" in
		''|*[!A-Za-z0-9_]*) return 1 ;;
	esac
	[ "$(uci -q get "l2tp.$1")" = "instance" ] || return 1
	return 0
}

cmd="$1"
id="$2"

case "$cmd" in
	reconnect)
		valid_id "$id" || fail "找不到这个 VPN"
		[ "$(uci -q get "l2tp.$id.enabled")" = "0" ] && fail "这个 VPN 已停用，请先启用"
		ifdown "l2tp6_$id" >/dev/null 2>&1 || true
		ifdown "l2tp_$id" >/dev/null 2>&1 || true
		swanctl --terminate --ike "l2tp_$id" >/dev/null 2>&1 || true
		logger -t l2tp-ctl "reconnect $id"
		ok
		;;
	*)
		fail "不支持的操作"
		;;
esac
