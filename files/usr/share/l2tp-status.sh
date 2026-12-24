#!/bin/sh
# Collect detailed status of all configured L2TP/IPsec instances as JSON.
. /usr/share/libubox/jshn.sh

STATE=/tmp/l2tp-manager.state

if [ ! -s "$STATE" ]; then
	/usr/share/l2tp-manager.sh sync >/dev/null 2>&1 || true
fi

SAS_ALL=$(swanctl --list-sas 2>/dev/null) || {
	sleep 1
	SAS_ALL=$(swanctl --list-sas 2>/dev/null)
}
CONNS_ALL=$(swanctl --list-conns 2>/dev/null) || {
	sleep 1
	CONNS_ALL=$(swanctl --list-conns 2>/dev/null)
}
V4_DEF=$(ip -4 route show default 2>/dev/null)
V6_DEF=$(ip -6 route show default 2>/dev/null)
ACT_V4=$(ip -4 route get 1.1.1.1 2>/dev/null | head -n 1)
ACT_V6=$(ip -6 route get 2400:3200::1 2>/dev/null | head -n 1)

parse_route_line() {
	local a b c d
	IFS='|' read -r a b c d <<EOF
$(printf '%s\n' "$1" | awk '{
	via = ""; dev = ""; src = ""; metric = "";
	for (i = 1; i <= NF; i++) {
		if ($i == "via") via = $(i + 1);
		if ($i == "dev") dev = $(i + 1);
		if ($i == "src") src = $(i + 1);
		if ($i == "metric") metric = $(i + 1);
	}
	printf "%s|%s|%s|%s\n", via, dev, src, metric;
}')
EOF
	R_VIA=$a; R_DEV=$b; R_SRC=$c; R_METRIC=$d
}

json_bool() {
	[ "$1" = "1" ] && json_add_boolean "$2" 1 || json_add_boolean "$2" 0
}

stat_val() {
	[ -r "$1" ] && cat "$1" 2>/dev/null || echo 0
}

parse_sa() {
	local conn="$1" block k v
	IKE_STATE=""; IKE_ID=""; IKE_VER=""; IKE_LOCAL_IP=""; IKE_LOCAL_PORT=""
	IKE_REMOTE_IP=""; IKE_REMOTE_PORT=""; IKE_PROPOSAL=""; IKE_ESTABLISHED=""; IKE_REKEY=""
	CHILD_STATE=""; CHILD_ID=""; CHILD_MODE=""; CHILD_PROPOSAL=""; CHILD_INSTALLED=""
	CHILD_IN_BYTES=""; CHILD_IN_PACKETS=""; CHILD_OUT_BYTES=""; CHILD_OUT_PACKETS=""
	CHILD_LOCAL=""; CHILD_REMOTE=""

	block=$(printf '%s\n' "$SAS_ALL" | awk -v c="$conn" '
		$0 ~ "^" c ":" { on = 1; print; next }
		on && /^[^ \t]/ { exit }
		on { print }
	')
	[ -n "$block" ] || return 0

	while IFS='|' read -r k v; do
		case "$k" in
			ike_id) IKE_ID=$v ;;
			ike_state) IKE_STATE=$v ;;
			ike_version) IKE_VER=$v ;;
			ike_local_ip) IKE_LOCAL_IP=$v ;;
			ike_local_port) IKE_LOCAL_PORT=$v ;;
			ike_remote_ip) IKE_REMOTE_IP=$v ;;
			ike_remote_port) IKE_REMOTE_PORT=$v ;;
			ike_proposal) IKE_PROPOSAL=$v ;;
			ike_established) IKE_ESTABLISHED=$v ;;
			ike_rekey_in) IKE_REKEY=$v ;;
			child_id) CHILD_ID=$v ;;
			child_state) CHILD_STATE=$v ;;
			child_mode) CHILD_MODE=$v ;;
			child_proposal) CHILD_PROPOSAL=$v ;;
			child_installed) CHILD_INSTALLED=$v ;;
			child_in_bytes) CHILD_IN_BYTES=$v ;;
			child_in_packets) CHILD_IN_PACKETS=$v ;;
			child_out_bytes) CHILD_OUT_BYTES=$v ;;
			child_out_packets) CHILD_OUT_PACKETS=$v ;;
			child_local) CHILD_LOCAL=$v ;;
			child_remote) CHILD_REMOTE=$v ;;
		esac
	done <<EOF
