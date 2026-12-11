"""Index named marine objects mentioned in the published water-use search shards."""

import argparse
import json
import re
from pathlib import Path, PurePosixPath


SHARD_DIRECTORY = PurePosixPath("/data/gvr/map/search-shards")
MARINE_TYPES = (
    "Залив (часть моря)",
    "Разлив (часть моря)",
    "Пролив (часть моря)",
    "Лиман (часть моря)",
    "Пролив",
    "Море",
)
MARINE_TYPE_NAMES = {label.casefold(): label for label in MARINE_TYPES}
TYPE_PATTERN = "|".join(re.escape(label) for label in MARINE_TYPES)
CODE_PATTERN = r"(?:[0-9]{20,23}|00[А-ЯЁ][0-9]{20})"
MARINE_TITLE = re.compile(
    rf"(?P<type>{TYPE_PATTERN})\s+(?P<name>.+?)\s+\((?P<code>{CODE_PATTERN})\)",
    re.IGNORECASE,
)


def build_index(map_root):
    manifest = json.loads((map_root / "manifest.json").read_text(encoding="utf-8"))
    groups = {}
    shards = sorted(manifest["files"]["searchShards"].values(), key=lambda shard: shard["file"])

    for shard in shards:
        source = PurePosixPath(shard["file"])
        if source.parent != SHARD_DIRECTORY or source.suffix != ".json":
            raise ValueError(f"Unexpected water-use search shard path: {source}")
        local = map_root / "search-shards" / source.name
        data = json.loads(local.read_text(encoding="utf-8"))
        fields = {name: index for index, name in enumerate(data["fields"])}
        region = shard["name"]
        source_file = str(source)

        for row_number, row in enumerate(data["records"]):
            title = row[fields["waterObject"]]
            match = MARINE_TITLE.fullmatch((title or "").strip())
            if not match:
                continue
            name = " ".join(match["name"].split())
            marine_type = MARINE_TYPE_NAMES[match["type"].casefold()]
            code = match["code"].upper()
            key = (marine_type, name.casefold(), code)
            group = groups.setdefault(key, {
                "name": name,
                "type": marine_type,
                "code": code,
                "sourceFile": source_file,
                "recordIds": set(),
                "regions": set(),
            })
            record_id = row[fields["id"]] if "id" in fields else None
            group["recordIds"].add(record_id or (source_file, row_number))
            group["regions"].add(region)
            if record_id and ("recordId" not in group or record_id < group["recordId"]):
                group["recordId"] = record_id
                group["sourceFile"] = source_file

    records = []
    for key in sorted(groups):
        group = groups[key]
        group["recordCount"] = len(group.pop("recordIds"))
        group["regions"] = sorted(group["regions"])
        records.append(group)
    return {"schema": 1, "sourceDate": manifest["sourceDate"], "records": records}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("map_root", type=Path)
    parser.add_argument("output_file", type=Path)
    args = parser.parse_args()
    result = build_index(args.map_root)
    args.output_file.write_text(
        json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
