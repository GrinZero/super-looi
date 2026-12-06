import json
import os
import subprocess
import tempfile
import tomllib
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from merge_apk import merge

ANDROID_NS = "{http://schemas.android.com/apk/res/android}"


def latest_build_tools(sdk: Path) -> Path:
    candidates = [
        entry
        for entry in (sdk / "build-tools").iterdir()
        if entry.is_dir() and (entry / "aapt2").is_file()
    ]
    if not candidates:
        raise FileNotFoundError(f"No Android build-tools with aapt2 under {sdk / 'build-tools'}")
    return max(
        candidates,
        key=lambda entry: tuple(int(part) if part.isdigit() else 0 for part in entry.name.split(".")),
    )


class AndroidPluginTest(unittest.TestCase):
    def test_preserves_manifest_resources_and_secondary_dex_on_reapplication(self):
        sdk = Path(os.environ.get("NSH_REAL_ANDROID_SDK", Path.home() / "Library/Android/sdk"))
        tools = latest_build_tools(sdk)
        jar = sdk / "platforms/android-35/android.jar"
        self.assertTrue(jar.exists(), "Android plugin verification requires SDK 35")
        with tempfile.TemporaryDirectory(prefix="looi-plugin-test-") as directory:
            root = Path(directory)
            (root / "res/values").mkdir(parents=True)
            (root / "res/values/strings.xml").write_text('<resources><string name="label">Original label</string></resources>')
            manifest = root / "AndroidManifest.xml"
            manifest.write_text('''<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.superlooi.app">
              <uses-permission android:name="android.permission.RECORD_AUDIO"/>
              <application android:label="@string/label" android:allowBackup="false" android:usesCleartextTraffic="true" android:theme="@android:style/Theme.Material.Light.NoActionBar">
                <meta-data android:name="original.metadata" android:value="retained"/>
                <activity android:name="demo.Main" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>
                <service android:name="demo.Service" android:exported="false"/>
                <service android:name="com.superlooi.nsh.ScheduleKeepAliveService" android:exported="false" android:foregroundServiceType="dataSync"/>
                <receiver android:name="com.superlooi.nsh.ScheduleAlarmReceiver" android:exported="false"/>
                <provider android:name="com.superlooi.nsh.UpdateApkProvider" android:authorities="com.superlooi.app.update-apk" android:exported="false" android:grantUriPermissions="true"/>
              </application></manifest>''')
            compiled = root / "resources.zip"
            subprocess.run([str(tools / "aapt2"), "compile", "--dir", str(root / "res"), "-o", str(compiled)], check=True, capture_output=True)
            original = root / "original.apk"
            subprocess.run([str(tools / "aapt2"), "link", "-o", str(original), "-I", str(jar), "--manifest", str(manifest), str(compiled)], check=True, capture_output=True)
            with zipfile.ZipFile(original, "a") as archive:
                archive.writestr("classes.dex", b"original primary dex")
                archive.writestr("classes2.dex", b"original secondary dex")
                archive.writestr("assets/original.bin", b"original asset")
                archive.writestr("lib/arm64-v8a/libnsh.so", b"native host")
            sherpa = root / "sherpa"
            libraries = sherpa / "android/jniLibs/arm64-v8a"
            libraries.mkdir(parents=True)
            (libraries / "libonnxruntime.so").write_bytes(b"onnx runtime")
            (libraries / "libsherpa-onnx-c-api.so").write_bytes(b"keyword spotter")
            linux = root / "linux"
            linux_libraries = linux / "android/jniLibs/arm64-v8a"
            linux_libraries.mkdir(parents=True)
            for library in ("libproot.so", "libproot-loader.so"):
                (linux_libraries / library).write_bytes(library.encode())
            (linux / "debian-13.8-arm64.tar.gz").write_bytes(b"linux rootfs")
            dex = root / "plugin.dex"
            dex.write_bytes(b"owned plugin test dex")
            first, second = root / "first.apk", root / "second.apk"
            application = "com.superlooi.nsh.SuperLooiApplication"
            from unittest.mock import patch
            with patch.dict(os.environ, {
                "LOOI_SHERPA_CACHE_DIR": str(sherpa),
                "LOOI_LINUX_CACHE_DIR": str(linux),
                "LOOI_LINUX_ROOTFS": str(linux / "debian-13.8-arm64.tar.gz"),
            }):
                merge(original, dex, first, application, "landscape")
                merge(first, dex, second, application, "landscape")

            def tree(path):
                return subprocess.check_output([str(tools / "aapt2"), "dump", "xmltree", "--file", "AndroidManifest.xml", str(path)], text=True)

            def unchanged(text):
                return "\n".join(
                    line
                    for line in text.splitlines()
                    if "extractNativeLibs" not in line and "screenOrientation" not in line and application not in line
                )

            second_tree = tree(second)
            self.assertEqual(unchanged(tree(original)), unchanged(second_tree))
            self.assertIn(application, second_tree)
            self.assertIn("screenOrientation(0x0101001e)=0", second_tree)
            extracted = next(line for line in second_tree.splitlines() if "extractNativeLibs" in line)
            self.assertRegex(extracted, r"(?:true|0xffffffff)(?:\s|$)")
            backup = next(line for line in second_tree.splitlines() if "allowBackup" in line)
            self.assertRegex(backup, r"(?:false|0x0)(?:\s|$)")
            cleartext = next(line for line in second_tree.splitlines() if "usesCleartextTraffic" in line)
            self.assertRegex(cleartext, r"(?:true|0xffffffff)(?:\s|$)")
            self.assertIn('"android.permission.RECORD_AUDIO"', second_tree)
            self.assertEqual(len([line for line in second_tree.splitlines() if '"demo.Service"' in line]), 1)
            self.assertEqual(len([line for line in second_tree.splitlines() if '"com.superlooi.nsh.ScheduleKeepAliveService"' in line]), 1)
            self.assertEqual(len([line for line in second_tree.splitlines() if '"com.superlooi.nsh.ScheduleAlarmReceiver"' in line]), 1)
            self.assertEqual(len([line for line in second_tree.splitlines() if '"com.superlooi.nsh.UpdateApkProvider"' in line]), 1)
            self.assertEqual(tree(first), second_tree)
            with zipfile.ZipFile(original) as src, zipfile.ZipFile(second) as result:
                self.assertEqual(len(result.namelist()), len(set(result.namelist())))
                for name in src.namelist():
                    if name != "AndroidManifest.xml":
                        self.assertEqual(src.read(name), result.read(name), name)
                self.assertEqual(result.read("classes3.dex"), dex.read_bytes())
                self.assertNotIn("classes4.dex", result.namelist())
                marker = json.loads(result.read("assets/super-looi-native-plugin.json"))
                self.assertEqual(len(marker["native_libs"]), 4)
                for library in ("libonnxruntime.so", "libsherpa-onnx-c-api.so"):
                    name = "lib/arm64-v8a/" + library
                    self.assertEqual(result.getinfo(name).compress_type, zipfile.ZIP_STORED)
                    self.assertEqual(result.read(name), (libraries / library).read_bytes())
                self.assertEqual(result.read("assets/debian-13.8-arm64.tar.gz"), b"linux rootfs")
                for library in ("libproot.so", "libproot-loader.so"):
                    name = "lib/arm64-v8a/" + library
                    self.assertEqual(result.read(name), (linux_libraries / library).read_bytes())

    def test_native_nsh_config_declares_permissions_components_and_landscape(self):
        app_dir = Path(__file__).parents[2]
        nsh_config = json.loads((app_dir / "nsh.json").read_text(encoding="utf-8"))
        self.assertIs(nsh_config["android"]["allowBackup"], False)
        ios_plist = nsh_config["ios"]["infoPlist"]
        expected_orientations = [
            "UIInterfaceOrientationLandscapeLeft",
            "UIInterfaceOrientationLandscapeRight",
        ]
        self.assertEqual(ios_plist["UISupportedInterfaceOrientations"], expected_orientations)
        self.assertEqual(ios_plist["UISupportedInterfaceOrientations~ipad"], expected_orientations)
        self.assertIs(ios_plist["UIRequiresFullScreen"], True)

        cargo = tomllib.loads((app_dir / "Cargo.toml").read_text(encoding="utf-8"))
        meta = cargo["package"]["metadata"]["nsh"]
        self.assertEqual(meta["ios"]["infoPlist"], ios_plist)

        meta_android = meta["android"]
        expected_permissions = [
            "android.permission.CAMERA",
            "android.permission.RECORD_AUDIO",
            "android.permission.MODIFY_AUDIO_SETTINGS",
            "android.permission.BLUETOOTH",
            "android.permission.BLUETOOTH_ADMIN",
            "android.permission.BLUETOOTH_SCAN",
            "android.permission.BLUETOOTH_CONNECT",
            "android.permission.ACCESS_FINE_LOCATION",
            "android.permission.POST_NOTIFICATIONS",
            "android.permission.FOREGROUND_SERVICE",
            "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
            "android.permission.WAKE_LOCK",
            "android.permission.SCHEDULE_EXACT_ALARM",
            "android.permission.READ_CALENDAR",
            "android.permission.WRITE_CALENDAR",
            "android.permission.REQUEST_INSTALL_PACKAGES",
        ]
        self.assertEqual(meta_android["permissions"], expected_permissions)
        wrapped = (
            '<manifest xmlns:android="http://schemas.android.com/apk/res/android">'
            + "".join(meta_android["application"])
            + "</manifest>"
        )
        root_el = ET.fromstring(wrapped)
        services = {el.attrib.get(f"{ANDROID_NS}name"): el.attrib for el in root_el.findall("service")}
        receivers = {el.attrib.get(f"{ANDROID_NS}name"): el.attrib for el in root_el.findall("receiver")}
        providers = {el.attrib.get(f"{ANDROID_NS}name"): el.attrib for el in root_el.findall("provider")}

        svc = services["com.superlooi.nsh.ScheduleKeepAliveService"]
        self.assertEqual(svc.get(f"{ANDROID_NS}exported"), "false")
        self.assertEqual(svc.get(f"{ANDROID_NS}foregroundServiceType"), "dataSync")

        rcv = receivers["com.superlooi.nsh.ScheduleAlarmReceiver"]
        self.assertEqual(rcv.get(f"{ANDROID_NS}exported"), "false")

        prov = providers["com.superlooi.nsh.UpdateApkProvider"]
        self.assertEqual(prov.get(f"{ANDROID_NS}exported"), "false")
        self.assertEqual(prov.get(f"{ANDROID_NS}authorities"), "${applicationId}.update-apk")
        self.assertEqual(prov.get(f"{ANDROID_NS}grantUriPermissions"), "true")


if __name__ == "__main__":
    unittest.main()
