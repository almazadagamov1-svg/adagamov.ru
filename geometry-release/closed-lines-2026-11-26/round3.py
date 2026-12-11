"""Extend the live reviewed November geometry with the next audited batch."""

import json
import re
from math import cos, hypot, radians
from statistics import median

from apply import (
    REVIEW_KEY,
    checked_file,
    encoded,
    integer_coordinate,
    load,
    orient,
    polygon_entries,
    presentation_counts,
    replace,
    require,
    sha256,
    validate_topology,
    verify_correction,
)
from round2 import FIRST_REVIEW_SHA256, BATCH_SIZE


SECOND_REVIEW_SHA256 = "de68d240640813345ce6a2aa37988151a3d32943494d854b5b6127f5344c0bab"
SECOND_INFERENCE_SHA256 = "27fb895e61f978066f0f3ecda881fb483b897fe926cd8bdeac53a7cbafe645c4"
SECOND_POLYGON_GROUPS = 4897


def verify_crossing_geometry(coordinates, original, ring, removed, added, closing_edge, name):
    points = [coordinates[index] for index in ring]
    turns = [orient(points[index - 2], points[index - 1], point) for index, point in enumerate(points)]
    require(all(turn > 0 for turn in turns) or all(turn < 0 for turn in turns),
            f"The repaired ring must be strictly convex for {name}")
    lon_scale = cos(radians(median(coordinates[index][1] for index in original) / 10**10))

    def vector(start, end):
        ax, ay = coordinates[start]
        bx, by = coordinates[end]
        return (bx - ax) * lon_scale, by - ay

    if closing_edge not in removed:
        before = [hypot(*vector(*edge)) for edge in removed]
        after = [hypot(*vector(*edge)) for edge in added]
        require(sum(after) <= 0.88 * sum(before) and max(after) <= 1.05 * max(before),
                f"The new edges do not materially shorten the crossing for {name}")
        return

    require(len(ring) == 4, f"A closing-edge crossing requires four independently aligned corners for {name}")
    vectors = [vector(start, end) for start, end in zip(ring, ring[1:] + ring[:1])]
    sides = [hypot(*edge) for edge in vectors]
    right_angles = all(abs(a[0] * b[0] + a[1] * b[1]) <= 0.15 * sides[i] * sides[(i + 1) % 4]
                       for i, (a, b) in enumerate(zip(vectors, vectors[1:] + vectors[:1])))
    parallel = all(abs(a[0] * b[1] - a[1] * b[0]) <= 0.09 * sides[i] * sides[i + 2]
                   for i, (a, b) in enumerate(zip(vectors[:2], vectors[2:])))
    balanced = all(min(a, b) >= 0.85 * max(a, b) for a, b in zip(sides[:2], sides[2:]))
    require(right_angles and parallel and balanced, f"Insufficient rectangle evidence for {name}")


def verify_crossing_repair(record, group_index, fingerprint, ring):
    name = f"{record['id']}:{group_index}"
    require(not record.get("v", {}).get("partialSource") and not record.get("w"),
            f"Incomplete or warned source record {name}")
    require(type(group_index) is int and 0 <= group_index < len(record["g"]), f"Invalid source group {name}")
    group = record["g"][group_index]
    require(not group.get("partialSource") and not group.get("degraded"), f"Incomplete or degraded group {name}")
    require(group["type"] == "line" and group.get("edgeSemantics") == "source_ordered_open_sequence",
            f"Unsupported source type for {name}")
    require(sha256(encoded(group, sort_keys=True)) == fingerprint, f"Wrong source group fingerprint {name}")
    coordinates = [integer_coordinate(point) for point in group["coordinates"]]
    original = [index for index, point in enumerate(coordinates)
                if index == 0 or point != coordinates[index - 1]]
    if len(original) > 1 and coordinates[original[0]] == coordinates[original[-1]]:
        original.pop()
    require(isinstance(ring, list) and all(type(index) is int for index in ring), f"Invalid vertex indexes for {name}")
    require(len(original) >= 4 and len(original) == len(set(coordinates[index] for index in original)),
            f"Repeated original vertices for {name}")
    require(sorted(ring) == original, f"Source vertex set changed for {name}")
    validate_topology([coordinates[index] for index in ring], name)

    original_edges = list(zip(original, original[1:] + original[:1]))
    crosses = []
    for i, (start, end) in enumerate(original_edges):
        a, b = coordinates[start], coordinates[end]
        for j in range(i + 2, len(original_edges)):
            if i == 0 and j == len(original_edges) - 1:
                continue
            other_start, other_end = original_edges[j]
            c, d = coordinates[other_start], coordinates[other_end]
            if orient(a, b, c) * orient(a, b, d) < 0 and orient(c, d, a) * orient(c, d, b) < 0:
                crosses.append((i, j))
    require(len(crosses) == 1, f"The source cycle must contain one proper crossing for {name}")
    crossed_edges = {tuple(sorted(original_edges[index])) for index in crosses[0]}
    previous_edges = {tuple(sorted(edge)) for edge in original_edges}
    repaired_edges = {tuple(sorted(edge)) for edge in zip(ring, ring[1:] + ring[:1])}
    added_edges = repaired_edges - previous_edges
    require(previous_edges - repaired_edges == crossed_edges and len(added_edges) == 2,
            f"The crossing repair changed unrelated edges in {name}")
    verify_crossing_geometry(coordinates, original, ring, crossed_edges, added_edges,
                             tuple(sorted(original_edges[-1])), name)
    return group, [group_index, "P", ring, [], 0, "U"]


