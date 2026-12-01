#!/usr/bin/env python3
import base64
import gzip
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit
import zlib


PROTOCOL = "mailmanager-dot-admin-v1"
SERVICE = "mailmanager-dot.service"
PREFIX = "MAILMANAGER_DOT_"
VERSION = r"(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}"
INSTALL = re.compile(rf"mailmanager-dot install ({VERSION}) ([a-f0-9]{{64}}) ([1-9][0-9]{{0,8}})")
MAX_ARCHIVE = 32 * 1024 * 1024
TAR_BLOCK = 512
FILE_LIMITS = {"server.cjs": 64 * 1024 * 1024, "manifest.json": 16 * 1024}
SYSTEMCTL = "/usr/bin/systemctl"


class AdminError(Exception):
    pass


class Layout:
    def __init__(self, home):
        self.home = home
        self.state = home / ".local/share/mailmanager-dot"
        self.releases = self.state / "releases"
        self.current = self.state / "current"
        self.helper = self.state / "mailmanager-dot-admin.py"
        self.config = home / ".config/mailmanager-dot/service.env"
        self.unit = home / ".config/systemd/user" / SERVICE
        self.keys = home / ".ssh/authorized_keys"


def version_tuple(version):
    return tuple(map(int, version.split(".")))


def selected_version(layout):
    if layout.current.is_symlink():
        raise AdminError("operation")
    if not layout.current.exists():
        return None
    with layout.current.open("rb") as pointer:
        version = pointer.read(64).decode("ascii")
    if not re.fullmatch(VERSION, version):
        raise AdminError("operation")
    release = layout.releases / version
    program = release / "server.cjs"
    if release.is_symlink() or program.is_symlink() or not program.is_file():
        raise AdminError("operation")
    return version


def select_version(layout, version):
    if version is None:
        layout.current.unlink(missing_ok=True)
        return
    temporary_write(layout.current, version.encode("ascii"), 0o600)


