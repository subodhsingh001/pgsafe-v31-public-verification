#!/usr/bin/env bash
set -euo pipefail
umask 077
# Run inside a private D-Bus session with Xvfb or a real desktop display.
test -n "${DBUS_SESSION_BUS_ADDRESS:-}"
test -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}"
session=$(mktemp -d)
trap 'rm -rf -- "$session"' EXIT
export XDG_DATA_HOME="$session/data" XDG_CONFIG_HOME="$session/config"
export XDG_RUNTIME_DIR="$session/runtime" GNOME_KEYRING_CONTROL="$session/runtime/keyring"
mkdir -m 700 -p "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$GNOME_KEYRING_CONTROL"
openssl rand -hex 32 | gnome-keyring-daemon --daemonize --replace --unlock --components=secrets >/dev/null
service=(gdbus call --session --dest org.freedesktop.secrets)
alias=$("${service[@]}" --object-path /org/freedesktop/secrets --method org.freedesktop.Secret.Service.ReadAlias default)
[[ "$alias" =~ \'(/org/freedesktop/secrets/collection/[a-zA-Z0-9_]+)\' ]]
collection=${BASH_REMATCH[1]}
locked=$("${service[@]}" --object-path "$collection" --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked)
[[ "$locked" == '(<false>,)' ]]
marker=$(openssl rand -hex 24)
printf '%s' "$marker" | secret-tool store --label='PGSAFE qualification preflight' service pgsafe-qualification
[[ $(secret-tool lookup service pgsafe-qualification) == "$marker" ]]
secret-tool clear service pgsafe-qualification
unset marker
export PGSAFE_REQUIRE_LIBSECRET=1
export PGSAFE_CLOSEOUT_TLS_DIR="$session/tls"
mkdir -m 700 "$PGSAFE_CLOSEOUT_TLS_DIR"
for name in trusted untrusted; do
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -sha256 \
    -subj "/CN=PGSAFE disposable $name CA" -keyout "$session/$name-ca.key" \
    -out "$PGSAFE_CLOSEOUT_TLS_DIR/$name-ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' \
    -keyout "$PGSAFE_CLOSEOUT_TLS_DIR/$name.key" -out "$session/$name.csr" 2>/dev/null
  printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$session/server.ext"
  openssl x509 -req -days 1 -sha256 -in "$session/$name.csr" \
    -CA "$PGSAFE_CLOSEOUT_TLS_DIR/$name-ca.crt" -CAkey "$session/$name-ca.key" \
    -set_serial 1 -extfile "$session/server.ext" -out "$PGSAFE_CLOSEOUT_TLS_DIR/$name.crt" 2>/dev/null
done
export NODE_EXTRA_CA_CERTS="$PGSAFE_CLOSEOUT_TLS_DIR/trusted-ca.crt"
echo '{"case":"secret-service-preflight","unlocked":true,"roundTrip":true}'
"$@"
