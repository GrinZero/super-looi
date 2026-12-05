"""Build the mobile root filesystem from pinned Debian distribution artifacts."""
import copy
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request


def _origin(url):
    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme.lower()
    default_port = 443 if scheme == "https" else 80 if scheme == "http" else None
    return (scheme, (parsed.hostname or "").lower(), parsed.port or default_port)


class _CrossOriginAuthStripRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and _origin(req.full_url) != _origin(newurl):
            for header_dict in (redirected.headers, redirected.unredirected_hdrs):
                for key in list(header_dict):
                    if key.lower() == "authorization":
                        del header_dict[key]
        return redirected


def _format_http_error(stage, exc):
    parsed = urllib.parse.urlsplit(exc.geturl() or "")
    host = parsed.netloc or "<unknown-host>"
    body = ""
    try:
        raw = exc.read(512)
    except OSError:
        raw = b""
    finally:
        exc.close()
    if raw:
        snippet = " ".join(raw.decode("utf-8", errors="replace").split())[:300]
        snippet = re.sub(r"(?i)(Bearer\s+)\S+", r"\1<redacted>", snippet)
        body = f" body={snippet}"
    return f"{stage} failed: host={host} status={exc.code} reason={exc.reason}{body}"


def fetch(path, source, registry=False):
    if not path.exists():
        opener = urllib.request.build_opener(_CrossOriginAuthStripRedirectHandler())
        headers = {}
        if registry:
            url = "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/debian:pull"
            try:
                with opener.open(url, timeout=25) as response:
                    headers["Authorization"] = "Bearer " + json.load(response)["token"]
            except urllib.error.HTTPError as exc:
                raise RuntimeError(_format_http_error("debian-rootfs.fetch.token", exc)) from exc
        request = urllib.request.Request(source["url"], headers=headers)
        with tempfile.TemporaryDirectory(dir=path.parent) as work:
            staged = Path(work) / path.name
            for attempt in range(3):
                try:
                    with opener.open(request, timeout=25) as response, staged.open("wb") as output:
                        shutil.copyfileobj(response, output)
                    break
                except urllib.error.HTTPError as exc:
                    detail = _format_http_error("debian-rootfs.fetch.download", exc)
                    if attempt == 2 or (400 <= exc.code < 500 and exc.code not in (408, 429)):
                        raise RuntimeError(detail) from exc
                except OSError:
                    if attempt == 2:
                        raise
            if hashlib.sha256(staged.read_bytes()).hexdigest() != source["sha256"]:
                raise ValueError(f"Debian source digest mismatch: {source['url']}")
            staged.replace(path)
    elif hashlib.sha256(path.read_bytes()).hexdigest() != source["sha256"]:
        raise ValueError(f"Debian cache digest mismatch: {path}")


def add(archive, name, data=None, mode=None):
    info = tarfile.TarInfo(name)
    if data is None:
        info.type, info.mode = tarfile.DIRTYPE, 0o755 if mode is None else mode
    else:
        info.size = len(data)
        info.mode = 0o644 if mode is None else mode
    archive.addfile(info, io.BytesIO(data) if data is not None else None)


def add_symlink(archive, name, target):
    """Add a symbolic link entry to the rootfs tar archive."""
    info = tarfile.TarInfo(name)
    info.type = tarfile.SYMTYPE
    info.linkname = target
    info.mode = 0o777
    archive.addfile(info)


def norm_path(name):
    return name.lstrip("./").rstrip("/")


def open_tar_bytes(member_name, payload):
    if member_name.endswith(".xz"):
        return tarfile.open(fileobj=io.BytesIO(payload), mode="r:xz")
    if member_name.endswith(".gz"):
        return tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz")
    if member_name.endswith(".bz2"):
        return tarfile.open(fileobj=io.BytesIO(payload), mode="r:bz2")
    if member_name.endswith(".tar"):
        return tarfile.open(fileobj=io.BytesIO(payload), mode="r:")
    raise ValueError(f"Unsupported Debian archive member compression: {member_name}")


def parse_control_fields(control_text):
    fields = {}
    current_key = None
    for line in control_text.splitlines():
        if not line:
            continue
        if line[0].isspace():
            if current_key is not None:
                fields[current_key] = fields[current_key] + "\n" + line
        elif ": " in line:
            key, value = line.split(": ", 1)
            fields[key] = value
            current_key = key
        elif ":" in line:
            key, value = line.split(":", 1)
            fields[key] = value.lstrip()
            current_key = key
    return fields


