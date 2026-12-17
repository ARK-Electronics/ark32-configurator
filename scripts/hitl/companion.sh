#!/usr/bin/env bash
# HITL: `ark32-cli serve` on a real ARK-OS companion, a real flight controller and its ESCs.
#
#   bash scripts/hitl/companion.sh HOST [--escs N] [--flash HEX] [--no-browser]
#
# HOST is the device as a browser reaches it (pi6x.local, 192.168.6.5). Run from
# this checkout after `yarn build:cli`; the browser part also needs a system Chrome.
# It drives everything through the device's nginx the way a user would, and after
# each session checks that ARK-OS got its flight controller back: mavlink-router
# running and autopilot-manager hearing heartbeats again. That second check is the
# one only hardware can make, since ArduPilot keeps a port locked to BLHeli until
# told otherwise and PX4 reboots at the end of every ESC session.
#
# Settings are restored: ESC 1's TIMING_ADVANCE is changed and written back from the
# image read first. --flash flashes ESC 1 with HEX (and leaves it on that firmware).
set -uo pipefail
cd "$(dirname "$0")/../.."

HOST="${1:?usage: companion.sh HOST [--escs N] [--flash HEX] [--no-browser]}"
shift
ESCS=4
FLASH=""
BROWSER=1
while [ $# -gt 0 ]; do
    case "$1" in
        --escs) ESCS="$2"; shift 2 ;;
        --flash) FLASH="$2"; shift 2 ;;
        --no-browser) BROWSER=0; shift ;;
        *) echo "unknown argument $1" >&2; exit 3 ;;
    esac
done

BASE="http://$HOST"
BRIDGE="ws://$HOST/ark32-configurator/ws"
ARK32=(node "$PWD/packages/ark32-cli/dist/ark32-cli.mjs")
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAIL=0
fail() { printf '  FAIL  %s\n' "$1"; FAIL=1; }
pass() { printf '  ok    %s\n' "$1"; }
note() { printf '        %s\n' "$1"; }

json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
router() { curl -sf --max-time 5 "$BASE/api/service/statuses" | json "next(s['active'] for s in d['services'] if s['name']=='mavlink-router')" 2>/dev/null; }
heard() { curl -sf --max-time 5 "$BASE/api/autopilot/details" | json "d['mavlink_connected']" 2>/dev/null; }
autopilot() { curl -sf --max-time 5 "$BASE/api/autopilot/details" | json "d['autopilot_type'] + ' ' + d['version']" 2>/dev/null; }
bridge() { curl -sf --max-time 5 "$BASE/ark32-configurator/api/bridge"; }

# One CLI session against the bridge. On PX4 every session starts the way a user's
# does: the board answers MAVLink (each session's release hands it back to MAVLink
# with SYS_USB_AUTO=2), so run px4-setup, which sets SYS_USB_AUTO=1 and reboots it,
# then retry while it comes back listening for the configurator.
# Counted in a file: ark runs inside $(...), whose variables die with it.
px4_setups() { if [ -f "$WORK/px4-setups" ]; then wc -l < "$WORK/px4-setups"; else echo 0; fi; }
ark() {
    local out rc
    out="$("${ARK32[@]}" -p "$BRIDGE" "$@" 2>&1)"; rc=$?
    if [ $rc -ne 0 ] && echo "$out" | grep -q 'talking MAVLink on USB'; then
        echo setup >> "$WORK/px4-setups"
        "${ARK32[@]}" -p "$BRIDGE" px4-setup > "$WORK/px4-setup.log" 2>&1 \
            || { cat "$WORK/px4-setup.log"; return 2; }
        for _ in $(seq 15); do
            sleep 3
            out="$("${ARK32[@]}" -p "$BRIDGE" "$@" 2>&1)"; rc=$?
            echo "$out" | grep -q 'no flight controller port\|could not open\|closed unexpectedly' || break
        done
    fi
    printf '%s\n' "$out"
    return $rc
}

# Wait up to $2 s for `$1` to print $3.
wait_for() {
    local deadline=$((SECONDS + $2))
    while [ $SECONDS -lt $deadline ]; do
        [ "$($1)" = "$3" ] && return 0
        sleep 1
    done
    return 1
}

# After a session: the CLI releases the claim at once, and ARK-OS's service hands
# the flight controller back to MAVLink first (waiting out a PX4 reboot and setting
# SYS_USB_AUTO back to 2), so the router returns within ~35 s and hears it at once.
check_returned() {
    local what="$1" start=$SECONDS
    if wait_for router 45 active; then pass "$what: mavlink-router is back ($((SECONDS - start)) s)"; else fail "$what: mavlink-router is $(router)"; fi
    if wait_for heard 60 True; then
        pass "$what: autopilot-manager hears the flight controller again ($((SECONDS - start)) s)"
    else
        fail "$what: no MAVLink from the flight controller 60 s after the session"
    fi
}

