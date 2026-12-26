"""Build a deterministic Android library (.aar) for NSH `android.libraries`."""
from __future__ import annotations

import argparse
import io
import os
import shutil
import zipfile
from pathlib import Path

FIXED_ZIP_TIME = (2020, 1, 1, 0, 0, 0)
REGULAR_FILE_ATTR = 0o644 << 16
AAR_MANIFEST = (
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android"'
    ' package="com.superlooi.nsh">\n'
    '    <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />\n'
    '    <uses-permission android:name="android.permission.BLUETOOTH_ADMIN" android:maxSdkVersion="30" />\n'
    '    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" android:usesPermissionFlags="neverForLocation" />\n'
    '    <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />\n'
    '    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" android:maxSdkVersion="30" />\n'
    '    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" android:maxSdkVersion="30" />\n'
    '    <queries>\n'
    '        <intent><action android:name="android.intent.action.TTS_SERVICE" /></intent>\n'
    '    </queries>\n'
    '</manifest>\n'
).encode("utf-8")


def _zip_info(name: str, compress_type: int) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(name, date_time=FIXED_ZIP_TIME)
    info.compress_type = compress_type
    info.external_attr = REGULAR_FILE_ATTR
    return info


def build_classes_jar(classes_dir: Path) -> bytes:
    class_files = sorted(
        path for path in classes_dir.rglob("*.class") if path.is_file()
    )
    if not class_files:
        raise ValueError(f"No compiled .class files found under {classes_dir}")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as jar:
        for path in class_files:
            rel = path.relative_to(classes_dir).as_posix()
            jar.writestr(_zip_info(rel, zipfile.ZIP_DEFLATED), path.read_bytes())
    return buffer.getvalue()


def _stream_file(dst: zipfile.ZipFile, source: Path, arcname: str, compress_type: int) -> None:
    if not source.is_file():
        raise FileNotFoundError(f"Missing AAR input file: {source}")
    info = _zip_info(arcname, compress_type)
    with source.open("rb") as reader, dst.open(info, "w") as writer:
        shutil.copyfileobj(reader, writer, 1024 * 1024)


def build_aar(
    classes_dir: Path,
    out_path: Path,
    sherpa_cache: Path | None = None,
    linux_cache: Path | None = None,
    linux_rootfs: Path | None = None,
    licenses_dir: Path | None = None,
) -> Path:
    zipfile.ZIP64_LIMIT = 0xFFFFFFFF
    classes_jar = build_classes_jar(classes_dir)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    staged = out_path.with_name(f"{out_path.name}.{os.getpid()}.tmp")
    try:
        with zipfile.ZipFile(staged, "w", allowZip64=False) as aar:
            aar.writestr(_zip_info("AndroidManifest.xml", zipfile.ZIP_DEFLATED), AAR_MANIFEST)
            aar.writestr(_zip_info("R.txt", zipfile.ZIP_DEFLATED), b"int xml looi_phone 0\n")
            aar.writestr(_zip_info("res/xml/looi_phone.xml", zipfile.ZIP_DEFLATED),
                         (Path(__file__).parent / "looi_phone.xml").read_bytes())
            aar.writestr(_zip_info("classes.jar", zipfile.ZIP_STORED), classes_jar)

            jni_entries: list[tuple[str, Path]] = []
            if sherpa_cache is not None:
                jni_root = sherpa_cache / "android" / "jniLibs"
                for abi in ("arm64-v8a", "armeabi-v7a", "x86_64"):
                    abi_dir = jni_root / abi
                    if not abi_dir.is_dir():
                        if abi == "arm64-v8a":
                            raise FileNotFoundError(f"Missing sherpa-onnx jniLibs ABI directory: {abi_dir}")
                        continue
                    for library in ("libonnxruntime.so", "libsherpa-onnx-c-api.so"):
                        jni_entries.append((f"jni/{abi}/{library}", abi_dir / library))

            if linux_cache is not None:
                proot_dir = linux_cache / "android" / "jniLibs" / "arm64-v8a"
                for library in ("libproot.so", "libproot-loader.so"):
                    jni_entries.append((f"jni/arm64-v8a/{library}", proot_dir / library))

            for arcname, source in sorted(jni_entries, key=lambda item: item[0]):
                _stream_file(aar, source, arcname, zipfile.ZIP_STORED)

            if linux_rootfs is not None:
                _stream_file(aar, linux_rootfs, "assets/debian-13.8-arm64.tar.gz", zipfile.ZIP_STORED)

            if licenses_dir is not None:
                if not licenses_dir.is_dir():
                    raise FileNotFoundError(f"Missing licenses directory: {licenses_dir}")
                for license_file in sorted(licenses_dir.iterdir(), key=lambda p: p.name):
                    if license_file.is_file():
                        _stream_file(
                            aar,
                            license_file,
                            f"assets/licenses/linux-shell/{license_file.name}",
                            zipfile.ZIP_DEFLATED,
                        )
        os.replace(staged, out_path)
    finally:
        if staged.exists():
            staged.unlink()
    return out_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Build deterministic Super LOOI Android AAR")
    parser.add_argument("--classes-dir", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--sherpa-cache", type=Path)
    parser.add_argument("--linux-cache", type=Path)
    parser.add_argument("--linux-rootfs", type=Path)
    parser.add_argument("--licenses-dir", type=Path)
    args = parser.parse_args()
    build_aar(
        classes_dir=args.classes_dir,
        out_path=args.out,
        sherpa_cache=args.sherpa_cache,
        linux_cache=args.linux_cache,
        linux_rootfs=args.linux_rootfs,
        licenses_dir=args.licenses_dir,
    )


if __name__ == "__main__":
    main()