def prior_ids(first_batch_path, second_batch_path):
    first_bytes = first_batch_path.read_bytes()
    second_bytes = second_batch_path.read_bytes()
    require(sha256(first_bytes) == FIRST_REVIEW_SHA256, "The first published batch changed")
    require(sha256(second_bytes) == SECOND_REVIEW_SHA256, "The second published batch changed")
    first = json.loads(first_bytes)
    second = json.loads(second_bytes)
    require(first["sourceSha256"] == second["sourceSha256"], "The previous reviews use different source snapshots")
    previous = first["records"] + second["records"]
    ids = {row[0] for row in previous}
    require(len(previous) == len(ids) == 2 * BATCH_SIZE, "The two published batches are not distinct and complete")
    return first["sourceSha256"], ids, previous


def apply_round3(site, first_batch_path, second_batch_path, batch_path):
    body = batch_path.read_bytes()
    batch = json.loads(body)
    require(batch["schema"] == 1, "Unsupported third closure review schema")
    gvr = site / "data/gvr"
    map_dir = gvr / "map"
    manifest_path = map_dir / "manifest.json"
    manifest = load(manifest_path)
    if manifest.get("sourceSha256") != batch["sourceSha256"]:
        print("Third closed-line review belongs to a different source snapshot; skipped")
        return None

    review_source, old_ids, previous = prior_ids(first_batch_path, second_batch_path)
    require(batch["sourceSha256"] == review_source, "The third review uses a different source snapshot")
    require(batch["baselineInferenceSha256"] == SECOND_INFERENCE_SHA256, "Unexpected second inference checksum")
    corrections = batch["records"]
    count = len(corrections)
    new_ids = {row[0] for row in corrections}
    require(0 < count <= BATCH_SIZE and len(new_ids) == count,
            "The third batch requires between 1 and 1000 distinct audited records")
    require(old_ids.isdisjoint(new_ids), "A record appeared in an earlier reviewed batch")

    digest = sha256(body)
    filename = f"inference-closed-lines-{digest[:16]}.json"
    target_path = f"/data/gvr/map/{filename}"
    previous_path = f"/data/gvr/map/inference-closed-lines-{SECOND_REVIEW_SHA256[:16]}.json"
    source = load(gvr / "manifest.json")
    require(source["sourceSha256"] == batch["sourceSha256"], "Map and source manifests disagree")
    display = manifest["displayReconstruction"]
    require(display["sourceGeometryChanged"] is False and display["spatialClaim"] is False,
            "Unexpected display semantics")
    prior = display[REVIEW_KEY]
    reference = manifest["files"]["reviewedInference"]
    if prior.get("round") == 3:
        require(prior["sha256"] == digest and prior["records"] == len(old_ids) + count
                and reference["file"] == target_path, "A different third review is active")
        second_reference = manifest["files"]["secondReviewedInference"]
        require(second_reference["sha256"] == SECOND_INFERENCE_SHA256 and second_reference["file"] == previous_path,
                "The second display reference changed")
        checked_file(site / previous_path.lstrip("/"), second_reference)
        published = json.loads(checked_file(map_dir / filename, reference))
        require(published[REVIEW_KEY] == prior and published["counts"] == manifest["counts"]["inference"],
                "The active third review does not match the manifest")
        print(f"Third closed-line review {digest[:16]} already active")
        return prior

    require(prior.get("round") == 2 and prior["sha256"] == SECOND_REVIEW_SHA256 and prior["records"] == len(old_ids),
            "The reviewed second batch has not been applied")
    require(reference["sha256"] == SECOND_INFERENCE_SHA256 and reference["file"] == previous_path,
            "The published second display reference changed")
    baseline = json.loads(checked_file(site / previous_path.lstrip("/"), reference))
    require(baseline["schema"] == 4 and baseline["spatialClaim"] is False
            and baseline["sourceSha256"] == batch["sourceSha256"], "Incompatible second review")
    require(baseline[REVIEW_KEY] == prior and baseline["counts"] == manifest["counts"]["inference"],
            "Second review metadata mismatch")
    records = dict(baseline["records"])
    require(len(records) == len(baseline["records"]), "Duplicate baseline records")
    require(presentation_counts(records, baseline["counts"], 0) == baseline["counts"], "Invalid baseline counts")
    old_polygons = polygon_entries(records)
    require(len(old_polygons) == SECOND_POLYGON_GROUPS, "Second polygon count mismatch")
    require(all((record_id, group_index) in old_polygons for record_id, group_index, *_ in previous),
            "A prior reviewed contour is missing")

    tiles = {}
    universe_additions = 0
    for record_id, group_index, tile, fingerprint, method, ring in corrections:
        require(method in {"C", "U"}, f"Unsupported third review method for {record_id}")
        require(method in baseline["methods"], f"Unsupported inference encoding for {record_id}")
        require(isinstance(tile, str) and re.fullmatch(r"-?\d{1,3}_-?\d{1,3}", tile), f"Invalid tile {tile}")
        if tile not in tiles:
            path = gvr / "tiles" / f"{tile}.json"
            tiles[tile] = {record["id"]: record for record in json.loads(checked_file(path, source["tiles"][tile]))}
        record = tiles[tile][record_id]
        if method == "C":
            group, entry = verify_correction(record, group_index, fingerprint, method, ring)
        else:
            group, entry = verify_crossing_repair(record, group_index, fingerprint, ring)
        entries = records.get(record_id, [])
        require((record_id, group_index) not in old_polygons, f"Already drawn as a polygon: {record_id}:{group_index}")
        require(not any(entry[5] == "R" and group_index in entry[7] for entry in entries),
                f"Source group already covered by a numbered record: {record_id}:{group_index}")
        if group["type"] != "multi_point" and group.get("reason") != "closing_edge_not_safe":
            universe_additions += 1
        records[record_id] = [other for other in entries if other[0] != group_index] + [entry]

    new_polygons = polygon_entries(records)
    require(len(new_polygons) == len(old_polygons) + count, "Third closure count mismatch")
    require(all(new_polygons[key] == entries for key, entries in old_polygons.items()), "Baseline polygons changed")
    counts = presentation_counts(records, baseline["counts"], universe_additions)
    require(counts["presentationPolygon"] == baseline["counts"]["presentationPolygon"] + count,
            "Polygon entry count mismatch")
    require(counts["documentedRings"] == baseline["counts"]["documentedRings"] == 1, "Documented ring changed")
    review = {
        "schema": 1,
        "round": 3,
        "sha256": digest,
        "records": len(old_ids) + count,
        "newRecords": count,
        "previousPolygonGroups": len(old_polygons),
        "polygonGroups": len(new_polygons),
        "previousReviewSha256": SECOND_REVIEW_SHA256,
        "baselineInferenceSha256": SECOND_INFERENCE_SHA256,
        "sourceGeometryChanged": False,
        "spatialClaim": False,
        "documentedRings": counts["documentedRings"],
    }
    updated = {**baseline, "counts": counts, "records": sorted(records.items()), REVIEW_KEY: review}
    updated_bytes = encoded(updated) + b"\n"
    manifest["counts"]["inference"] = counts
    manifest["files"]["secondReviewedInference"] = reference
    manifest["files"]["reviewedInference"] = {
        "file": target_path, "bytes": len(updated_bytes), "sha256": sha256(updated_bytes)
    }
    display[REVIEW_KEY] = review
    replace(map_dir / filename, updated_bytes)
    replace(manifest_path, encoded(manifest) + b"\n")
    print(f"Verified and applied {count} additional display contours, "
          f"preserving {len(old_polygons)} established polygon groups")
    return review
