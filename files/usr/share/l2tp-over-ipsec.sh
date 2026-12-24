#!/bin/sh
# Keep every enabled L2TP instance in step with its strongSwan IPsec transport SA.
# The primary instance's IPv6 prefix is preferred for the default route/source;
# cellular IPv6 stays enabled as a fallback.

STATE=/tmp/l2tp-manager.state
MARKER=/tmp/l2tp-v6-default
PENDING_DIR=/tmp/l2tp-pending
FAIL_DIR=/tmp/l2tp-fail
HEALTH_DIR=/tmp/l2tp-health
PENDING_TIMEOUT=45
CACHE=/etc/l2tp-resolved
WAN_DEV=sipa_eth0
WAN_ADDR_FILE=/tmp/l2tp-wan.addr
WAN_LINK_FILE=/tmp/l2tp-wan.link
SAS_FAIL_FILE=/tmp/l2tp-sas.fail
PROBE_HOST=1.1.1.1

mkdir -p "$PENDING_DIR" "$FAIL_DIR" "$HEALTH_DIR" 2>/dev/null

log() {
	logger -t l2tp-over-ipsec "$*"
}

iface_up() {
	ifstatus "$1" 2>/dev/null | grep -q '"up": true'
}

iface_pending() {
	ifstatus "$1" 2>/dev/null | grep -q '"pending": true'
}

iface_uptime() {
	ifstatus "$1" 2>/dev/null | jsonfilter -e '@.uptime' 2>/dev/null
}

sa_endpoint() {
	printf '%s\n' "$1" | awk -v c="$2" -v side="$3" '
		/^[^ \t]/ { on = ($1 == c ":") }
		on && $1 == side {
			line = $0
			sub(/^.*@ /, "", line)
			sub(/\[.*/, "", line)
			print line
			exit
		}
	'
}

sa_remote() {
	sa_endpoint "$1" "$2" "remote"
}

sa_local() {
	sa_endpoint "$1" "$2" "local"
}

sa_present() {
	printf '%s\n' "$1" | grep -q "^$2:"
}

local_addr_present() {
	local want="$1"
	[ -n "$want" ] || return 1
	ip -o addr show 2>/dev/null | awk -v want="$want" '
		{
			for (i = 1; i <= NF; i++) {
				if ($i ~ /\//) {
					split($i, a, "/")
					if (a[1] == want) found = 1
				}
			}
		}
		END { exit found ? 0 : 1 }
	'
}

sa_endpoints_ok() {
	local sas="$1" conn="$2" expected="$3" remote local

	if [ -n "$expected" ]; then
		case "$expected" in
			*[!0-9A-Fa-f.:]*) ;;
			*)
				remote=$(sa_remote "$sas" "$conn")
				[ -n "$remote" ] && [ "$remote" != "$expected" ] && return 1
				;;
		esac
	fi

	local=$(sa_local "$sas" "$conn")
	[ -n "$local" ] && ! local_addr_present "$local" && return 1
	return 0
}

sa_stale() {
	local sas="$1" conn="$2" expected="$3"
	sa_present "$sas" "$conn" || return 1
	sa_endpoints_ok "$sas" "$conn" "$expected" && return 1
	return 0
}

sa_ready() {
	local sas="$1" conn="$2" expected="$3"
	printf '%s\n' "$sas" | awk -v c="$conn" '
		/^[^ \t]/ { on = ($1 == c ":") }
		on && /ESTABLISHED/ { est = 1 }
		on && /INSTALLED, TRANSPORT/ { sa = 1 }
		END { exit (est && sa) ? 0 : 1 }
	' || return 1
	sa_endpoints_ok "$sas" "$conn" "$expected"
}

pending_mark() {
	local f="$PENDING_DIR/$1"
	[ -f "$f" ] || printf '%s\n' "$(date +%s)" > "$f"
}

pending_unmark() {
	rm -f "$PENDING_DIR/$1"
}