echo "Device $HOST"
STATUS="$(bridge)" || { echo "  no ark32-cli serve at $BASE/ark32-configurator/ (is esc-configurator running?)" >&2; exit 2; }
echo "$STATUS" | grep -q '"simulated":false' && pass 'the bridge drives a real port' || fail "the bridge is simulated: $STATUS"
note "$(echo "$STATUS" | json "d['resolved']")"
note "autopilot: $(autopilot)"
[ "$(router)" = active ] && pass 'mavlink-router is running' || fail "mavlink-router is $(router) before the test"
wait_for heard 10 True && pass 'autopilot-manager hears the flight controller' || fail 'no MAVLink from the flight controller before the test'

echo
echo "Connect"
OUT="$(ark info 2>&1)"
if echo "$OUT" | grep -qi 'variant\|motor'; then pass 'info'; note "$(echo "$OUT" | tr '\n' ' ' | cut -c1-160)"; else fail "info: $OUT"; fi
[ "$(px4_setups)" -gt 0 ] && note "PX4: px4-setup ran first, and the claim held mavlink-router off through its reboot"
check_returned 'info'

echo
echo "Enumerate"
OUT="$(ark enumerate 2>&1)"
OK="$(echo "$OUT" | grep -c ' ok ')"
[ "$OK" -eq "$ESCS" ] && pass "$OK of $ESCS ESCs answer" || { fail "$OK of $ESCS ESCs answer"; echo "$OUT" | sed 's/^/          /'; }
check_returned 'enumerate'

echo
echo "Settings round trip on ESC 1"
# Nothing is changed without the image to restore it from.
if ark read --esc all -o "$WORK/before" > "$WORK/read.log" 2>&1 && [ -s "$WORK/before/esc-1.bin" ]; then
    pass 'read every ESC'
    TA="$(ark get --esc 1 TIMING_ADVANCE 2>/dev/null | awk '/TIMING_ADVANCE/ {print $2}')"
    # The range depends on the settings layout (0-3 on old ESCs), so step by one.
    NEW=$(( TA > 0 ? TA - 1 : TA + 1 ))
    ark set --esc 1 "TIMING_ADVANCE=$NEW" > "$WORK/set.log" 2>&1 && pass "set TIMING_ADVANCE $TA -> $NEW" || { fail 'set'; sed 's/^/          /' "$WORK/set.log"; }
    [ "$(ark get --esc 1 TIMING_ADVANCE 2>/dev/null | awk '/TIMING_ADVANCE/ {print $2}')" = "$NEW" ] && pass 'it reads back' || fail 'TIMING_ADVANCE did not read back'
    ark write --esc 1 -i "$WORK/before/esc-1.bin" > "$WORK/write.log" 2>&1 && pass 'wrote the original image back' || { fail 'restore'; sed 's/^/          /' "$WORK/write.log"; }
    ark read --esc 1 -o "$WORK/after" > /dev/null 2>&1
    if cmp -s "$WORK/before/esc-1.bin" "$WORK/after/esc-1.bin"; then pass 'ESC 1 is byte-identical to before'; else fail "ESC 1 differs: $(cmp -l "$WORK/before/esc-1.bin" "$WORK/after/esc-1.bin" | head -5 | tr '\n' ' ')"; fi
else
    fail 'read, so the settings were left alone'; sed 's/^/          /' "$WORK/read.log"
fi
check_returned 'settings'

if [ -n "$FLASH" ]; then
    echo
    echo "Flash ESC 1"
    ark flash --esc 1 --hex "$FLASH" > "$WORK/flash.log" 2>&1 && pass "flashed $(basename "$FLASH")" || { fail 'flash'; tail -20 "$WORK/flash.log" | sed 's/^/          /'; }
    check_returned 'flash'
fi

if [ "$BROWSER" -eq 1 ]; then
    echo
    echo "The ESCs page in Chrome, through ARK-OS's iframe"
    if E2E_BASE_URL="$BASE/ark32-configurator/" E2E_FRAME_PAGE="$BASE/esc-page" E2E_ESCS="$ESCS" yarn test:e2e > "$WORK/e2e.log" 2>&1; then
        pass "$(grep -E '[0-9]+ passed' "$WORK/e2e.log" | tr -s ' ')"
    else
        fail 'browser tests:'
        tail -30 "$WORK/e2e.log" | sed 's/^/          /'
    fi
    check_returned 'browser'
fi

[ "$(px4_setups)" -gt 0 ] && note "PX4: $(px4_setups) session(s) began with px4-setup, as each one does on PX4"

echo
[ "$FAIL" -eq 0 ] || { echo "companion HITL: FAILED"; exit 1; }
echo "companion HITL: all clear"
