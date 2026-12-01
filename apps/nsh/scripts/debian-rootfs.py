"""Build the mobile root filesystem from pinned Debian distribution artifacts."""
import copy
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request


def fetch(path, source, registry=False):
    if not path.exists():
        headers = {}
        if registry:
            url = "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/debian:pull"
            with urllib.request.urlopen(url) as response:
                headers["Authorization"] = "Bearer " + json.load(response)["token"]
        request = urllib.request.Request(source["url"], headers=headers)
        with tempfile.TemporaryDirectory(dir=path.parent) as work:
            staged = Path(work) / path.name
            with urllib.request.urlopen(request, timeout=90) as response, staged.open("wb") as output:
                shutil.copyfileobj(response, output)
            if hashlib.sha256(staged.read_bytes()).hexdigest() != source["sha256"]:
                raise ValueError(f"Debian source digest mismatch: {source['url']}")
            staged.replace(path)
    elif hashlib.sha256(path.read_bytes()).hexdigest() != source["sha256"]:
        raise ValueError(f"Debian cache digest mismatch: {path}")


def add(archive, name, data=None):
    info = tarfile.TarInfo(name)
    if data is None:
        info.type, info.mode = tarfile.DIRTYPE, 0o755
    else:
        info.size = len(data)
    archive.addfile(info, io.BytesIO(data) if data is not None else None)


def build(cache, target):
    sources = json.loads((Path(__file__).resolve().parents[1] / "native/linux/sources.lock.json").read_text())
    base = cache / (sources["debian"]["sha256"] + ".tar.gz")
    certs = cache / (sources["caCertificates"]["sha256"] + ".deb")
    fetch(base, sources["debian"], registry=True)
    fetch(certs, sources["caCertificates"])
    payload = subprocess.check_output(["ar", "p", str(certs), "data.tar.xz"])
    with tarfile.open(fileobj=io.BytesIO(payload)) as package:
        trust = b"".join(package.extractfile(m).read() for m in package
                         if m.name.startswith("./usr/share/ca-certificates/mozilla/") and m.name.endswith(".crt"))
    if not trust:
        raise ValueError("Debian ca-certificates contains no Mozilla certificates")
    with tempfile.TemporaryDirectory(dir=cache) as work:
        staged = Path(work) / target.name
        with tarfile.open(base) as source, tarfile.open(staged, "w:gz", compresslevel=3) as dest:
            for member in source:
                if member.islnk():
                    # Android extracts this tar before PRoot can emulate hard links.
                    contents = source.extractfile(member)
                    member = copy.copy(member)
                    member.type, member.linkname, member.size = tarfile.REGTYPE, "", contents.seek(0, 2)
                    contents.seek(0)
                    dest.addfile(member, contents)
                else:
                    dest.addfile(member, source.extractfile(member) if member.isfile() else None)
            add(dest, "etc/ssl")
            add(dest, "etc/ssl/certs")
            add(dest, "etc/ssl/certs/ca-certificates.crt", trust)
            add(dest, "etc/apt/apt.conf.d/90looi-mobile", b'APT::Cache-Start "100663296";\nDpkg::Use-Pty "0";\n')
        staged.replace(target)


if __name__ == "__main__":
    build(Path(sys.argv[1]), Path(sys.argv[2]))