pending_stuck() {
	local f="$PENDING_DIR/$1" now started
	now=$(date +%s)
	if [ ! -f "$f" ]; then
		pending_mark "$1"
		return 1
	fi
	started=$(cat "$f" 2>/dev/null)
	case "$started" in ''|*[!0-9]*)
		pending_mark "$1"
		return 1
		;;
	esac
	# Clock went backwards after cellular time sync; restart the timer.
	[ "$now" -ge "$started" ] || {
		pending_unmark "$1"
		pending_mark "$1"
		return 1
	}
	[ $((now - started)) -ge "$PENDING_TIMEOUT" ]
}

fail_get() {
	local v
	v=$(cat "$FAIL_DIR/$1" 2>/dev/null)
	case "$v" in ''|*[!0-9]*) echo 0 ;; *) echo "$v" ;; esac
}

fail_inc() {
	local n
	n=$(fail_get "$1")
	n=$((n + 1))
	echo "$n" > "$FAIL_DIR/$1"
	echo "$n"
}

fail_reset() {
	rm -f "$FAIL_DIR/$1"
}

health_reset() {
	rm -f "$HEALTH_DIR/$1"
}

wan_addr4() {
	ip -4 -o addr show dev "$WAN_DEV" scope global 2>/dev/null | awk 'NR == 1 { split($4, a, "/"); print a[1] }'
}

wan_ready() {
	[ -n "$(wan_addr4)" ] && return 0
	ip -6 -o addr show dev "$WAN_DEV" scope global 2>/dev/null | grep -q .
}

wan_link_up() {
	[ "$(cat "/sys/class/net/$WAN_DEV/operstate" 2>/dev/null)" = "up" ]
}

ensure_state() {
	[ -s "$STATE" ] && return 0
	log "runtime state missing; resyncing"
	/usr/share/l2tp-manager.sh sync >/dev/null 2>&1 || true
	[ -s "$STATE" ]
}

collect_sas() {
	local rc fails
	SAS_ALL=""
	if ! pidof charon >/dev/null 2>&1; then
		log "charon is not running; starting IPsec"
		/etc/init.d/swanctl start >/dev/null 2>&1 || /etc/init.d/ipsec start >/dev/null 2>&1 || true
		return 1
	fi
	SAS_ALL=$(swanctl --list-sas 2>/dev/null)
	rc=$?
	if [ "$rc" -ne 0 ]; then
		fails=$(cat "$SAS_FAIL_FILE" 2>/dev/null)
		case "$fails" in ''|*[!0-9]*) fails=0 ;; esac
		fails=$((fails + 1))
		echo "$fails" > "$SAS_FAIL_FILE"
		log "swanctl --list-sas failed ($fails); skip teardown this round"
		if [ "$fails" -ge 3 ]; then
			log "swanctl failed repeatedly; restarting IPsec"
			/etc/init.d/swanctl restart >/dev/null 2>&1 || /etc/init.d/ipsec restart >/dev/null 2>&1 || true
			rm -f "$SAS_FAIL_FILE"
		fi
		return 1
	fi
	rm -f "$SAS_FAIL_FILE"
	return 0
}

rebuild_all_sas() {
	local id en v6 prim conn
	[ -f "$STATE" ] || return 0
	while IFS='|' read -r id en v6 prim; do
		[ -n "$id" ] || continue
		[ "$en" = 1 ] || continue
		conn="l2tp_$id"
		if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
		if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
		pending_unmark "$id"
		pending_unmark "v6_$id"
		swanctl --terminate --ike "$conn" >/dev/null 2>&1 || true
		fail_inc "$id" >/dev/null
	done < "$STATE"
}

