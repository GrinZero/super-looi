import hashlib
import json
import tempfile
import tomllib
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from build_aar import build_aar

ANDROID_NS = "{http://schemas.android.com/apk/res/android}"


class AndroidPluginTest(unittest.TestCase):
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
                self.assertIn(
                    "android.intent.action.TTS_SERVICE",
                    [action.get(f"{ANDROID_NS}name") for action in manifest.findall("queries/intent/action")],
                )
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
        self.assertEqual(nsh_config["android"]["screenOrientation"], "landscape")
        self.assertIs(nsh_config["android"]["allowBackup"], False)
        self.assertIs(nsh_config["android"]["extractNativeLibs"], True)
        self.assertEqual(
            nsh_config["android"]["libraries"],
            [".nsh/android/super-looi-native.aar"],
        )
        self.assertFalse((app_dir / "native/plugins.json").exists())
        self.assertFalse((app_dir / "native/android/patch_manifest.py").exists())
        self.assertFalse((app_dir / "native/android/merge_apk.py").exists())
        self.assertFalse((app_dir / "scripts/native-bin/apksigner").exists())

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
