#!/usr/bin/env bash
# Copy ARK32's production EEPROM defaults at a release tag into am32-core.
# Each file is stored by product and EEPROM layout, so a layout-3 file from an
# older tag stays beside the current layout-4 one:
#   scripts/sync-factory-defaults.sh ../ARK32 v32.3
set -euo pipefail
cd "$(dirname "$0")/.."
repo=${1:?ARK32 checkout}
tag=${2:?ARK32 release tag}
target=packages/am32-core/src/eeprom/factory
for path in $(git -C "$repo" ls-tree --name-only "$tag" factory/ | grep '_eeprom_defaults\.json$'); do
    git -C "$repo" show "$tag:$path" | python3 -I -c '
import json, pathlib, sys
text = sys.stdin.read()
data = json.loads(text)
out = pathlib.Path(sys.argv[1]) / (data["product"] + ".e" + str(data["eeprom_version"]) + ".json")
out.write_text(text)
print(out, "<-", sys.argv[2] + ":" + sys.argv[3])
' "$target" "$tag" "$path"
done
node scripts/gen-eeprom-layout.mjs