check_wan_change() {
	local cur prev link prev_link changed=0
	cur=$(wan_addr4)
	prev=$(cat "$WAN_ADDR_FILE" 2>/dev/null)
	link=down
	wan_link_up && link=up
	prev_link=$(cat "$WAN_LINK_FILE" 2>/dev/null)

	[ -n "$cur" ] && printf '%s\n' "$cur" > "$WAN_ADDR_FILE"
	printf '%s\n' "$link" > "$WAN_LINK_FILE"

	if [ -n "$prev" ] && [ -n "$cur" ] && [ "$prev" != "$cur" ]; then
		log "WAN address changed: $prev -> $cur; rebuilding IPsec"
		changed=1
	elif [ "$prev_link" = "down" ] && [ "$link" = "up" ] && [ -n "$cur" ]; then
		log "WAN link restored on $cur; rebuilding IPsec"
		changed=1
	elif [ -n "$prev" ] && [ -z "$cur" ]; then
		log "WAN address disappeared; waiting for cellular recovery"
	fi

	[ "$changed" = 1 ] && rebuild_all_sas
}

resolve_live() {
	local s="$1" ip
	[ -n "$s" ] || return 1
	case "$s" in
		*:*) printf '%s' "$s"; return 0 ;;
	esac
	case "$s" in
		*[!0-9.]*|.*|*..*) ;;
		*) printf '%s' "$s"; return 0 ;;
	esac
	ip=$(resolveip -4 -t 5 "$s" 2>/dev/null | head -n 1)
	[ -n "$ip" ] || ip=$(resolveip -6 -t 5 "$s" 2>/dev/null | head -n 1)
	[ -n "$ip" ] || return 1
	printf '%s' "$ip"
}

resolve_server() {
	local s="$1" ip
	ip=$(resolve_live "$s" 2>/dev/null) && {
		[ -f "$CACHE" ] || : > "$CACHE"
		awk -v k="$s" -v v="$ip" '
			BEGIN { done = 0 }
			$1 == k { print k " " v; done = 1; next }
			{ print }
			END { if (!done) print k " " v }
		' "$CACHE" > "$CACHE.tmp" && mv "$CACHE.tmp" "$CACHE"
		chmod 600 "$CACHE"
		printf '%s' "$ip"
		return 0
	}
	ip=$(awk -v k="$s" '$1 == k { print $2; exit }' "$CACHE" 2>/dev/null)
	[ -n "$ip" ] || return 1
	printf '%s' "$ip"
}

refresh_server_ip() {
	local id="$1" force_live="$2" configured cur resolved
	configured=$(uci -q get "l2tp.$id.server" 2>/dev/null)
	[ -n "$configured" ] || return 0
	cur=$(uci -q get "network.l2tp_$id.server" 2>/dev/null)
	if [ "$force_live" = 1 ]; then
		resolved=$(resolve_live "$configured" 2>/dev/null) || resolved=$(resolve_server "$configured" 2>/dev/null) || return 0
	else
		resolved=$(resolve_server "$configured" 2>/dev/null) || return 0
	fi
	[ -n "$resolved" ] || return 0
	[ "$resolved" != "$cur" ] || return 0

	log "server IP for $id changed: ${cur:-none} -> $resolved; refreshing config"
	if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
	if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
	pending_unmark "$id"
	pending_unmark "v6_$id"
	/usr/share/l2tp-manager.sh sync >/dev/null 2>&1 || return 1
	swanctl --load-all >/dev/null 2>&1 || true
	return 0
}

restart_xl2tpd() {
	log "restarting xl2tpd after repeated dial failures"
	/etc/init.d/xl2tpd restart >/dev/null 2>&1 || true
	sleep 1
}

escalate_recovery() {
	local id="$1" conn="$2" fails
	fails=$(fail_inc "$id")
	if [ "$fails" -ge 6 ]; then
		log "l2tp_$id failed $fails times; restarting xl2tpd and rebuilding IPsec"
		if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
		if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
		restart_xl2tpd
		refresh_server_ip "$id" 1
		swanctl --terminate --ike "$conn" >/dev/null 2>&1 || true
		echo 3 > "$FAIL_DIR/$id"
	elif [ "$fails" -ge 3 ]; then
		log "l2tp_$id failed $fails times; rebuilding IPsec"
		if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
		if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
		refresh_server_ip "$id" 1
		swanctl --terminate --ike "$conn" >/dev/null 2>&1 || true
	fi
}

