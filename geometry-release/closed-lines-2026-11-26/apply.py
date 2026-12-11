"""Replay a reviewed batch of display contours against the verified source release."""

import hashlib
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path
from tempfile import NamedTemporaryFile


ROOT = Path(__file__).resolve().parent
REVIEW_KEY = "closedLineReview"
DOCUMENTED_METHOD = "D"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value, *, sort_keys=False):
    return json.dumps(
        value, ensure_ascii=False, sort_keys=sort_keys, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def load(path):
    return json.loads(path.read_bytes())


def replace(path, data):
    with NamedTemporaryFile(dir=path.parent, delete=False) as pending:
        temp = Path(pending.name)
        try:
            pending.write(data)
            pending.close()
            temp.chmod(0o644)
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def checked_file(path, metadata):
    data = path.read_bytes()
    require(len(data) == metadata["bytes"], f"Wrong length for {path.name}")
    require(sha256(data) == metadata["sha256"], f"Wrong checksum for {path.name}")
    return data


def integer_coordinate(coordinate):
    lon, lat = coordinate
    require(type(lon) in {int, float} and type(lat) in {int, float}
            and math.isfinite(lon) and math.isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90,
            "Invalid source coordinate")
    return round(lon * 10**10), round(lat * 10**10)


def orient(a, b, c):
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])


def on_segment(a, b, c):
    return (min(a[0], b[0]) <= c[0] <= max(a[0], b[0])
            and min(a[1], b[1]) <= c[1] <= max(a[1], b[1]))


def intersects(a, b, c, d):
    abc, abd, cda, cdb = orient(a, b, c), orient(a, b, d), orient(c, d, a), orient(c, d, b)
    if abc * abd < 0 and cda * cdb < 0:
        return True
    return (abc == 0 and on_segment(a, b, c) or abd == 0 and on_segment(a, b, d)
            or cda == 0 and on_segment(c, d, a) or cdb == 0 and on_segment(c, d, b))


def validate_topology(points, name):
    size = len(points)
    require(size >= 3 and size == len(set(points)), f"Invalid or repeated ring vertices for {name}")
    edges = list(zip(points, points[1:] + points[:1]))
    require(all(abs(a[0] - b[0]) < 180 * 10**10 for a, b in edges), f"Antimeridian edge for {name}")
    require(sum(a[0] * b[1] - b[0] * a[1] for a, b in edges) != 0, f"Zero area for {name}")
    for i, (a, b) in enumerate(edges):
        _, c = edges[(i + 1) % size]
        if orient(a, b, c) == 0:
            require(not (on_segment(a, b, c) or on_segment(b, c, a)), f"Overlapping adjacent edges for {name}")
        for j in range(i + 2, size):
            if i == 0 and j == size - 1:
                continue
            require(not intersects(a, b, *edges[j]), f"Ring intersects itself for {name}")


def verify_correction(record, group_index, fingerprint, method, ring):
    name = f"{record['id']}:{group_index}"
    require(not record.get("v", {}).get("partialSource"), f"Incomplete source record {name}")
    require(type(group_index) is int and 0 <= group_index < len(record["g"]), f"Invalid source group {name}")
    group = record["g"][group_index]
    require(not group.get("partialSource"), f"Incomplete source group {name}")
    require(group["type"] in {"line", "multi_point"}, f"Unsupported source type for {name}")
    require(sha256(encoded(group, sort_keys=True)) == fingerprint, f"Wrong source group fingerprint {name}")
    coordinates = [integer_coordinate(point) for point in group["coordinates"]]
    require(coordinates and coordinates[0] != coordinates[-1], f"Source is already closed for {name}")
    if method == DOCUMENTED_METHOD:
        require(isinstance(ring, dict) and set(ring) == {"documented_ring"}, f"Missing documented ring for {name}")
        ring = ring["documented_ring"]
        require(group["type"] == "line" and len(coordinates) == 13 and isinstance(ring, list) and len(ring) == 14,
                f"Unexpected documented source or ring dimensions for {name}")
        documented = [integer_coordinate(point) for point in ring]
        require(documented[0] == coordinates[0], f"Documented ring does not match the common anchor for {name}")
        validate_topology(documented, name)
        return group, [group_index, "P", [], [], 0, DOCUMENTED_METHOD, [], [], [], ring]
    require(method == "C", f"Unverified reconstruction method for {name}")
    expected_ring = [index for index, point in enumerate(coordinates)
                     if index == 0 or point != coordinates[index - 1]]
    if len(expected_ring) > 1 and coordinates[expected_ring[0]] == coordinates[expected_ring[-1]]:
        expected_ring.pop()
    require(isinstance(ring, list) and all(type(index) is int for index in ring), f"Invalid vertex indexes for {name}")
    require(ring == expected_ring, f"Source vertex order changed for {name}")
    validate_topology([coordinates[index] for index in ring], name)
    return group, [group_index, "P", ring, [], 0, method]


