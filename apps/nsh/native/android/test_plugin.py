import hashlib
import json
import os
import subprocess
import tempfile
import tomllib
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from build_aar import build_aar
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
    def _link_apk(self, tools: Path, jar: Path, root: Path, name: str, extract_native_libs: str) -> Path:
        res_dir = root / f"res-{name}"
        (res_dir / "values").mkdir(parents=True)
        (res_dir / "values/strings.xml").write_text('<resources><string name="label">Original label</string></resources>')
        manifest = root / f"AndroidManifest-{name}.xml"
        manifest.write_text(f'''<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.superlooi.app">
          <uses-permission android:name="android.permission.RECORD_AUDIO"/>
          <application android:label="@string/label" android:allowBackup="false" android:extractNativeLibs="{extract_native_libs}" android:usesCleartextTraffic="true" android:theme="@android:style/Theme.Material.Light.NoActionBar">
            <meta-data android:name="original.metadata" android:value="retained"/>
            <activity android:name="com.longbridge.nsh.AppActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>
            <provider android:name="com.superlooi.nsh.SuperLooiInitProvider" android:authorities="com.superlooi.app.superlooi-init" android:exported="false"/>
            <service android:name="com.superlooi.nsh.ScheduleKeepAliveService" android:exported="false" android:foregroundServiceType="dataSync"/>
            <receiver android:name="com.superlooi.nsh.ScheduleAlarmReceiver" android:exported="false"/>
            <provider android:name="com.superlooi.nsh.UpdateApkProvider" android:authorities="com.superlooi.app.update-apk" android:exported="false" android:grantUriPermissions="true"/>
          </application></manifest>''')
        compiled = root / f"resources-{name}.zip"
        subprocess.run([str(tools / "aapt2"), "compile", "--dir", str(res_dir), "-o", str(compiled)], check=True, capture_output=True)
        apk = root / f"{name}.apk"
        subprocess.run([str(tools / "aapt2"), "link", "-o", str(apk), "-I", str(jar), "--manifest", str(manifest), str(compiled)], check=True, capture_output=True)
        return apk

    def test_manifest_patch_handles_dev_and_release_apks_without_application_override(self):
        sdk = Path(os.environ.get("NSH_REAL_ANDROID_SDK", Path.home() / "Library/Android/sdk"))
        tools = latest_build_tools(sdk)
        jar = sdk / "platforms/android-35/android.jar"
        self.assertTrue(jar.exists(), "Android plugin verification requires SDK 35")
        with tempfile.TemporaryDirectory(prefix="looi-plugin-test-") as directory:
            root = Path(directory)

            def tree(path: Path) -> str:
                return subprocess.check_output(
                    [str(tools / "aapt2"), "dump", "xmltree", "--file", "AndroidManifest.xml", str(path)],
                    text=True,
                )

            # 1) Dev APK: extractNativeLibs="false", stored native libraries
            dev_orig = self._link_apk(tools, jar, root, "dev", "false")
            with zipfile.ZipFile(dev_orig, "a") as archive:
                archive.writestr("classes.dex", b"runtime dex", compress_type=zipfile.ZIP_DEFLATED)
                archive.writestr("classes2.dex", b"library dex", compress_type=zipfile.ZIP_DEFLATED)
                archive.writestr("assets/debian-13.8-arm64.tar.gz", b"rootfs", compress_type=zipfile.ZIP_STORED)
                archive.writestr("lib/arm64-v8a/libnsh.so", b"native host", compress_type=zipfile.ZIP_STORED)
                archive.writestr("lib/arm64-v8a/libproot.so", b"proot", compress_type=zipfile.ZIP_STORED)

            dev_first, dev_second = root / "dev-first.apk", root / "dev-second.apk"
            merge(dev_orig, dev_first, "landscape")
            merge(dev_first, dev_second, "landscape")

            dev_tree = tree(dev_second)
            self.assertEqual(tree(dev_first), dev_tree)
            self.assertIn("screenOrientation(0x0101001e)=0", dev_tree)
            extracted = next(line for line in dev_tree.splitlines() if "extractNativeLibs" in line)
            self.assertRegex(extracted, r"(?:true|0xffffffff)(?:\s|$)")
            self.assertNotIn("SuperLooiApplication", dev_tree)
            self.assertIn('"com.superlooi.nsh.SuperLooiInitProvider"', dev_tree)
            self.assertIn('"com.superlooi.nsh.ScheduleKeepAliveService"', dev_tree)
            self.assertIn('"com.superlooi.nsh.ScheduleAlarmReceiver"', dev_tree)
            self.assertIn('"com.superlooi.nsh.UpdateApkProvider"', dev_tree)

            with zipfile.ZipFile(dev_orig) as src, zipfile.ZipFile(dev_second) as result:
                self.assertEqual(len(result.namelist()), len(set(result.namelist())))
                self.assertNotIn("assets/super-looi-native-plugin.json", result.namelist())
                for info in src.infolist():
                    if info.filename == "AndroidManifest.xml":
                        continue
                    self.assertEqual(src.read(info.filename), result.read(info.filename), info.filename)
                    self.assertEqual(info.compress_type, result.getinfo(info.filename).compress_type, info.filename)

            # 2) Release APK: extractNativeLibs="true" already set by NSH #3800, deflated native libs
            rel_orig = self._link_apk(tools, jar, root, "release", "true")
            with zipfile.ZipFile(rel_orig, "a") as archive:
                archive.writestr("classes.dex", b"runtime dex", compress_type=zipfile.ZIP_DEFLATED)
                archive.writestr("classes2.dex", b"library dex", compress_type=zipfile.ZIP_DEFLATED)
                archive.writestr("lib/arm64-v8a/libnsh.so", b"native host", compress_type=zipfile.ZIP_DEFLATED)
                archive.writestr("lib/arm64-v8a/libonnxruntime.so", b"ort", compress_type=zipfile.ZIP_DEFLATED)

            rel_patched = root / "release-patched.apk"
            merge(rel_orig, rel_patched, "landscape")
            rel_orig_tree = tree(rel_orig)
            rel_patched_tree = tree(rel_patched)

            def without_orientation(text: str) -> str:
                return "\n".join(line for line in text.splitlines() if "screenOrientation" not in line)

            self.assertEqual(without_orientation(rel_orig_tree), without_orientation(rel_patched_tree))
            self.assertIn("screenOrientation(0x0101001e)=0", rel_patched_tree)
            self.assertNotIn("SuperLooiApplication", rel_patched_tree)

            with zipfile.ZipFile(rel_orig) as src, zipfile.ZipFile(rel_patched) as result:
                for info in src.infolist():
                    if info.filename == "AndroidManifest.xml":
                        continue
                    self.assertEqual(src.read(info.filename), result.read(info.filename), info.filename)
                    self.assertEqual(info.compress_type, result.getinfo(info.filename).compress_type, info.filename)

    def test_build_aar_is_deterministic_and_packages_java_jni_and_assets(self):
        with tempfile.TemporaryDirectory(prefix="looi-aar-test-") as directory:
            root = Path(directory)
            classes = root / "classes" / "com" / "superlooi" / "nsh"
            classes.mkdir(parents=True)
            (classes / "SuperLooiInitProvider.class").write_bytes(b"\xca\xfe\xba\xbeinit")
            (classes / "SuperLooiHost.class").write_bytes(b"\xca\xfe\xba\xbehost")

            sherpa = root / "sherpa"
            for abi in ("arm64-v8a", "armeabi-v7a", "x86_64"):
                abi_dir = sherpa / "android" / "jniLibs" / abi
                abi_dir.mkdir(parents=True)
                (abi_dir / "libonnxruntime.so").write_bytes(f"ort-{abi}".encode())
                (abi_dir / "libsherpa-onnx-c-api.so").write_bytes(f"sherpa-{abi}".encode())

            linux = root / "linux"
            proot_dir = linux / "android" / "jniLibs" / "arm64-v8a"
            proot_dir.mkdir(parents=True)
            (proot_dir / "libproot.so").write_bytes(b"proot-bin")
            (proot_dir / "libproot-loader.so").write_bytes(b"proot-loader-bin")
            rootfs = linux / "debian-rootfs.tar.gz"
            rootfs.write_bytes(b"debian-archive")

            licenses = root / "licenses"
            licenses.mkdir()
            (licenses / "NOTICE.md").write_text("notices", encoding="utf-8")

            first = build_aar(classes.parents[2], root / "first.aar", sherpa, linux, rootfs, licenses)
            second = build_aar(classes.parents[2], root / "second.aar", sherpa, linux, rootfs, licenses)
            self.assertEqual(
                hashlib.sha256(first.read_bytes()).hexdigest(),
                hashlib.sha256(second.read_bytes()).hexdigest(),
            )

            with zipfile.ZipFile(first) as aar:
                names = aar.namelist()
                self.assertIn("AndroidManifest.xml", names)
                self.assertIn("classes.jar", names)
                manifest = ET.fromstring(aar.read("AndroidManifest.xml"))
                self.assertEqual(manifest.attrib.get("package"), "com.superlooi.nsh")
                ble_perms = {
                    el.attrib.get(f"{ANDROID_NS}name"): el.attrib
                    for el in manifest.findall("uses-permission")
                }
                self.assertEqual(
                    ble_perms["android.permission.BLUETOOTH"].get(f"{ANDROID_NS}maxSdkVersion"),
                    "30",
                )
                self.assertEqual(
                    ble_perms["android.permission.BLUETOOTH_ADMIN"].get(f"{ANDROID_NS}maxSdkVersion"),
                    "30",
                )
                self.assertEqual(
                    ble_perms["android.permission.BLUETOOTH_SCAN"].get(f"{ANDROID_NS}usesPermissionFlags"),
                    "neverForLocation",
                )
                self.assertIn("android.permission.BLUETOOTH_CONNECT", ble_perms)
                self.assertEqual(
                    ble_perms["android.permission.ACCESS_FINE_LOCATION"].get(f"{ANDROID_NS}maxSdkVersion"),
                    "30",
                )
                self.assertEqual(
                    ble_perms["android.permission.ACCESS_COARSE_LOCATION"].get(f"{ANDROID_NS}maxSdkVersion"),
                    "30",
                )
                self.assertIn("jni/arm64-v8a/libonnxruntime.so", names)
                self.assertIn("jni/arm64-v8a/libsherpa-onnx-c-api.so", names)
                self.assertIn("jni/arm64-v8a/libproot.so", names)
                self.assertIn("jni/arm64-v8a/libproot-loader.so", names)
                self.assertIn("jni/armeabi-v7a/libonnxruntime.so", names)
                self.assertIn("jni/x86_64/libonnxruntime.so", names)
                self.assertEqual(aar.read("assets/debian-13.8-arm64.tar.gz"), b"debian-archive")
                self.assertEqual(aar.read("assets/licenses/linux-shell/NOTICE.md"), b"notices")

                jar_path = root / "extracted-classes.jar"
                jar_path.write_bytes(aar.read("classes.jar"))
                with zipfile.ZipFile(jar_path) as jar_zip:
                    self.assertEqual(
                        jar_zip.namelist(),
                        [
                            "com/superlooi/nsh/SuperLooiHost.class",
                            "com/superlooi/nsh/SuperLooiInitProvider.class",
                        ],
                    )

    def test_native_nsh_config_declares_permissions_components_libraries_and_landscape(self):
        app_dir = Path(__file__).parents[2]
        nsh_config = json.loads((app_dir / "nsh.json").read_text(encoding="utf-8"))
        self.assertIs(nsh_config["android"]["allowBackup"], False)
        self.assertEqual(
            nsh_config["android"]["libraries"],
            [".nsh/android/super-looi-native.aar"],
        )

        plugins_config = json.loads((app_dir / "native/plugins.json").read_text(encoding="utf-8"))
        self.assertEqual(plugins_config, {"orientation": "landscape"})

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
        self.assertEqual(meta["ios"]["linkerArgs"], ["-Wl,-rpath,/usr/lib/swift"])
        self.assertEqual(meta["ios"]["infoPlist"], ios_plist)

        meta_android = meta["android"]
        self.assertEqual(
            meta_android["libraries"],
            [".nsh/android/super-looi-native.aar"],
        )
        expected_permissions = [
            "android.permission.CAMERA",
            "android.permission.RECORD_AUDIO",
            "android.permission.MODIFY_AUDIO_SETTINGS",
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

        init_prov = providers["com.superlooi.nsh.SuperLooiInitProvider"]
        self.assertEqual(init_prov.get(f"{ANDROID_NS}exported"), "false")
        self.assertEqual(init_prov.get(f"{ANDROID_NS}authorities"), "${applicationId}.superlooi-init")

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
