#!/usr/bin/env python3
"""Deterministic APK packer + 4-byte STORED aligner (stdlib only).

Usage:
  python3 scripts/apk-pack.py <aapt-linked-base.apk> <out-unsigned.apk> <classes.dex> <assets-root> [extra-dex ...]

Android v2/v3 signing hashes raw APK bytes, so `classes.dex`, `resources.arsc`, and other
uncompressed entries must start at 4-byte aligned data offsets in local file headers.
Timestamps are fixed (DOS epoch 1980-01-01) and entries are sorted so identical inputs
produce byte-identical unsigned APKs.
"""
from __future__ import annotations

import os
import struct
import sys
import zlib
import zipfile
import hashlib

DOS_TIME = 0
DOS_DATE = 0x21  # 1980-01-01
STORED_ALIGNMENT_EXTRA_ID = 0xCAFE
ALWAYS_STORED = (".dex", ".arsc", ".so", ".png", ".webp", ".jpg", ".jpeg", ".gif", ".woff2", ".ogg", ".mp3")


def collect_entries(base_apk: str, dex_files: list[str], assets_root: str | None):
    entries: dict[str, tuple[bytes, int]] = {}
    with zipfile.ZipFile(base_apk, "r") as z:
        for info in z.infolist():
            name = info.filename.replace("\\", "/")
            if name.endswith("/") or name.upper().startswith("META-INF/"):
                continue
            data = z.read(info)
            comp = zipfile.ZIP_STORED if name.endswith(ALWAYS_STORED) else zipfile.ZIP_DEFLATED
            entries[name] = (data, comp)

    for i, dex in enumerate(dex_files):
        name = "classes.dex" if i == 0 else f"classes{i + 1}.dex"
        if name in entries:
            raise SystemExit(f"duplicate dex entry: {name}")
        entries[name] = (open(dex, "rb").read(), zipfile.ZIP_STORED)

    if assets_root and os.path.isdir(assets_root):
        for root, dirs, files in os.walk(assets_root):
            dirs.sort()
            for fname in sorted(files):
                full = os.path.join(root, fname)
                rel = os.path.relpath(full, assets_root).replace(os.sep, "/")
                name = f"assets/{rel}"
                data = open(full, "rb").read()
                comp = zipfile.ZIP_STORED if fname.lower().endswith(ALWAYS_STORED) else zipfile.ZIP_DEFLATED
                entries[name] = (data, comp)

    for required in ("AndroidManifest.xml", "resources.arsc", "classes.dex"):
        if required not in entries:
            raise SystemExit(f"missing required APK entry: {required}")
    return entries


def deflate_raw(data: bytes) -> bytes:
    co = zlib.compressobj(9, zlib.DEFLATED, -15)
    return co.compress(data) + co.flush()


def build_apk(entries: dict[str, tuple[bytes, int]], out_path: str) -> dict:
    # STORED entries first (aligned), then DEFLATED; lexicographic within each class.
    ordered = sorted(entries.items(), key=lambda kv: (0 if kv[1][1] == zipfile.ZIP_STORED else 1, kv[0]))
    out = bytearray()
    central: list[bytes] = []
    stored_count = 0

    for name, (data, comp) in ordered:
        nb = name.encode("utf-8")
        if len(nb) > 0xFFFF:
            raise SystemExit(f"entry name too long: {name}")
        crc = zlib.crc32(data) & 0xFFFFFFFF
        cdata = data if comp == zipfile.ZIP_STORED else deflate_raw(data)
        flags = 0x0800  # UTF-8 names

        local_extra = b""
        if comp == zipfile.ZIP_STORED:
            stored_count += 1
            data_start_unaligned = len(out) + 30 + len(nb)
            pad = (4 - (data_start_unaligned % 4)) % 4
            if pad:
                # Custom padding header: id=0xCAFE, size=pad, then pad zero bytes.
                local_extra = struct.pack("<HH", STORED_ALIGNMENT_EXTRA_ID, pad) + (b"\x00" * pad)

        offset = len(out)
        lh = struct.pack(
            "<IHHHHHIIIHH",
            0x04034B50, 20, flags, comp, DOS_TIME, DOS_DATE,
            crc, len(cdata), len(data), len(nb), len(local_extra),
        )
        out += lh + nb + local_extra + cdata

        # Central directory does not need local alignment padding.
        cd = struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x02014B50, 20, 20, flags, comp, DOS_TIME, DOS_DATE,
            crc, len(cdata), len(data), len(nb), 0, 0, 0, 0,
            (0o100644 << 16), offset,
        )
        central.append(cd + nb)

    cd_start = len(out)
    for rec in central:
        out += rec
    cd_size = len(out) - cd_start
    out += struct.pack(
        "<IHHHHIIH",
        0x06054B50, 0, 0, len(central), len(central), cd_size, cd_start, 0,
    )
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(out)
    return {"entries": len(entries), "stored": stored_count, "bytes": len(out)}


def verify_zip(path: str) -> None:
    raw = open(path, "rb").read()
    with zipfile.ZipFile(path, "r") as z:
        bad = z.testzip()
        if bad is not None:
            raise SystemExit(f"CRC mismatch in {bad}")
        names = [i.filename for i in z.infolist()]
        if len(names) != len(set(names)):
            raise SystemExit("duplicate ZIP entry names")
        for info in z.infolist():
            if info.compress_type != zipfile.ZIP_STORED:
                continue
            nl, el = struct.unpack("<HH", raw[info.header_offset + 26: info.header_offset + 30])
            data_off = info.header_offset + 30 + nl + el
            if data_off % 4 != 0:
                raise SystemExit(f"unaligned STORED entry {info.filename} at {data_off}")
        dex = z.read("classes.dex")
        if not dex.startswith(b"dex\n"):
            raise SystemExit("classes.dex missing DEX magic")
        adler = struct.unpack("<I", dex[8:12])[0]
        if adler != (zlib.adler32(dex[12:]) & 0xFFFFFFFF):
            raise SystemExit("classes.dex Adler-32 mismatch")
        if dex[12:32] != hashlib.sha1(dex[32:]).digest():
            raise SystemExit("classes.dex SHA-1 header signature mismatch")


def main() -> None:
    if len(sys.argv) < 4:
        raise SystemExit(__doc__)
    base, out, primary_dex = sys.argv[1:4]
    assets = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] != "-" else None
    extra_dex = sys.argv[5:]
    entries = collect_entries(base, [primary_dex, *extra_dex], assets)
    stats = build_apk(entries, out)
    verify_zip(out)
    print(
        f"[apk-pack] {out}: {stats['bytes']:,} bytes, {stats['entries']} entries "
        f"({stats['stored']} STORED, all 4-byte aligned), CRC + DEX header OK"
    )


if __name__ == "__main__":
    main()
