#!/bin/sh
# Step 45 · build this project's function plugins (Linux, gcc), then functions.json for the studio.
#   every *.c here → <name>.so (needs only spm_api.h) · spm_rt --functions . loads them with the runtime's own
#   loader and version check and writes the list the N02 palette and the compiler read.
# SPM_API_DIR (folder of spm_api.h) and SPM_RT (spm_rt) can point elsewhere; the defaults are this repository's.
set -e
cd "$(dirname "$0")"
API="${SPM_API_DIR:-../../../runtime/include}"
RT="${SPM_RT:-../../../runtime/build/spm_rt}"
for c in *.c; do
  gcc -shared -fPIC -O2 -std=c11 -Wall -Wextra -Werror -fvisibility=hidden -I"$API" -o "${c%.c}.so" "$c"
  echo "built ${c%.c}.so"
done
"$RT" --functions . > functions.json.tmp && mv functions.json.tmp functions.json
echo "functions.json written"