$(printf '%s\n' "$block" | awk '
	function emit(k, v) { printf "%s|%s\n", k, v }
	NR == 1 {
		match($0, /#[0-9]+/)
		emit("ike_id", substr($0, RSTART + 1, RLENGTH - 1))
		line = $0
		sub(/^[^,]*, /, "", line)
		split(line, a, ", ")
		emit("ike_state", a[1])
		emit("ike_version", a[2])
		next
	}
	/^  local  / {
		ep = $4; p = ep; sub(/^.*\[/, "", p); sub(/\]$/, "", p); ip = ep; sub(/\[.*/, "", ip)
		emit("ike_local_ip", ip); emit("ike_local_port", p); next
	}
	/^  remote / {
		ep = $4; p = ep; sub(/^.*\[/, "", p); sub(/\]$/, "", p); ip = ep; sub(/\[.*/, "", ip)
		emit("ike_remote_ip", ip); emit("ike_remote_port", p); next
	}
	/^  [A-Z0-9_-]+\// { emit("ike_proposal", $0); next }
	/^  established / {
		line = $0; sub(/^  established /, "", line)
		n = split(line, a, ", rekeying in ")
		emit("ike_established", a[1])
		if (n > 1) emit("ike_rekey_in", a[2])
		next
	}
	/^  [^ \t]+: #[0-9]+, reqid / {
		if ($0 ~ /, INSTALLED, /) {
			installed_child = 1
			match($0, /#[0-9]+/)
			emit("child_id", substr($0, RSTART + 1, RLENGTH - 1))
			line = $0
			sub(/^[^,]*, reqid [0-9]+, /, "", line)
			split(line, a, ", ")
			emit("child_state", a[1])
			emit("child_mode", a[2])
			emit("child_proposal", a[3])
		} else {
			installed_child = 0
		}
		next
	}
	installed_child && /^    installed / {
		line = $0; sub(/^    installed /, "", line)
		emit("child_installed", line)
		next
	}
	installed_child && /^    in / {
		if (match($0, /[0-9]+ bytes/)) { b = substr($0, RSTART, RLENGTH); sub(/ bytes/, "", b); emit("child_in_bytes", b) }
		if (match($0, /[0-9]+ packets/)) { b = substr($0, RSTART, RLENGTH); sub(/ packets/, "", b); emit("child_in_packets", b) }
		next
	}
	installed_child && /^    out / {
		if (match($0, /[0-9]+ bytes/)) { b = substr($0, RSTART, RLENGTH); sub(/ bytes/, "", b); emit("child_out_bytes", b) }
		if (match($0, /[0-9]+ packets/)) { b = substr($0, RSTART, RLENGTH); sub(/ packets/, "", b); emit("child_out_packets", b) }
		next
	}
	installed_child && /^    local  / {
		line = $0; sub(/^    local  /, "", line); emit("child_local", line); next
	}
	installed_child && /^    remote / {
		line = $0; sub(/^    remote /, "", line); emit("child_remote", line); next
	}
')
EOF
}

json_init
json_add_string time "$(date '+%Y-%m-%d %H:%M:%S')"

json_add_object global
parse_route_line "$ACT_V4"
json_add_object active_v4
json_add_string via "$R_VIA"
json_add_string dev "$R_DEV"
json_add_string src "$R_SRC"
json_add_string metric "$R_METRIC"
json_close_object
parse_route_line "$ACT_V6"
json_add_object active_v6
json_add_string via "$R_VIA"
json_add_string dev "$R_DEV"
json_add_string src "$R_SRC"
json_add_string metric "$R_METRIC"
json_close_object

json_add_array default_v4
while IFS='|' read -r via dev metric proto; do
	[ -n "$dev$via" ] || continue
	json_add_object ""
	json_add_string via "$via"
	json_add_string dev "$dev"
	json_add_string metric "${metric:-0}"
	json_add_string proto "$proto"
	json_close_object
done <<EOF
$(printf '%s\n' "$V4_DEF" | awk '{
	via = ""; dev = ""; metric = ""; proto = "";
	for (i = 1; i <= NF; i++) {
		if ($i == "via") via = $(i + 1);
		if ($i == "dev") dev = $(i + 1);
		if ($i == "metric") metric = $(i + 1);
		if ($i == "proto") proto = $(i + 1);
	}
	if (dev != "") printf "%s|%s|%s|%s\n", via, dev, metric, proto;
}')
EOF
json_close_array

json_add_array default_v6
while IFS='|' read -r via dev metric proto; do
	[ -n "$dev$via" ] || continue
	json_add_object ""
	json_add_string via "$via"
	json_add_string dev "$dev"
	json_add_string metric "${metric:-0}"
	json_add_string proto "$proto"
	json_close_object
done <<EOF
$(printf '%s\n' "$V6_DEF" | awk '{
	via = ""; dev = ""; metric = ""; proto = "";
	for (i = 1; i <= NF; i++) {
		if ($i == "via") via = $(i + 1);
		if ($i == "dev") dev = $(i + 1);
		if ($i == "metric") metric = $(i + 1);
		if ($i == "proto") proto = $(i + 1);
	}
	if (dev != "") printf "%s|%s|%s|%s\n", via, dev, metric, proto;
}')
EOF
json_close_array

LAN_ST=$(ubus call network.interface.lan status 2>/dev/null)
LAN_V6=$(printf '%s' "$LAN_ST" | jsonfilter -e '@["ipv6-prefix-assignment"][0].address' 2>/dev/null)
LAN_V6_MASK=$(printf '%s' "$LAN_ST" | jsonfilter -e '@["ipv6-prefix-assignment"][0].mask' 2>/dev/null)
json_add_string lan_v6 "$LAN_V6"
json_add_string lan_v6_mask "$LAN_V6_MASK"
json_add_string wan4 "$(ip -4 -o addr show dev sipa_eth0 scope global 2>/dev/null | awk 'NR == 1 { split($4, a, "/"); print a[1] }')"
json_add_string wan6 "$(ip -6 -o addr show dev sipa_eth0 scope global 2>/dev/null | awk 'NR == 1 { split($4, a, "/"); print a[1] }')"
json_add_string wan6_flags "$(cat /proc/sys/net/ipv6/conf/sipa_eth0/disable_ipv6 2>/dev/null || echo 1)"
json_close_object

json_add_object instances
if [ -f "$STATE" ]; then
	while IFS='|' read -r id en v6 prim; do
		[ -n "$id" ] || continue
		conn="l2tp_$id"
		dev="l2tp-l2tp_$id"
		ifn="l2tp6_$id"
		label=$(uci -q get "l2tp.$id.label" 2>/dev/null)
		server_cfg=$(uci -q get "l2tp.$id.server" 2>/dev/null)
		username=$(uci -q get "l2tp.$id.username" 2>/dev/null)
		mtu=$(uci -q get "l2tp.$id.mtu" 2>/dev/null)
		reqprefix=$(uci -q get "l2tp.$id.reqprefix" 2>/dev/null)
		server_ip=$(uci -q get "network.l2tp_$id.server" 2>/dev/null)
		[ -n "$label" ] || label="$id"
		[ -n "$mtu" ] || mtu=1404
		[ -n "$reqprefix" ] || reqprefix=60
		resolved=0
		case "$server_ip" in
			*[0-9]*.*[0-9]*.*[0-9]*.*[0-9]*|*:*:*) resolved=1 ;;
		esac

		parse_sa "$conn"
		if printf '%s\n' "$CONNS_ALL" | grep -q "^$conn:"; then conn_loaded=1; else conn_loaded=0; fi
		local_valid=1
		if [ -n "$IKE_LOCAL_IP" ]; then
			ip -o addr show 2>/dev/null | grep -q " ${IKE_LOCAL_IP}/" || local_valid=0
		fi

		ST=$(ubus call "network.interface.l2tp_$id" status 2>/dev/null)
		up=$(printf '%s' "$ST" | jsonfilter -e '@.up' 2>/dev/null); [ "$up" = "true" ] && up=1 || up=0
		pending=$(printf '%s' "$ST" | jsonfilter -e '@.pending' 2>/dev/null); [ "$pending" = "true" ] && pending=1 || pending=0
		uptime=$(printf '%s' "$ST" | jsonfilter -e '@.uptime' 2>/dev/null)
		l3dev=$(printf '%s' "$ST" | jsonfilter -e '@.l3_device' 2>/dev/null)
		local_ip=$(printf '%s' "$ST" | jsonfilter -e '@["ipv4-address"][0].address' 2>/dev/null)
		peer_ip=$(printf '%s' "$ST" | jsonfilter -e '@["ipv4-address"][0].ptpaddress' 2>/dev/null)
		[ -n "$l3dev" ] || l3dev="$dev"

		ST6=$(ubus call "network.interface.$ifn" status 2>/dev/null)
		up6=$(printf '%s' "$ST6" | jsonfilter -e '@.up' 2>/dev/null); [ "$up6" = "true" ] && up6=1 || up6=0
		pending6=$(printf '%s' "$ST6" | jsonfilter -e '@.pending' 2>/dev/null); [ "$pending6" = "true" ] && pending6=1 || pending6=0
		uptime6=$(printf '%s' "$ST6" | jsonfilter -e '@.uptime' 2>/dev/null)
		prefix6=$(printf '%s' "$ST6" | jsonfilter -e '@["ipv6-prefix"][0].address' 2>/dev/null)
		mask6=$(printf '%s' "$ST6" | jsonfilter -e '@["ipv6-prefix"][0].mask' 2>/dev/null)
		pref6=$(printf '%s' "$ST6" | jsonfilter -e '@["ipv6-prefix"][0].preferred' 2>/dev/null)
		valid6=$(printf '%s' "$ST6" | jsonfilter -e '@["ipv6-prefix"][0].valid' 2>/dev/null)
		assigned6=$(printf '%s' "$ST6" | jsonfilter -e '@["ipv6-prefix"][0].assigned.lan.address' 2>/dev/null)
		nexthop6=$(printf '%s' "$ST6" | jsonfilter -e '@.route[0].nexthop' 2>/dev/null)
		mtu_actual=$(cat "/sys/class/net/$dev/mtu" 2>/dev/null || echo "$mtu")
		ll6=$(ip -6 -o addr show dev "$dev" scope link 2>/dev/null | awk 'NR == 1 { split($4, a, "/"); print a[1] }')

		json_add_object "$id"
		json_add_string id "$id"
		json_add_string label "$label"
		json_bool "$en" enabled
		json_bool "$prim" primary
		json_bool "$v6" ipv6_enabled
		json_add_string server_cfg "$server_cfg"
		json_add_string server_ip "$server_ip"
		json_bool "$resolved" resolved
		json_add_string username "$username"
		json_add_string mtu "$mtu"
		json_add_string reqprefix "$reqprefix"
		json_add_string connection "$conn"
		json_bool "$conn_loaded" conn_loaded

		json_add_object ike
		json_add_string state "$IKE_STATE"
		json_add_string id "$IKE_ID"
		json_add_string version "$IKE_VER"
		json_add_string local_ip "$IKE_LOCAL_IP"
		json_add_string local_port "$IKE_LOCAL_PORT"
		json_bool "$local_valid" local_valid
		json_add_string remote_ip "$IKE_REMOTE_IP"
		json_add_string remote_port "$IKE_REMOTE_PORT"
		json_add_string proposal "$IKE_PROPOSAL"
		json_add_string established "$IKE_ESTABLISHED"
		json_add_string rekey "$IKE_REKEY"
		json_close_object

		json_add_object child
		json_add_string state "$CHILD_STATE"
		json_add_string id "$CHILD_ID"
		json_add_string mode "$CHILD_MODE"
		json_add_string proposal "$CHILD_PROPOSAL"
		json_add_string installed "$CHILD_INSTALLED"
		json_add_string local "$CHILD_LOCAL"
		json_add_string remote "$CHILD_REMOTE"
		json_add_string in_bytes "${CHILD_IN_BYTES:-0}"
		json_add_string in_packets "${CHILD_IN_PACKETS:-0}"
		json_add_string out_bytes "${CHILD_OUT_BYTES:-0}"
		json_add_string out_packets "${CHILD_OUT_PACKETS:-0}"
		json_close_object

		json_add_object l2tp
		json_add_string ifname "l2tp_$id"
		json_add_string device "$l3dev"
		json_bool "$up" up
		json_bool "$pending" pending
		json_add_string uptime "${uptime:-0}"
		json_add_string local_ip "$local_ip"
		json_add_string peer_ip "$peer_ip"
		json_add_string mtu "$mtu_actual"
		json_add_string link_local6 "$ll6"
		json_add_string rx_bytes "$(stat_val "/sys/class/net/$l3dev/statistics/rx_bytes")"
		json_add_string rx_packets "$(stat_val "/sys/class/net/$l3dev/statistics/rx_packets")"
		json_add_string tx_bytes "$(stat_val "/sys/class/net/$l3dev/statistics/tx_bytes")"
		json_add_string tx_packets "$(stat_val "/sys/class/net/$l3dev/statistics/tx_packets")"
		json_add_string rx_errors "$(stat_val "/sys/class/net/$l3dev/statistics/rx_errors")"
		json_add_string tx_errors "$(stat_val "/sys/class/net/$l3dev/statistics/tx_errors")"
		json_add_string rx_dropped "$(stat_val "/sys/class/net/$l3dev/statistics/rx_dropped")"
		json_add_string tx_dropped "$(stat_val "/sys/class/net/$l3dev/statistics/tx_dropped")"
		json_add_array dns
		while IFS= read -r d; do
			[ -n "$d" ] && json_add_string "" "$d"
		done <<EOF
$(printf '%s' "$ST" | jsonfilter -e '@["dns-server"][*]' 2>/dev/null)
EOF
		json_close_array
		json_close_object

		json_add_object l2tp6
		json_add_string ifname "$ifn"
		json_bool "$up6" up
		json_bool "$pending6" pending
		json_add_string uptime "${uptime6:-0}"
		json_add_string prefix "$prefix6"
		json_add_string mask "$mask6"
		json_add_string preferred "$pref6"
		json_add_string valid "$valid6"
		json_add_string assigned_lan "$assigned6"
		json_add_string nexthop "$nexthop6"
		json_add_array dns
		while IFS= read -r d; do
			[ -n "$d" ] && json_add_string "" "$d"
		done <<EOF
$(printf '%s' "$ST6" | jsonfilter -e '@["dns-server"][*]' 2>/dev/null)
EOF
		json_close_array
		json_close_object

		json_close_object
	done < "$STATE"
fi
json_close_object
json_add_array logs
while IFS= read -r line; do
	[ -n "$line" ] && json_add_string "" "$line"
done <<EOF
$(logread 2>/dev/null | grep -E 'l2tp-manager:|l2tp-over-ipsec:|l2tp-ctl:|pppd\[|xl2tpd\[|charon|ipsec:' | grep -viE 'daemon.debug|DPD|INFORMATIONAL|received packet|sending packet|parsed |generating |NAT keep-alive|retransmit|Plugin |options.l2tp' | tail -n 30)
EOF
json_close_array

json_dump
