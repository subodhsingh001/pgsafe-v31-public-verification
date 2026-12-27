"""Preserve and validate report names inside a portable ZIP."""
import hashlib
import json
from pathlib import Path
import re
import stat
import sys
import unicodedata
from zipfile import ZIP_DEFLATED, ZipFile

def key(name):
    assert name and name not in {".", ".."} and not name.endswith((" ", "."))
    assert not re.search(r'[<>:"/\\|?*\x00-\x1f\x7f]', name), name
    stem = name.split(".", 1)[0].rstrip(" ").upper()
    assert not re.fullmatch(r"(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])", stem), name
    return unicodedata.normalize("NFC", name).casefold()

def digest(data):
    return hashlib.sha256(data).hexdigest()

def describe(name, data):
    return {"name": name, "nfc": unicodedata.normalize("NFC", name),
            "sha256": digest(data), "bytes": len(data)}

def unchanged(actual, expected):
    return actual["nfc"] == expected["nfc"] and actual["sha256"] == expected["sha256"] and actual["bytes"] == expected["bytes"]

def pack(source, archive):
    files = sorted(source.iterdir())
    assert 1 <= len(files) <= 30
    names = {"manifest.json"}
    entries = []
    with ZipFile(archive, "x", compression=ZIP_DEFLATED) as bundle:
        for file in files:
            normalized = key(file.name)
            assert normalized not in names and file.is_file() and not file.is_symlink()
            names.add(normalized)
            data = file.read_bytes()
            assert len(data) <= 8 * 1024 * 1024
            entries.append(describe(file.name, data))
            bundle.writestr(file.name, data)
        bundle.writestr("manifest.json", json.dumps(entries, ensure_ascii=False).encode("utf8"))

def verify(archive, target):
    with ZipFile(archive) as bundle:
        members = bundle.infolist()
        assert len(members) <= 31 and sum(m.file_size for m in members) <= 64 * 1024 * 1024
        assert len({key(m.filename) for m in members}) == len(members)
        for m in members:
            assert not m.is_dir() and not stat.S_ISLNK(m.external_attr >> 16) and m.file_size <= 8 * 1024 * 1024
        rows = json.loads(bundle.read("manifest.json"))
        assert 1 <= len(rows) == len(members) - 1
        expected = {row["name"]: row for row in rows}
        assert set(expected) == {m.filename for m in members} - {"manifest.json"}
        assert all(describe(name, bundle.read(name)) == expected[name] for name in expected)
        target.mkdir()
        for name in expected:
            (target / name).write_bytes(bundle.read(name))
    result = []
    for file in sorted(target.iterdir()):
        captured = describe(file.name, file.read_bytes())
        reference = next(row for row in rows if row["nfc"] == captured["nfc"])
        assert unchanged(captured, reference)
        result.append({"archive": reference["name"], "extracted": file.name, "sha256": captured["sha256"],
                       "exactName": reference["name"] == file.name})
    assert len(result) == len(rows)
    print(json.dumps(result, ensure_ascii=True))

if __name__ == "__main__":
    mode, first, second = sys.argv[1:]
    if mode == "pack":
        pack(Path(first), Path(second))
    else:
        assert mode == "verify"
        verify(Path(first), Path(second))
