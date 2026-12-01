# schemas

Contracts shared by the studio (TypeScript) and the runtime (C). Change a schema → bump its version (`spm.message/1` → `/2`) and update both sides in the same commit.

| File | Status |
|---|---|
| `message.schema.json` | P0 — WebSocket messages (mirrored in `studio/src/shared/protocol.ts`) |
| `tags.schema.json` | P1 step 15 — tag table `spm.tags/1` (one rule block per kind; checked by `studio/src/shared/tags-schema.ts`) |
| `program.schema.json` | P1 step 27 — editor flowcharts `spm.program/1` (flows per station; checked in `studio/src/main/project/store.ts`) |
| `rt.schema.json` | P1 step 29 — compiled step table `spm.rt/1` (what the C runtime loads; made by `studio/src/shared/compile.ts`) |
| `recipe.schema.json` | P1 step 40 — one recipe with every version `spm.recipe/1` (projects/<p>/recipes/<id>.json; checked in `studio/src/main/project/store.ts`, rules in `studio/src/shared/recipes.ts`) |
| `spm.functions/1` | P1 step 45 — functions.json, written by `spm_rt --functions <folder>` from the plugins' `spm_register` (no JSON Schema: read by `studio/src/shared/functions.ts`); `program.schema.json` gains node type `call`, `rt.schema.json` the CALL step |
| `config` schema | P1 |
