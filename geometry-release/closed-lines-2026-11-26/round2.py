"""Extend the published November closure index with the second reviewed batch."""

import json
import re

from apply import (
    REVIEW_KEY,
    checked_file,
    encoded,
    load,
    polygon_entries,
    presentation_counts,
    replace,
    require,
    sha256,
    verify_correction,
)


FIRST_REVIEW_SHA256 = "5e78d69fa697e7c26c3cce8189a93d61aea8f79c01ed5b3cf2d654a44a442618"
FIRST_INFERENCE_SHA256 = "e6bf21530ebaa48820c070bf92cc6ba59155266f0ba46403f0f10e8c78b4fac5"
FIRST_POLYGON_GROUPS = 3897
BATCH_SIZE = 1000


def apply_round2(site, first_batch_path, second_batch_path):
    body = second_batch_path.read_bytes()
    batch = json.loads(body)
    require(batch["schema"] == 1, "Unsupported second closure review schema")
    gvr = site / "data/gvr"
    map_dir = gvr / "map"
    manifest_path = map_dir / "manifest.json"
    manifest = load(manifest_path)
    if manifest.get("sourceSha256") != batch["sourceSha256"]:
        print("Second closed-line review belongs to a different source snapshot; skipped")
        return None

    original_batch = first_batch_path.read_bytes()
    require(sha256(original_batch) == FIRST_REVIEW_SHA256, "The first published batch changed")
    first = json.loads(original_batch)
    corrections = batch["records"]
    first_ids = {row[0] for row in first["records"]}
    new_ids = {row[0] for row in corrections}
    require(len(first_ids) == BATCH_SIZE, "The first published batch was incomplete")
    require(len(corrections) == len(new_ids) == BATCH_SIZE, "The second batch requires 1000 distinct records")
    require(first_ids.isdisjoint(new_ids), "A record appeared in both reviewed batches")
    require(batch["sourceSha256"] == first["sourceSha256"], "The two reviews use different source snapshots")
    require(batch["baselineInferenceSha256"] == FIRST_INFERENCE_SHA256, "Unexpected first inference checksum")

    digest = sha256(body)
    filename = f"inference-closed-lines-{digest[:16]}.json"
    target_path = f"/data/gvr/map/{filename}"
    source = load(gvr / "manifest.json")
    require(source["sourceSha256"] == batch["sourceSha256"], "Map and source manifests disagree")
    display = manifest["displayReconstruction"]
    require(display["sourceGeometryChanged"] is False and display["spatialClaim"] is False,
            "Unexpected display semantics")
    prior = display[REVIEW_KEY]
    reference = manifest["files"]["reviewedInference"]
    if prior.get("round") == 2:
        require(prior["sha256"] == digest and prior["records"] == 2 * BATCH_SIZE
                and reference["file"] == target_path, "A different second review is active")
        first_reference = manifest["files"]["firstReviewedInference"]
        require(first_reference["sha256"] == FIRST_INFERENCE_SHA256, "First display checksum changed")
        require(first_reference["file"] == f"/data/gvr/map/inference-closed-lines-{FIRST_REVIEW_SHA256[:16]}.json",
                "Unexpected first inference path")
        checked_file(site / first_reference["file"].lstrip("/"), first_reference)
        published = json.loads(checked_file(map_dir / filename, reference))
        require(published[REVIEW_KEY] == prior and published["counts"] == manifest["counts"]["inference"],
                "The active second review does not match the manifest")
        print(f"Second closed-line review {digest[:16]} already active")
        return prior

    require(prior["sha256"] == FIRST_REVIEW_SHA256 and prior["records"] == BATCH_SIZE,
            "The reviewed first batch has not been applied")
    require(reference["sha256"] == FIRST_INFERENCE_SHA256, "The first inference file changed")
    require(reference["file"] == f"/data/gvr/map/inference-closed-lines-{FIRST_REVIEW_SHA256[:16]}.json",
            "Unexpected first inference path")
    baseline = json.loads(checked_file(site / reference["file"].lstrip("/"), reference))
    require(baseline["schema"] == 4 and baseline["spatialClaim"] is False
            and baseline["sourceSha256"] == batch["sourceSha256"], "Incompatible first review")
    require(baseline[REVIEW_KEY] == prior and baseline["counts"] == manifest["counts"]["inference"],
            "First review metadata mismatch")
    records = dict(baseline["records"])
    require(len(records) == len(baseline["records"]), "Duplicate baseline records")
    require(presentation_counts(records, baseline["counts"], 0) == baseline["counts"], "Invalid baseline counts")
    old_polygons = polygon_entries(records)
    require(len(old_polygons) == FIRST_POLYGON_GROUPS, "First polygon count mismatch")
    require(all((record_id, group_index) in old_polygons for record_id, group_index, *_ in first["records"]),
            "A first batch contour is missing")

    tiles = {}
    universe_additions = 0
    for record_id, group_index, tile, fingerprint, method, ring in corrections:
        require(method == "C", f"Unsupported second review method for {record_id}")
        require(isinstance(tile, str) and re.fullmatch(r"-?\d{1,3}_-?\d{1,3}", tile), f"Invalid tile {tile}")
        if tile not in tiles:
            path = gvr / "tiles" / f"{tile}.json"
            tiles[tile] = {record["id"]: record for record in json.loads(checked_file(path, source["tiles"][tile]))}
        group, entry = verify_correction(tiles[tile][record_id], group_index, fingerprint, method, ring)
        entries = records.get(record_id, [])
        require((record_id, group_index) not in old_polygons, f"Already drawn as a polygon: {record_id}:{group_index}")
        require(not any(entry[5] == "R" and group_index in entry[7] for entry in entries),
                f"Source group already covered by a numbered record: {record_id}:{group_index}")
        if group["type"] != "multi_point" and group.get("reason") != "closing_edge_not_safe":
            universe_additions += 1
        records[record_id] = [other for other in entries if other[0] != group_index] + [entry]

    new_polygons = polygon_entries(records)
    require(len(new_polygons) == len(old_polygons) + BATCH_SIZE, "Second closure count mismatch")
    require(all(new_polygons[key] == entries for key, entries in old_polygons.items()), "Baseline polygons changed")
    counts = presentation_counts(records, baseline["counts"], universe_additions)
    require(counts["presentationPolygon"] == baseline["counts"]["presentationPolygon"] + BATCH_SIZE,
            "Polygon entry count mismatch")
    require(counts["documentedRings"] == baseline["counts"]["documentedRings"] == 1, "Documented ring changed")
    review = {
        "schema": 1,
        "round": 2,
        "sha256": digest,
        "records": 2 * BATCH_SIZE,
        "newRecords": BATCH_SIZE,
        "previousPolygonGroups": len(old_polygons),
        "polygonGroups": len(new_polygons),
        "previousReviewSha256": FIRST_REVIEW_SHA256,
        "baselineInferenceSha256": FIRST_INFERENCE_SHA256,
        "sourceGeometryChanged": False,
        "spatialClaim": False,
        "documentedRings": counts["documentedRings"],
    }
    updated = {**baseline, "counts": counts, "records": sorted(records.items()), REVIEW_KEY: review}
    updated_bytes = encoded(updated) + b"\n"
    manifest["counts"]["inference"] = counts
    manifest["files"]["firstReviewedInference"] = reference
    manifest["files"]["reviewedInference"] = {
        "file": target_path, "bytes": len(updated_bytes), "sha256": sha256(updated_bytes)
    }
    display[REVIEW_KEY] = review
    replace(map_dir / filename, updated_bytes)
    replace(manifest_path, encoded(manifest) + b"\n")
    print(f"Verified and applied {BATCH_SIZE} additional display contours, "
          f"preserving {len(old_polygons)} established polygon groups")
    return review
