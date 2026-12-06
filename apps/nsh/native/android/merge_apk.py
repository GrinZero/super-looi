"""Apply irreducible Android binary manifest patches before APK signing."""
import shutil
import sys
import zipfile
from patch_manifest import patch


def merge(original, out, orientation="landscape"):
    # Android's ZIP implementation accepts ZIP32 through 4 GiB. Python's default
    # switches its central directory to ZIP64 at 2 GiB, breaking large debug APKs.
    zipfile.ZIP64_LIMIT = 0xFFFFFFFF
    with zipfile.ZipFile(original) as src, zipfile.ZipFile(out, "w", allowZip64=False) as dst:
        names = src.namelist()
        if len(names) != len(set(names)):
            raise ValueError("Duplicate APK entry")
        manifest = src.read("AndroidManifest.xml")
        for item in src.infolist():
            if item.filename.startswith("META-INF/") or item.filename == "AndroidManifest.xml":
                continue
            info = zipfile.ZipInfo(item.filename, date_time=item.date_time)
            info.compress_type = item.compress_type
            info.external_attr = item.external_attr
            with src.open(item) as reader, dst.open(info, "w") as writer:
                shutil.copyfileobj(reader, writer, 1024 * 1024)
        dst.writestr("AndroidManifest.xml", patch(manifest, orientation), compress_type=zipfile.ZIP_DEFLATED)


if __name__ == "__main__":
    original, out, orientation = sys.argv[1:]
    merge(original, out, orientation)