def format_status_stanza(control_text):
    lines = control_text.rstrip("\n").splitlines()
    out = []
    inserted = False
    for line in lines:
        out.append(line)
        if not inserted and line.startswith("Package:"):
            out.append("Status: install ok installed")
            inserted = True
    if not inserted:
        raise ValueError(f"Debian control stanza missing Package header:\n{control_text}")
    return "\n".join(out)


def ensure_parent_dirs(archive, rel, seen):
    parts = rel.split("/")
    for i in range(1, len(parts)):
        parent = "/".join(parts[:i])
        if parent not in seen:
            add(archive, parent)
            seen.add(parent)


def record_list_parents(list_entries, rel):
    parts = rel.split("/")
    for i in range(1, len(parts) + 1):
        list_entries.add("/" + "/".join(parts[:i]))


def merge_deb(deb_path, dest, seen, usrmerge_dirs, status_blocks):
    members = subprocess.check_output(["ar", "t", str(deb_path)], text=True).splitlines()
    control_name = next((m for m in members if m.startswith("control.tar")), None)
    data_name = next((m for m in members if m.startswith("data.tar")), None)
    if not control_name or not data_name:
        raise ValueError(f"Malformed Debian package {deb_path}: members={members}")

    control_bytes = subprocess.check_output(["ar", "p", str(deb_path), control_name])
    control_files = {}
    with open_tar_bytes(control_name, control_bytes) as control_tar:
        for m in control_tar:
            if not m.isfile():
                continue
            rel = norm_path(m.name)
            if not rel:
                continue
            control_files[rel] = (control_tar.extractfile(m).read(), m.mode & 0o7777)

    if "control" not in control_files:
        raise ValueError(f"Debian package missing control file: {deb_path}")
    control_text = control_files["control"][0].decode("utf-8")
    fields = parse_control_fields(control_text)
    package = fields["Package"]
    arch = fields.get("Architecture", "all")
    info_prefix = f"{package}:{arch}" if fields.get("Multi-Arch") == "same" else package
    status_blocks.append(format_status_stanza(control_text))

    ensure_parent_dirs(dest, f"var/lib/dpkg/info/{info_prefix}.list", seen)
    for name, (content, mode) in sorted(control_files.items()):
        if name == "control":
            continue
        info_path = f"var/lib/dpkg/info/{info_prefix}.{Path(name).name}"
        if info_path in seen:
            raise ValueError(f"Duplicate dpkg info entry {info_path}")
        add(dest, info_path, content, mode=mode)
        seen.add(info_path)

    data_bytes = subprocess.check_output(["ar", "p", str(deb_path), data_name])
    list_entries = {"/."}
    with open_tar_bytes(data_name, data_bytes) as data_tar:
        for member in data_tar:
            rel = norm_path(member.name)
            if not rel:
                continue
            head, *rest = rel.split("/", 1)
            if head in usrmerge_dirs:
                rel = usrmerge_dirs[head] + ("/" + rest[0] if rest else "")
            record_list_parents(list_entries, rel)
            if member.isdir():
                if rel in seen:
                    continue
                ensure_parent_dirs(dest, rel, seen)
                copy_member = copy.copy(member)
                copy_member.name = rel
                dest.addfile(copy_member)
                seen.add(rel)
                continue

            if rel in seen:
                raise ValueError(f"Debian package {package} conflicts with existing path {rel}")
            ensure_parent_dirs(dest, rel, seen)
            copy_member = copy.copy(member)
            copy_member.name = rel
            if member.islnk():
                contents = data_tar.extractfile(member)
                data = contents.read()
                copy_member.type, copy_member.linkname, copy_member.size = tarfile.REGTYPE, "", len(data)
                dest.addfile(copy_member, io.BytesIO(data))
            else:
                dest.addfile(copy_member, data_tar.extractfile(member) if member.isfile() else None)
            seen.add(rel)

    ordered = ["/."] + sorted(p for p in list_entries if p != "/.")
    list_path = f"var/lib/dpkg/info/{info_prefix}.list"
    if list_path in seen:
        raise ValueError(f"Duplicate dpkg list entry {list_path}")
    add(dest, list_path, ("\n".join(ordered) + "\n").encode("utf-8"), mode=0o644)
    seen.add(list_path)