def group_results(records):
    return {(record_id, group): kinds
            for record_id, entries in records.items()
            for group, kinds in collapse_groups(entries).items()}


def collapse_groups(entries):
    result = {}
    for group_index, kind, *_ in entries:
        result.setdefault(group_index, set()).add(kind)
    return result


def presentation_counts(records, current, universe_additions):
    groups = group_results(records)
    entries = [entry for group_entries in records.values() for entry in group_entries]
    kinds = Counter(entry[1] for entry in entries)
    methods = Counter(entry[5] for entry in entries)
    polygon = sum("P" in kinds for kinds in groups.values())
    opened = sum("P" not in kinds and "O" in kinds for kinds in groups.values())
    universe = current["universeGroups"] + universe_additions
    require(len(groups) <= universe, "Eligible group count exceeds the reconstruction universe")
    require(len(groups) == polygon + opened + kinds["N"], "Unbalanced display groups")
    counts = {
        **current,
        "universeGroups": universe,
        "eligibleGroups": len(groups),
        "polygon": polygon,
        "open": opened,
        "pointsOnly": universe - polygon - opened,
        "presentationEntries": len(entries),
        "presentationPolygon": kinds["P"],
        "presentationOpen": kinds["O"],
        "presentationPointsOnly": kinds["N"],
        "sourceExactRings": methods["S"],
        "sourceOrderRings": methods["C"],
        "separateParts": methods["M"],
        "graphExteriors": methods["G"],
        "locallyUntangledRings": methods["U"],
        "reassembledNumberedParts": methods["R"],
        "holes": sum(len(entry[6]) for entry in entries if entry[1] == "P" and len(entry) > 6),
    }
    if methods[DOCUMENTED_METHOD]:
        counts["documentedRings"] = methods[DOCUMENTED_METHOD]
    return counts


def polygon_entries(records):
    return {(record_id, group_index): [entry for entry in entries if entry[0] == group_index and entry[1] == "P"]
            for record_id, entries in records.items()
            for group_index in {entry[0] for entry in entries if entry[1] == "P"}}