def temporary_write(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temp = Path(output.name)
        try:
            output.write(data)
            output.close()
            temp.chmod(mode)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def user_systemctl(layout, *args):
    runtime = "/run/user/" + str(os.getuid())
    return subprocess.run(
        [SYSTEMCTL, "--user", *args], text=True, capture_output=True, timeout=15,
        env={
            "HOME": str(layout.home), "LC_ALL": "C", "XDG_RUNTIME_DIR": runtime,
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=" + runtime + "/bus",
        },
        check=False,
    )


def service_state(layout):
    result = user_systemctl(layout, "show", "--property=LoadState,ActiveState", SERVICE)
    values = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    if values.get("LoadState") == "not-found":
        return "missing"
    if result.returncode or values.get("LoadState") != "loaded":
        raise AdminError("configuration")
    service = values.get("ActiveState")
    if service in {"active", "failed"}:
        return service
    return "inactive"


def required_https(text, origin=False):
    parsed = urlsplit(text)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
        raise ValueError
    if parsed.port == 0:
        raise ValueError
    if origin and (parsed.query or parsed.path not in {"", "/"}):
        raise ValueError
    return parsed


def service_config(layout):
    if not layout.config.exists():
        return None
    try:
        with layout.config.open("rb") as source:
            contents = source.read(64 * 1024 + 1)
        if len(contents) > 64 * 1024:
            raise ValueError
        values = {}
        for line in contents.decode("utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            key, separator, value = line.partition("=")
            if not re.fullmatch(r"MAILMANAGER_DOT_[A-Z0-9_]+", key) or not separator or key in values:
                raise ValueError
            fields = shlex.split(value, comments=True)
            if len(fields) > 1:
                raise ValueError
            values[key] = fields[0] if fields else ""

        def configured_value(key):
            value = values[PREFIX + key].strip()
            if not value or "\x00" in value:
                raise ValueError
            return value

        required_https(configured_value("ORIGIN"), origin=True)
        if required_https(configured_value("OAUTH_ISSUER")).query:
            raise ValueError
        required_https(configured_value("OAUTH_JWKS_URL"))
        configured_value("OAUTH_SUBJECT")
        storage = configured_value("STORAGE_KEY")
        binary_key = base64.b64decode(storage, validate=True)
        if len(binary_key) != 32 or base64.b64encode(binary_key).decode("ascii") != storage:
            raise ValueError
        if not re.fullmatch(r"[!-~]{32,4096}", configured_value("MANAGEMENT_TOKEN")):
            raise ValueError

        cert = values.get(PREFIX + "TLS_CERT_FILE")
        key = values.get(PREFIX + "TLS_KEY_FILE")
        if bool(cert) != bool(key):
            raise ValueError
        for filename, kind in ((cert, "TLS_CERT_FILE"), (key, "TLS_KEY_FILE")):
            if filename:
                path = Path(filename)
                if not path.is_absolute() or not path.is_file() or not os.access(path, os.R_OK):
                    raise ValueError
                values[PREFIX + kind] = str(path)
        bind = values.get(PREFIX + "BIND") or "127.0.0.1"
        if bind != "localhost":
            bind = str(ipaddress.ip_address(bind))
        if not cert and bind not in {"127.0.0.1", "::1", "localhost"}:
            raise ValueError
        port = values.get(PREFIX + "PORT") or "8787"
        if not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
            raise ValueError
        database = (layout.state / (values.get(PREFIX + "DATABASE") or "mailmanager-dot.sqlite3")).resolve()
        if layout.state.resolve() not in database.parents or layout.releases.resolve() in database.parents:
            raise ValueError
        values.update({PREFIX + "BIND": bind, PREFIX + "PORT": port, PREFIX + "DATABASE": str(database)})
        return values
    except (OSError, KeyError, ValueError, RuntimeError):
        raise AdminError("configuration") from None


def read_artifact(source, archive, size, digest):
    if size < 1 or size > MAX_ARCHIVE:
        raise AdminError("checksum")
    actual = hashlib.sha256()
    with archive.open("wb") as output:
        remaining = size
        while remaining:
            chunk = source.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise AdminError("checksum")
            actual.update(chunk)
            output.write(chunk)
            remaining -= len(chunk)
        if source.read(1) or actual.hexdigest() != digest:
            raise AdminError("checksum")


def unpack_artifact(archive, target, version):
    found = set()
    try:
        with gzip.open(archive, "rb") as source:
            while True:
                header = source.read(TAR_BLOCK)
                if header == bytes(TAR_BLOCK):
                    if source.read(TAR_BLOCK) != bytes(TAR_BLOCK):
                        raise AdminError("checksum")
                    padding = source.read(64 * 1024 + 1)
                    if len(padding) > 64 * 1024 or any(padding):
                        raise AdminError("checksum")
                    break
                entry = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
                if (entry.name not in FILE_LIMITS or entry.name in found or entry.linkname
                    or entry.type not in (tarfile.REGTYPE, tarfile.AREGTYPE)
                    or not 0 < entry.size <= FILE_LIMITS[entry.name]):
                    raise AdminError("checksum")
                remaining = entry.size
                with (target / entry.name).open("xb") as output:
                    while remaining:
                        chunk = source.read(min(remaining, 1024 * 1024))
                        if not chunk:
                            raise AdminError("checksum")
                        output.write(chunk)
                        remaining -= len(chunk)
                padding_size = -entry.size % TAR_BLOCK
                if source.read(padding_size) != bytes(padding_size):
                    raise AdminError("checksum")
                found.add(entry.name)
        if found != FILE_LIMITS.keys():
            raise AdminError("checksum")
        manifest = json.loads((target / "manifest.json").read_bytes())
        if not isinstance(manifest, dict) or manifest.get("name") != "mailmanager-dot" or manifest.get("version") != version:
            raise AdminError("checksum")
    except (gzip.BadGzipFile, tarfile.HeaderError, EOFError, UnicodeError, ValueError, zlib.error):
        raise AdminError("checksum") from None


def healthy(config, version):
    bind = config[PREFIX + "BIND"]
    host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(bind, bind)
    port = int(config[PREFIX + "PORT"])
    cert_path = config.get(PREFIX + "TLS_CERT_FILE")
    probe = http.client.HTTPConnection(host, port, timeout=1)
    if cert_path:
        certificate = re.search(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
                                Path(cert_path).read_text(encoding="ascii"), re.DOTALL)
        if not certificate:
            return False
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        # Verify the configured leaf before sending the local HTTP request.
        context.verify_mode = ssl.CERT_NONE
        probe = http.client.HTTPSConnection(host, port, timeout=1, context=context)
    try:
        if cert_path:
            probe.connect()
            if probe.sock.getpeercert(binary_form=True) != ssl.PEM_cert_to_DER_cert(certificate[0]):
                return False
        probe.request("GET", "/healthz", headers={"Accept": "application/json", "Connection": "close"})
        response = probe.getresponse()
        body = response.read(4097)
        if response.status != 200 or len(body) > 4096:
            return False
        result = json.loads(body)
        return isinstance(result, dict) and result.get("status") == "ready" and result.get("version") == version
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        probe.close()


def start_service(layout, action, config, version):
    if config is None or version is None:
        raise AdminError("configuration")
    try:
        if user_systemctl(layout, action, SERVICE).returncode == 0:
            end = time.monotonic() + 12
            while time.monotonic() < end:
                if healthy(config, version) and service_state(layout) == "active":
                    return
                time.sleep(0.25)
    except (OSError, ValueError, subprocess.SubprocessError, AdminError):
        raise AdminError("start") from None
    raise AdminError("start")


def identical_release(staged, existing):
    if existing.is_symlink() or not existing.is_dir():
        raise AdminError("operation")
    for name in FILE_LIMITS:
        source = existing / name
        if source.is_symlink() or not source.is_file():
            raise AdminError("operation")
        with (staged / name).open("rb") as first, source.open("rb") as second:
            while True:
                block = first.read(1024 * 1024)
                if block != second.read(1024 * 1024):
                    return False
                if not block:
                    break
    return True


def install_release(layout, version, digest, size, source):
    old = selected_version(layout)
    if old is not None and version_tuple(version) < version_tuple(old):
        raise AdminError("version")
    previous_state = service_state(layout)
    if previous_state == "missing":
        raise AdminError("configuration")
    config = service_config(layout)
    if config is None and previous_state == "active":
        raise AdminError("configuration")
    with tempfile.TemporaryDirectory(prefix=".install-", dir=layout.state) as directory:
        work = Path(directory)
        archive = work / "dot-server.tar.gz"
        unpacked = work / "release"
        unpacked.mkdir()
        read_artifact(source, archive, size, digest)
        unpack_artifact(archive, unpacked, version)
        release = layout.releases / version
        created = not release.exists()
        if not created:
            if not identical_release(unpacked, release):
                raise AdminError("version")
        else:
            os.replace(unpacked, release)
        if old == version:
            if config is not None and previous_state != "active":
                start_service(layout, "start", config, version)
            return
        select_version(layout, version)
        if config is None:
            return
        try:
            start_service(layout, "restart", config, version)
        except AdminError:
            select_version(layout, old)
            try:
                if previous_state == "active" and old is not None:
                    start_service(layout, "restart", config, old)
                elif user_systemctl(layout, "stop", SERVICE).returncode:
                    raise AdminError("start")
            except (AdminError, OSError, subprocess.SubprocessError):
                raise AdminError("start") from None
            if created:
                for name in FILE_LIMITS:
                    (release / name).unlink()
                release.rmdir()
            raise


def status(layout):
    try:
        configured = service_config(layout) is not None
    except AdminError:
        configured = False
    return {"version": selected_version(layout), "service": service_state(layout), "configured": configured}


def dispatch(layout, command, source):
    match = INSTALL.fullmatch(command)
    if match:
        install_release(layout, match[1], match[2], int(match[3]), source)
    elif command in {"mailmanager-dot start", "mailmanager-dot restart"}:
        start_service(layout, command.split(" ")[1], service_config(layout), selected_version(layout))
    elif command == "mailmanager-dot stop":
        if user_systemctl(layout, "stop", SERVICE).returncode:
            raise AdminError("operation")
    elif command not in {"mailmanager-dot verify", "mailmanager-dot status"}:
        raise AdminError("operation")
    result = status(layout)
    if command == "mailmanager-dot verify" and result["service"] == "missing":
        raise AdminError("configuration")
    return result


def add_public_key(path, public_key, forced_command):
    with public_key.open("rb") as source:
        raw = source.read(16385)
    lines = raw.decode("utf-8").strip().splitlines()
    if len(raw) > 16384 or len(lines) != 1:
        raise AdminError("configuration")
    parts = lines[0].split(None, 2)
    if len(parts) < 2 or parts[0] not in {"ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256",
                                        "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"}:
        raise AdminError("configuration")
    key_type, encoded = parts[:2]
    blob = base64.b64decode(encoded, validate=True)
    length = int.from_bytes(blob[:4], "big")
    if blob[4:4 + length] != key_type.encode("ascii") or len(blob) <= 4 + length:
        raise AdminError("configuration")
    material = key_type.encode("ascii") + b" " + encoded.encode("ascii")
    options = 'restrict,command="' + forced_command.replace("\\", "\\\\").replace('"', '\\"') + '" '
    line = options.encode("utf-8") + material + b" mailmanager-dot-desktop"
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.parent.is_symlink():
        raise AdminError("configuration")
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "a+b") as keys:
        if not stat.S_ISREG(os.fstat(keys.fileno()).st_mode):
            raise AdminError("configuration")
        os.fchmod(keys.fileno(), 0o600)
        keys.seek(0)
        existing = keys.read()
        matching = re.compile(rb"(?:^|[ \t])" + re.escape(key_type.encode("ascii"))
                              + rb"[ \t]+" + re.escape(encoded.encode("ascii")) + rb"(?:[ \t]|$)")
        previous = [entry for entry in existing.splitlines() if matching.search(entry) and not entry.lstrip().startswith(b"#")]
        if previous:
            if all(entry == line for entry in previous):
                return
            raise AdminError("configuration")
        keys.write((b"\n" if existing and not existing.endswith(b"\n") else b"") + line + b"\n")


def systemd_arg(path):
    return json.dumps(str(path).replace("%", "%%").replace("$", "$$"), ensure_ascii=False)


def prepare(layout, public_key):
    node = shutil.which("node")
    if not node:
        raise AdminError("configuration")
    node = Path(node).resolve()
    result = subprocess.run([node, "--version"], text=True, capture_output=True, check=False, timeout=5)
    version = re.fullmatch(r"v(" + VERSION + ")", result.stdout.strip())
    if result.returncode or not version or version_tuple(version[1]) < (22, 13, 0):
        raise AdminError("configuration")
    python = Path(sys.executable).resolve()
    if layout.config.parent.is_symlink():
        raise AdminError("configuration")
    layout.config.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    layout.config.parent.chmod(0o700)
    layout.unit.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary_write(layout.helper, Path(__file__).read_bytes(), 0o700)
    exec_start = " ".join([systemd_arg(python), systemd_arg(layout.helper), "serve", systemd_arg(node)])
    unit = (
        "[Unit]\nDescription=MailManager Dot\n"
        "ConditionPathExists=%h/.local/share/mailmanager-dot/current\n"
        "ConditionPathExists=%h/.config/mailmanager-dot/service.env\n"
        "\n[Service]\nType=simple\n"
        f"ExecStart={exec_start}\n"
        "Restart=on-failure\nRestartSec=2\nTimeoutStopSec=8\nUMask=0077\n"
        "\n[Install]\nWantedBy=default.target\n"
    )
    temporary_write(layout.unit, unit.encode("utf-8"), 0o600)
    for args in (("daemon-reload",), ("enable", SERVICE)):
        if user_systemctl(layout, *args).returncode:
            raise AdminError("configuration")
    forced = shlex.join([str(python), str(layout.helper), "ssh"])
    add_public_key(layout.keys, public_key, forced)
    return status(layout)


def serve(layout, node):
    version = selected_version(layout)
    config = service_config(layout)
    if version is None or config is None:
        raise AdminError("configuration")
    config[PREFIX + "VERSION"] = version
    config["HOME"] = str(layout.home)
    config["PATH"] = "/usr/local/bin:/usr/bin:/bin"
    Path(config[PREFIX + "DATABASE"]).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chdir(layout.state)
    os.execve(node, [node, str(layout.releases / version / "server.cjs")], config)


def main():
    args = sys.argv[1:]
    ssh = args == ["ssh"]
    original = os.environ.get("SSH_ORIGINAL_COMMAND")
    try:
        if sys.platform != "linux" or os.getuid() == 0 or os.getuid() != os.geteuid():
            raise AdminError("configuration")
        import fcntl
        import pwd
        layout = Layout(Path(pwd.getpwuid(os.getuid()).pw_dir))
        os.umask(0o077)
        if layout.state.is_symlink() or layout.releases.is_symlink():
            raise AdminError("configuration")
        if len(args) == 2 and args[0] == "serve" and original is None:
            serve(layout, args[1])
        if not ssh and not (len(args) == 2 and args[0] == "prepare" and original is None):
            raise AdminError("operation")
        if not ssh:
            layout.releases.mkdir(mode=0o700, parents=True, exist_ok=True)
            layout.state.chmod(0o700)
        if not layout.releases.is_dir():
            raise AdminError("configuration")
        with (layout.state / ".admin.lock").open("a+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = dispatch(layout, original or "", sys.stdin.buffer) if ssh else prepare(layout, Path(args[1]))
        payload = {"ok": True, **result}
    except AdminError as error:
        payload = {"ok": False, "error": str(error)}
    except (OSError, ValueError, subprocess.SubprocessError):
        payload = {"ok": False, "error": "operation"}
    print(json.dumps({"protocol": PROTOCOL, **payload}, separators=(",", ":")), flush=True)
    return 0 if ssh or payload["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