def build(cache, target):
    sources = json.loads((Path(__file__).resolve().parents[1] / "native/linux/sources.lock.json").read_text())
    base = cache / (sources["debian"]["sha256"] + ".tar.gz")
    certs = cache / (sources["caCertificates"]["sha256"] + ".deb")
    fetch(base, sources["debian"], registry=True)
    fetch(certs, sources["caCertificates"])
    packages = []
    for pkg in sources.get("packages", []):
        pkg_path = cache / (pkg["sha256"] + ".deb")
        fetch(pkg_path, pkg)
        packages.append(pkg_path)

    payload = subprocess.check_output(["ar", "p", str(certs), "data.tar.xz"])
    with tarfile.open(fileobj=io.BytesIO(payload)) as package:
        trust = b"".join(package.extractfile(m).read() for m in package
                         if m.name.startswith("./usr/share/ca-certificates/mozilla/") and m.name.endswith(".crt"))
    if not trust:
        raise ValueError("Debian ca-certificates contains no Mozilla certificates")

    seen = set()
    usrmerge_dirs = {}
    dpkg_status_bytes = None
    extra_status_blocks = []

    with tempfile.TemporaryDirectory(dir=cache) as work:
        staged = Path(work) / target.name
        with tarfile.open(base) as source, tarfile.open(staged, "w:gz", compresslevel=3) as dest:
            for member in source:
                rel = norm_path(member.name)
                if rel == "var/lib/dpkg/status":
                    dpkg_status_bytes = source.extractfile(member).read()
                    continue
                if rel:
                    seen.add(rel)
                    if "/" not in rel and member.issym():
                        target_rel = norm_path(member.linkname)
                        if target_rel == f"usr/{rel}":
                            usrmerge_dirs[rel] = target_rel
                if member.islnk():
                    # Android extracts this tar before PRoot can emulate hard links.
                    contents = source.extractfile(member)
                    member = copy.copy(member)
                    member.type, member.linkname, member.size = tarfile.REGTYPE, "", contents.seek(0, 2)
                    contents.seek(0)
                    dest.addfile(member, contents)
                else:
                    dest.addfile(member, source.extractfile(member) if member.isfile() else None)

            if dpkg_status_bytes is None:
                raise ValueError("Base Debian rootfs is missing var/lib/dpkg/status")

            for pkg_path in packages:
                merge_deb(pkg_path, dest, seen, usrmerge_dirs, extra_status_blocks)

            ensure_parent_dirs(dest, "etc/ssl/certs/ca-certificates.crt", seen)
            if "etc/ssl/certs/ca-certificates.crt" not in seen:
                add(dest, "etc/ssl/certs/ca-certificates.crt", trust)
                seen.add("etc/ssl/certs/ca-certificates.crt")
            ensure_parent_dirs(dest, "etc/apt/apt.conf.d/90looi-mobile", seen)
            if "etc/apt/apt.conf.d/90looi-mobile" not in seen:
                add(dest, "etc/apt/apt.conf.d/90looi-mobile", b'APT::Cache-Start "100663296";\nDpkg::Use-Pty "0";\n')
                seen.add("etc/apt/apt.conf.d/90looi-mobile")
            ensure_parent_dirs(dest, "usr/lib/ssl", seen)
            if "usr/lib/ssl" not in seen:
                add_symlink(dest, "usr/lib/ssl", "/etc/ssl")
                seen.add("usr/lib/ssl")
            ensure_parent_dirs(dest, "usr/local/lib/python3.13/dist-packages", seen)
            if "usr/local/lib/python3.13/dist-packages" not in seen:
                add(dest, "usr/local/lib/python3.13/dist-packages")
                seen.add("usr/local/lib/python3.13/dist-packages")
            ensure_parent_dirs(dest, "etc/python3/debian_config", seen)
            if "etc/python3/debian_config" not in seen:
                add(
                    dest,
                    "etc/python3/debian_config",
                    b"[DEFAULT]\n# how to byte-compile (comma separated: standard, optimize)\nbyte-compile = standard\n",
                )
                seen.add("etc/python3/debian_config")
            ensure_parent_dirs(dest, "etc/pip.conf", seen)
            if "etc/pip.conf" not in seen:
                add(dest, "etc/pip.conf", b"[global]\nbreak-system-packages = true\n")
                seen.add("etc/pip.conf")

            merged_status = dpkg_status_bytes.decode("utf-8").rstrip()
            if extra_status_blocks:
                merged_status = merged_status + "\n\n" + "\n\n".join(extra_status_blocks)
            add(dest, "var/lib/dpkg/status", (merged_status + "\n").encode("utf-8"), mode=0o644)
        staged.replace(target)


if __name__ == "__main__":
    build(Path(sys.argv[1]), Path(sys.argv[2]))
