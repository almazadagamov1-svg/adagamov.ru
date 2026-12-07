"""Validate a complete, source-bound Pages release before deployment."""

from pathlib import Path

from city_source import concordance, digest, read, sha


def verify_for_pages(site: Path, archive: Path, manifest_path: Path):
    manifest = read(manifest_path)
    assert manifest["schema"] == 1
    assert manifest["archive"] == {"sha256": sha(archive), "bytes": archive.stat().st_size}
    release = read(site / "release.json")
    assert release == manifest["release"]
    counts = manifest["counts"]
    source, index, *_ = concordance(
        site, source_date=release["gvrSourceDate"], source_sha=release["gvrSourceSha256"],
        records=counts["records"],
    )
    assert all(index["counts"][key] == value for key, value in counts.items())
    assert source["sourceRecords"] == counts["sourceRecords"]
    assert counts["sourceRecords"] == counts["records"] + counts["duplicatesSuppressed"]
    assert len(source["regions"]) == counts["regions"]
    assert index["validation"] and all(value is True for value in index["validation"].values())
    assert source["sourceQuality"] == manifest["sourceQuality"]

    verification = read(site / "data/verification.json")
    assert verification["status"] == "passed"
    assert verification["checks"] and all(check["result"] == "passed" for check in verification["checks"])
    assert verification["sources"]["gvrSha256"] == release["gvrSourceSha256"]
    assert verification["sources"]["gvrDate"] == release["gvrSourceDate"]
    assert verification["data"]["gvrRecords"] == counts["records"]
    assert verification["data"]["gvrUsable"] == counts["pass"]
    assert verification["data"]["gvrUnresolved"] == counts["hints"]

    protected = sorted(
        (path.relative_to(site).as_posix(), sha(path))
        for directory in ("data/torgi", "data/archives")
        for path in (site / directory).rglob("*") if path.is_file()
    )
    assert {"files": len(protected), "sha256": digest(protected)} == manifest["protectedData"]
    assert read(site / "data/torgi/map/manifest.json")["snapshotDate"] == release["torgiSnapshotDate"]
    assert release["releaseId"] in (site / "karta-gvr/index.html").read_text(encoding="utf-8")
    return manifest
