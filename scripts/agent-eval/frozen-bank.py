"""Build an isolated restore stream from a test-only Hindsight transfer archive."""
import json
import re
import sys
import zipfile

spec = json.load(sys.stdin)
mapping = spec["ids"]
pages = {note["id"]: note["body"] for note in spec["notes"]}
changes = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
with zipfile.ZipFile(spec["file"]) as source, zipfile.ZipFile(sys.stdout.buffer, "w", zipfile.ZIP_DEFLATED) as out:
    for path in source.namelist():
        if not path.endswith(".json"):
            raise ValueError("Expected a synthetic text bank")
        raw = source.read(path).decode()
        if path == "mental_models.json":
            models = json.loads(raw)
            for model in models:
                tag, = model["tags"]
                model["content"] = pages.pop(tag)
            raw = json.dumps(models, ensure_ascii=False)
        if path == "webhooks.json" and json.loads(raw):
            raise ValueError("Refusing to clone webhooks")
        out.writestr(path, changes.sub(lambda m: mapping.get(m[0], m[0]), raw))
if pages:
    raise ValueError("Frozen page set differs from the export")
