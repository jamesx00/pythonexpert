"""Build public/js/pyright/stubs.json: type information for the Python packages
that the execution server provides, for the in-browser Pyright.

Keep PACKAGES in step with the pip install line in jamesx00/piston
packages/python/3.10.0/build.sh. Run (needs pip):
    uv run --no-project --with pip python builds/build-python-stubs.py
"""

import ast
import json
import pathlib
import re
import subprocess
import sys
import tarfile
import tempfile
import warnings
import zipfile

# Runtime package -> distribution that holds its type information.
# Packages without stubs or inline types fall back to their .py source.
# Not here: sympy==1.14.0 (9 MB of source, no lesson uses it).
PACKAGES = [
    "numpy==2.2.6",
    "scipy-stubs==1.15.3.0",  # scipy==1.15.3
    "pandas-stubs==2.3.3.251201",  # pandas==2.3.3
    "pycrypto==2.6.1",
    "whoosh==2.7.4",
    "bcrypt==5.1.0",
    "types-passlib==1.7.7.20260211",  # passlib==1.9.6
    "xxhash==4.1.0",
    "base58==2.2.0",
    "cryptography==51.0.1",
    "PyNaCl==1.6.2",
    "Faker==40.69.0",
    "prettytable==3.18.0",
]

SKIP_DIRS = {"tests", "test", "SelfTest", "benchmarks", "__pycache__"}
# Faker locale data and its unidecode table: faker/proxy.pyi already types every
# provider method.
SKIP = re.compile(r"^faker/(decode/|providers/[^/]+/[^/]+/)")
OUT = pathlib.Path(__file__).parent.parent / "public/js/pyright/stubs.json"


def download(spec, dest):
    base = ["pip", "download", "--no-deps", "--quiet", "-d", str(dest), spec]
    wheel = ["--only-binary=:all:", "--python-version", "3.10",
             "--platform", "manylinux2014_x86_64", "--implementation", "cp"]
    if subprocess.run([sys.executable, "-m", *base, *wheel], stderr=subprocess.DEVNULL).returncode != 0:
        # pycrypto has no wheel: take the sdist.
        subprocess.run([sys.executable, "-m", *base, "--no-binary=:all:"], check=True)


def archive_files(path):
    """Yield (relative path, text) for each file in a wheel or sdist."""
    if path.suffix == ".whl":
        with zipfile.ZipFile(path) as z:
            for name in z.namelist():
                yield name, z.read(name)
    else:
        with tarfile.open(path) as t:
            for m in t.getmembers():
                parts = m.name.split("/")
                # sdist layout: <name>-<ver>/lib/<pkg>/...
                if m.isfile() and len(parts) > 2 and parts[1] == "lib":
                    yield "/".join(parts[2:]), t.extractfile(m).read()


def keep(name):
    parts = name.split("/")
    if ".dist-info" in parts[0] or ".data" in parts[0] or SKIP_DIRS & set(parts):
        return False
    if SKIP.match(name):
        return False
    return name.endswith((".pyi", ".py", "py.typed"))


def strip_docstrings(source):
    """Drop docstrings and comments from .py source. Pyright still infers types
    from the code, and the bundle gets much smaller."""
    try:
        tree = ast.parse(source)
        for node in ast.walk(tree):
            body = getattr(node, "body", None)
            if (isinstance(body, list) and body and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                    and isinstance(body[0].value.value, str)):
                node.body = body[1:] or [ast.Pass()]
        return ast.unparse(tree)
    except (SyntaxError, RecursionError):  # very deep files: keep as is
        return source


def main():
    warnings.simplefilter("ignore", SyntaxWarning)  # old escapes in sources
    files = {}
    with tempfile.TemporaryDirectory() as tmp:
        tmp = pathlib.Path(tmp)
        for spec in PACKAGES:
            download(spec, tmp)
        for archive in sorted(tmp.iterdir()):
            entries = {n: b for n, b in archive_files(archive) if keep(n)}
            for name, data in entries.items():
                # A .py with a .pyi next to it adds nothing for Pyright.
                if name.endswith(".py") and name + "i" in entries:
                    continue
                top, _, rest = name.partition("/")
                top = top.removesuffix("-stubs")
                text = data.decode("utf-8", "replace")
                if name.endswith(".py"):
                    text = strip_docstrings(text)
                files[f"{top}/{rest}" if rest else top] = text
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(files, separators=(",", ":")))
    print(f"{OUT}: {len(files)} files, {OUT.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