route_dev4() {
	ip -4 route get "$PROBE_HOST" 2>/dev/null | awk '{
		for (i = 1; i <= NF; i++) if ($i == "dev") { print $(i + 1); exit }
	}'
}

probe_dataplane() {
	local id="$1" peer
	peer=$(ifstatus "l2tp_$id" 2>/dev/null | jsonfilter -e '@["ipv4-address"][0].ptpaddress' 2>/dev/null)
	if [ -n "$peer" ] && ping -c 1 -W 2 "$peer" >/dev/null 2>&1; then
		return 0
	fi
	ping -c 1 -W 2 "$PROBE_HOST" >/dev/null 2>&1
}

l2tp_unhealthy() {
	local id="$1" prim="$2" dev uptime miss
	dev="l2tp-l2tp_$id"
	iface_up "l2tp_$id" || return 1
	[ -d "/sys/class/net/$dev" ] || return 0

	uptime=$(iface_uptime "l2tp_$id")
	case "$uptime" in ''|*[!0-9]*) uptime=0 ;; esac
	[ "$uptime" -ge 20 ] || return 1

	if [ "$prim" = 1 ]; then
		[ "$(route_dev4)" = "$dev" ] || return 0
		if [ $((n % 6)) -eq 0 ]; then
			if probe_dataplane "$id"; then
				health_reset "$id"
			else
				miss=$(cat "$HEALTH_DIR/$id" 2>/dev/null)
				case "$miss" in ''|*[!0-9]*) miss=0 ;; esac
				miss=$((miss + 1))
				echo "$miss" > "$HEALTH_DIR/$id"
				[ "$miss" -ge 2 ] && return 0
			fi
		fi
	fi
	return 1
}

clear_v6_default() {
	[ -f "$MARKER" ] || return 0
	read -r dev gw src < "$MARKER"
	[ -n "$dev" ] && [ -n "$gw" ] && ip -6 route del default via "$gw" dev "$dev" metric 64 2>/dev/null
	rm -f "$MARKER"
}

set_v6_default() {
	local id="$1" ifn dev gw paddr pbase src new
	ifn="l2tp6_$id"
	iface_up "$ifn" || { clear_v6_default; return 0; }
	gw=$(ubus call "network.interface.$ifn" status 2>/dev/null | jsonfilter -e '@.route[0].nexthop' 2>/dev/null)
	paddr=$(ubus call network.interface.lan status 2>/dev/null | jsonfilter -e '@["ipv6-prefix-assignment"][0].address' 2>/dev/null)
	[ -n "$gw" ] && [ -n "$paddr" ] || { clear_v6_default; return 0; }
	case "$paddr" in
		*::) pbase=${paddr%::} ;;
		*) pbase=$paddr ;;
	esac
	src=$(ip -6 -o addr show dev br-lan scope global 2>/dev/null | awk -v b="$pbase" '
		{
			split($4, x, "/")
			n = length(b)
			if (n > 0 && tolower(substr(x[1], 1, n)) == tolower(b)) { print x[1]; exit }
		}')
	[ -n "$src" ] || { clear_v6_default; return 0; }
	dev="l2tp-l2tp_$id"
	new="$dev $gw $src"
	if [ -f "$MARKER" ] && [ "$(cat "$MARKER" 2>/dev/null)" = "$new" ]; then
		return 0
	fi
	clear_v6_default
	if ip -6 route replace default via "$gw" dev "$dev" metric 64 src "$src" 2>/dev/null; then
		printf '%s\n' "$new" > "$MARKER"
		log "IPv6 default via l2tp_$id (gw/src: $gw $src)"
	fi
}

