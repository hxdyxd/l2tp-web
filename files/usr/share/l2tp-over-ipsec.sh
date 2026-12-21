#!/bin/sh
# Keep every enabled L2TP instance in step with its strongSwan IPsec transport SA.
# The primary instance's IPv6 prefix is preferred for the default route/source;
# cellular IPv6 stays enabled as a fallback.

STATE=/tmp/l2tp-manager.state
MARKER=/tmp/l2tp-v6-default
PENDING_DIR=/tmp/l2tp-pending
PENDING_TIMEOUT=45
CACHE=/etc/l2tp-resolved

mkdir -p "$PENDING_DIR" 2>/dev/null

log() {
	logger -t l2tp-over-ipsec "$*"
}

iface_up() {
	ifstatus "$1" 2>/dev/null | grep -q '"up": true'
}

iface_pending() {
	ifstatus "$1" 2>/dev/null | grep -q '"pending": true'
}

sa_remote() {
	printf '%s\n' "$1" | awk -v c="$2" '
		/^[^ \t]/ { on = ($1 == c ":") }
		on && /^  remote / {
			line = $0
			sub(/^.*@ /, "", line)
			sub(/\[.*/, "", line)
			print line
			exit
		}
	'
}

sa_ready() {
	local sas="$1" conn="$2" expected="$3" remote
	printf '%s\n' "$sas" | awk -v c="$conn" '
		/^[^ \t]/ { on = ($1 == c ":") }
		on && /ESTABLISHED/ { est = 1 }
		on && /INSTALLED, TRANSPORT/ { sa = 1 }
		END { exit (est && sa) ? 0 : 1 }
	' || return 1

	# A SA to a previous server address must not be treated as ready after the
	# configured server IP changes.
	[ -n "$expected" ] || return 0
	case "$expected" in *[!0-9A-Fa-f.:]*) return 0 ;; esac
	remote=$(sa_remote "$sas" "$conn")
	[ -n "$remote" ] && [ "$remote" != "$expected" ] && return 1
	return 0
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
	[ $((now - started)) -ge "$PENDING_TIMEOUT" ]
}

resolve_server() {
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
	if [ -z "$ip" ]; then
		ip=$(awk -v k="$s" '$1 == k { print $2; exit }' "$CACHE" 2>/dev/null)
		case "$ip" in *:*) ip="" ;; esac
	fi
	[ -n "$ip" ] || ip=$(resolveip -6 -t 5 "$s" 2>/dev/null | head -n 1)
	if [ -n "$ip" ]; then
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
	fi
	return 1
}

refresh_server_ip() {
	local id="$1" configured cur resolved
	configured=$(uci -q get "l2tp.$id.server" 2>/dev/null)
	[ -n "$configured" ] || return 0
	cur=$(uci -q get "network.l2tp_$id.server" 2>/dev/null)
	resolved=$(resolve_server "$configured" 2>/dev/null) || return 0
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
	sas=$(swanctl --list-sas 2>/dev/null)
	n=$((n + 1))
	enabled_conns=""
	v6primary=""

	if [ -f "$STATE" ]; then
		while IFS='|' read -r id en v6 prim; do
			[ -n "$id" ] || continue
			conn="l2tp_$id"

			if [ "$en" != 1 ]; then
				if iface_up "l2tp6_$id" || iface_pending "l2tp6_$id"; then ifdown "l2tp6_$id"; fi
				if iface_up "l2tp_$id" || iface_pending "l2tp_$id"; then ifdown "l2tp_$id"; fi
				pending_unmark "$id"
				pending_unmark "v6_$id"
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
				elif iface_pending "l2tp_$id"; then
					if pending_stuck "$id"; then
						log "l2tp_$id stuck in pending for ${PENDING_TIMEOUT}s; resetting"
						ifdown "l2tp_$id"
						pending_unmark "$id"
					fi
				else
					log "IPsec SA for $conn is up; bringing up l2tp_$id"
					ifup "l2tp_$id"
					pending_mark "$id"
				fi

				if [ "$v6" = 1 ] && iface_up "l2tp_$id"; then
					if iface_up "l2tp6_$id"; then
						pending_unmark "v6_$id"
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
				if [ $((n % 3)) = 1 ]; then
					refresh_server_ip "$id"
					swanctl --initiate --child "$conn" >/dev/null 2>&1 || true
				fi
			fi
		done < "$STATE"
	fi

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