def apply(site, batch_path, *, expected_count=1000):
    batch_bytes = batch_path.read_bytes()
    batch = json.loads(batch_bytes)
    require(batch["schema"] == 1, "Unsupported contour review schema")
    gvr = site / "data/gvr"
    map_dir = gvr / "map"
    manifest_path = map_dir / "manifest.json"
    map_manifest = load(manifest_path)
    if map_manifest.get("sourceSha256") != batch["sourceSha256"]:
        print("Closed-line review belongs to a different source snapshot; skipped")
        return None

    source = load(gvr / "manifest.json")
    require(source["sourceSha256"] == batch["sourceSha256"], "Source and map manifests disagree")
    require(map_manifest["displayReconstruction"]["sourceGeometryChanged"] is False
            and map_manifest["displayReconstruction"]["spatialClaim"] is False, "Unexpected display semantics")
    corrections = batch["records"]
    require(len(corrections) == expected_count and len({row[0] for row in corrections}) == expected_count,
            f"Review must contain {expected_count} distinct records")
    documented_count = sum(row[4] == DOCUMENTED_METHOD for row in corrections)
    require(documented_count == 1 if expected_count == 1000 else documented_count <= 1,
            "The reviewed batch requires the single document-backed record")
    digest = sha256(batch_bytes)
    filename = f"inference-closed-lines-{digest[:16]}.json"
    destination = map_dir / filename
    reference = map_manifest["files"]["reassembledInference"]
    review = map_manifest["displayReconstruction"].get(REVIEW_KEY)
    if review is not None:
        applied_reference = map_manifest["files"]["reviewedInference"]
        require(review["sha256"] == digest and review["records"] == expected_count
                and applied_reference["file"] == f"/data/gvr/map/{filename}", "A different closure review is already active")
        checked_file(destination, applied_reference)
        print(f"Closed-line review {digest[:16]} already active")
        return review
    require(reference["sha256"] == batch["baselineInferenceSha256"], "Baseline inference changed")
    require(reference["file"] == "/data/gvr/map/inference-reassembled.json", "Unexpected baseline inference path")
    baseline = json.loads(checked_file(map_dir / "inference-reassembled.json", reference))
    require(baseline["schema"] == 4 and baseline["spatialClaim"] is False
            and baseline["sourceSha256"] == batch["sourceSha256"], "Incompatible baseline inference")
    require(baseline["counts"] == map_manifest["counts"]["inference"], "Baseline counts mismatch")
    records = dict(baseline["records"])
    require(len(records) == len(baseline["records"]), "Duplicate baseline records")
    old_polygons = polygon_entries(records)
    require(presentation_counts(records, baseline["counts"], 0) == baseline["counts"], "Invalid baseline counts")

    tiles = {}
    universe_additions = 0
    for record_id, group_index, tile, fingerprint, method, ring in corrections:
        require(isinstance(tile, str) and re.fullmatch(r"-?\d{1,3}_-?\d{1,3}", tile), f"Invalid tile {tile}")
        if tile not in tiles:
            tile_path = gvr / "tiles" / f"{tile}.json"
            body = checked_file(tile_path, source["tiles"][tile])
            tiles[tile] = {record["id"]: record for record in json.loads(body)}
        group, entry = verify_correction(tiles[tile][record_id], group_index, fingerprint, method, ring)
        entries = records.get(record_id, [])
        require((record_id, group_index) not in old_polygons, f"Already drawn as a polygon: {record_id}:{group_index}")
        require(not any(entry[5] == "R" and group_index in entry[7] for entry in entries),
                f"Source group already covered by a numbered record: {record_id}:{group_index}")
        if group["type"] != "multi_point" and group.get("reason") != "closing_edge_not_safe":
            universe_additions += 1
        records[record_id] = [other for other in entries if other[0] != group_index] + [entry]

    new_polygons = polygon_entries(records)
    require(len(new_polygons) == len(old_polygons) + expected_count, "Closure count mismatch")
    require(all(new_polygons[key] == entries for key, entries in old_polygons.items()), "Baseline polygons changed")
    counts = presentation_counts(records, baseline["counts"], universe_additions)
    require(counts["presentationPolygon"] == baseline["counts"]["presentationPolygon"] + expected_count,
            "Polygon entry count mismatch")
    review = {"schema": 1, "sha256": digest, "records": expected_count,
              "previousPolygonGroups": len(old_polygons), "polygonGroups": len(new_polygons),
              "baselineInferenceSha256": batch["baselineInferenceSha256"],
              "sourceGeometryChanged": False, "spatialClaim": False}
    methods = baseline["methods"]
    if documented_count:
        review["documentedRings"] = documented_count
        methods = {**methods, DOCUMENTED_METHOD: "documented_source_coordinates"}
    updated = {**baseline, "counts": counts, "methods": methods, "records": sorted(records.items()), REVIEW_KEY: review}
    updated_bytes = encoded(updated) + b"\n"
    map_manifest["counts"]["baseInference"] = map_manifest["counts"]["inference"]
    map_manifest["counts"]["inference"] = counts
    map_manifest["files"]["reviewedInference"] = {
        "file": f"/data/gvr/map/{filename}", "bytes": len(updated_bytes), "sha256": sha256(updated_bytes)
    }
    map_manifest["displayReconstruction"][REVIEW_KEY] = review
    replace(destination, updated_bytes)
    replace(manifest_path, encoded(map_manifest) + b"\n")
    print(f"Verified and applied {expected_count} display contours, "
          f"preserving {len(old_polygons)} established polygon groups")
    return review


if __name__ == "__main__":
    site = Path(sys.argv[1])
    first_batch = ROOT / "corrections.json"
    second_batch = ROOT / "corrections-round2.json"
    third_batch = ROOT / "corrections-round3.json"
    index = load(site / "data/gvr/map/manifest.json")
    active = index.get("displayReconstruction", {}).get(REVIEW_KEY, {})
    current_round = active.get("round", 1)
    if current_round < 2:
        apply(site, first_batch)
    if current_round < 3 and second_batch.is_file():
        from round2 import apply_round2
        apply_round2(site, first_batch, second_batch)
    if third_batch.is_file():
        from round3 import apply_round3
        apply_round3(site, first_batch, second_batch, third_batch)