n=0
while :; do
	n=$((n + 1))
	enabled_conns=""
	v6primary=""

	ensure_state || {
		sleep 5
		continue
	}

	if ! wan_ready; then
		check_wan_change
		sleep 5
		continue
	fi
	check_wan_change

	if ! collect_sas; then
		sleep 5
		continue
	fi
	sas="$SAS_ALL"

	while IFS='|' read -r id en v6 prim; do
		[ -n "$id" ] || continue
		conn="l2tp_$id"

		if [ "$en" != 1 ]; then
			if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
			if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
			pending_unmark "$id"
			pending_unmark "v6_$id"
			fail_reset "$id"
			health_reset "$id"
			continue
		fi

		enabled_conns="$enabled_conns $conn"
		if [ "$prim" = 1 ] && [ "$v6" = 1 ]; then
			v6primary="$id"
		fi

		server=$(uci -q get "network.l2tp_$id.server" 2>/dev/null)
		if sa_ready "$sas" "$conn" "$server"; then
			if iface_up "l2tp_$id"; then
				pending_unmark "$id"
				if l2tp_unhealthy "$id" "$prim"; then
					log "l2tp_$id is up but dataplane check failed; recovering"
					if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
					ifdown "l2tp_$id"
					health_reset "$id"
					escalate_recovery "$id" "$conn"
				else
					fail_reset "$id"
				fi
			elif iface_pending "l2tp_$id"; then
				if pending_stuck "$id"; then
					log "l2tp_$id stuck in pending for ${PENDING_TIMEOUT}s; resetting"
					ifdown "l2tp_$id"
					pending_unmark "$id"
					escalate_recovery "$id" "$conn"
				fi
			else
				log "IPsec SA for $conn is up; bringing up l2tp_$id"
				health_reset "$id"
				ifup "l2tp_$id"
				pending_mark "$id"
			fi

			if [ "$v6" = 1 ] && iface_up "l2tp_$id"; then
				if iface_up "l2tp6_$id"; then
					pending_unmark "v6_$id"
					if [ "$prim" = 1 ]; then
						lan_pfx=$(ubus call network.interface.lan status 2>/dev/null | jsonfilter -e '@["ipv6-prefix-assignment"][0].address' 2>/dev/null)
						if [ -z "$lan_pfx" ] && pending_stuck "lan6_$id"; then
							log "LAN IPv6 prefix missing; resetting l2tp6_$id"
							ifdown "l2tp6_$id"
							pending_unmark "lan6_$id"
						elif [ -n "$lan_pfx" ]; then
							pending_unmark "lan6_$id"
						else
							pending_mark "lan6_$id"
						fi
					fi
				elif iface_pending "l2tp6_$id"; then
					if pending_stuck "v6_$id"; then
						log "l2tp6_$id stuck in pending for ${PENDING_TIMEOUT}s; resetting"
						ifdown "l2tp6_$id"
						pending_unmark "v6_$id"
					fi
				else
					log "l2tp_$id is up; bringing up l2tp6_$id (DHCPv6-PD)"
					ifup "l2tp6_$id"
					pending_mark "v6_$id"
				fi
			fi
		else
			if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
			if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
			pending_unmark "$id"
			pending_unmark "v6_$id"
			health_reset "$id"
			if sa_stale "$sas" "$conn" "$server"; then
				log "IPsec SA for $conn is stale or unusable; terminating"
				swanctl --terminate --ike "$conn" >/dev/null 2>&1 || true
			fi
			if [ $((n % 3)) = 1 ]; then
				refresh_server_ip "$id" 0
				swanctl --initiate --child "$conn" >/dev/null 2>&1 || true
			fi
		fi
	done < "$STATE"

	for conn in $(printf '%s\n' "$sas" | awk '
		/^[^ \t]/ && /ESTABLISHED/ { sub(/:$/, "", $1); print $1 }
	'); do
		case "$conn" in
			l2tp_*|l2tp-psk)
				case " $enabled_conns " in
					*" $conn "*) ;;
					*)
						log "terminating disabled/removed connection $conn"
						swanctl --terminate --ike "$conn" >/dev/null 2>&1 || true
						;;
				esac
				;;
		esac
	done

	if [ -n "$v6primary" ]; then
		set_v6_default "$v6primary"
	else
		clear_v6_default
	fi

	sleep 5
done
