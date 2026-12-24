#!/bin/sh
set -eu
# Use the installed app's code. The ADB connection may be unplugged after setup.
adb "$@" shell 'apk=$(pm path com.superlooi.app | head -1 | cut -d: -f2)
test -f "$apk" || exit 1
CLASSPATH="$apk" nohup app_process /system/bin com.superlooi.nsh.PhoneDisplay </dev/null >/dev/null 2>&1 &'
