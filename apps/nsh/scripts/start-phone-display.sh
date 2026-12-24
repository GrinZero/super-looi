#!/bin/sh
set -eu
# Use the installed app's code. The ADB connection may be unplugged after setup.
app=com.superlooi.app
if [ "${1:-}" = "--dev" ]; then
    app=com.superlooi.app.dev
    shift
fi
adb "$@" shell "app=$app" '
apk=$(pm path "$app" | head -1 | cut -d: -f2)
if ! test -f "$apk"; then
    echo "未找到 $app，开发版请使用 --dev" >&2
    exit 1
fi
CLASSPATH="$apk" nohup app_process /system/bin com.superlooi.nsh.PhoneDisplay "$app" </dev/null >/dev/null 2>&1 &'
