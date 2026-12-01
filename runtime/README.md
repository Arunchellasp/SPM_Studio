# runtime — `spm_rt` (C real-time runtime)

The machine program. Runs on its own (Windows service / Linux process), owns all hardware access, and serves the studio on `ws://127.0.0.1:7600` (from step 36).

**Now (step 45):** Functions — **C plugins** called from flows. `include/spm_api.h` is the whole contract: a plugin (a .dll on Windows, a .so on Linux) exports `int spm_register(const SpmHost *)`, calls `host->add(name, fn, sig, doc)` for each function and returns `SPM_API_VERSION` (1). At start-up, before the program loads, spm_rt opens every plugin in config.json `"functions"` (default `functions/` next to config.json; up to 16 plugins, 64 functions); a plugin without `spm_register`, built for another spm_api, with no function or a bad signature stops spm_rt with exit code 8 and the reason. A signature is `KINDS:name, …` (KINDS = tag kinds or K for a number, joined by `|`; ≤ 8 arguments), e.g. SealCycle's `AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp`. In program.rt.json a CALL step names the function and its arguments as `"T:<tag id>"` / `"K:<number>"`; Download checks them against the signature (the same words as the studio's compiler). The RT cycle calls the function each cycle while the step is active: `SPM_BUSY` = call again, `SPM_DONE` = next step, `SPM_ERR` + a reason = E9001 and abort; each flow has 64 bytes of memory for it, zeroed when the step begins. The host gives `get_f / get_b / arg / set_f / set_b` (outputs and registers only), `now_ms`, `alarm` and `tag_name`. `spm_rt --functions <folder>` loads the plugins there and prints functions.json — the studio's palette and compiler read it (projects/demo/functions: seal.c, build.cmd / build.sh). The SimCard has a first-order **heater model** (config.json `sim.heaters`: `out` DO, `temp` AI, `ambient`, `max`, `tau_ms`) so SealCycle can wait for its temperature. Version 0.10.0.

**Step 43:** N09 Data — the **production logger** (src/feat/plog.c, SQLite 3.53.2 amalgamation in third_party/sqlite3). Every END of the part flow is a part: the RT cycle sends EV_PART (flow, cycle time from its Start, OK / NG from `production.ng_tag`); the comm side writes it to `production.db` (default `data/production.db` next to config.json) with the active recipe, the operator who pressed Start and the values of `production.record`, together with the machine's states (OFF while spm_rt was not running — written at a clean stop, or after a crash at the last time written) and the alarms. WAL mode, one transaction per second, never on the RT thread; a write that fails is logged once and production goes on. config.json `"production"`: `enabled`, `db`, `part_flow`, `ng_tag`, `record` (≤ 8 tags), `ideal_cycle_ms`, `shifts` (the last two are read by the studio's N09). The studio reads production.db read-only in its data worker (DuckDB).

**Step 42:** N08 Trace — `cmd trace_start { tags: [id …], steps: [flow …], cycle: bool, user }` (1 … 8 signals; a tag with one value, an AXIS = its position, the step of a flow, the cycle time in µs) → `res { ok, gen }`; from then on the RT cycle puts one sample of every signal into a ring each cycle (after the outputs) and the pump sends them as **binary WebSocket frames** of up to 500 samples, at least every 20 ms: `"TR"`, version 1, n, gen, count, dropped, then `[seq u32][t u32 µs][n × f32]` per cycle (little-endian, src/feat/trace.c). A full ring drops the sample but its seq is used, so the studio sees every gap. `cmd trace_stop`; the trace also stops when the last studio goes. The trigger, the pre-trigger and the record length are the studio's (it gets every cycle). Version 0.8.0.

**Step 41:** N07 Alarms — the ISA-18.2 states (normal, unack, acked, rtn_unack, shelved). `cmd shelve { code, minutes 1 … 480, user }` hides an alarm for a time; spm_rt ends the shelf by itself when the time is up (`unshelve` by "expired") or on `cmd unshelve { code, user }`: an alarm still active comes back unacked, one gone meanwhile leaves the list. A raise while shelved stays shelved; Ack of a shelved alarm is refused. Every alarm carries `first_out` (nothing else active and unshelved at its raise) and `since`. `cmd alarm_flood { count 1 … 60, user }` (SimCard only) raises F0001 … for the flood readability test; they clear after 60 s. The alarm history (SQLite) belongs to the studio. Version 0.7.0.

**Step 40:** N06 Recipes — a RECIPE tag starts at its tags.json `default`; `min` / `max` are read for every tag. `cmd recipe_load { recipe, version, values: {tag name: value}, user }`: the comm thread checks every value against tags.json (UNKNOWN_TAG, NOT_RECIPE, VALUE for type / whole number, LIMIT for min / max), the RT cycle writes them all in one cycle — only in STOPPED, IDLE, COMPLETE or ABORTED (else STATE). After a load: **`recipe_active.json`** next to config.json (recipe, version, by, at, values), one audit line (action recipe_load, value / was) and evt 'recipe' to the studio (also on connect). At start-up recipe_active.json replaces the defaults; a value tags.json no longer allows stops the start. The recipe files themselves (recipes/<id>.json, versions, approval) belong to the studio. Version 0.6.0.

**Step 39:** N05 Motion — the studio jogs, homes, moves and teaches through spm_rt. Every axis has a PLCopen state (Disabled, Standstill, Homing, DiscreteMotion, ContinuousMotion, Stopping, ErrorStop), sent as evt 'axes' (position, velocity, target, homed, limits) when it changes. `cmd jog { tag, dir, speed, step }` (step 0 = continuous, hold-to-run: the studio repeats it every 100 ms and spm_rt stops the axis 300 ms after the last one), `halt`, `home` (neg_limit → soft_min, pos_limit → soft_max, index / none → where it is), `power { on }`, `axis_reset`, `move { target }`, `move_point`, `teach`. All but halt only in Manual mode and never in EXECUTE; speed at most the axis's vmax; never past the soft limits; move and teach only when homed. An Abort while an axis moves leaves it in ErrorStop until Reset error. A teach stores the positions in the POINT tag (a flow's MOVE_ABS goes there from then on), writes **`points.json`** next to config.json (values, who, when, the last 8 earlier values) and one audit line; at start-up points.json replaces the values of tags.json (a value outside the soft limits stops the start-up). Version 0.5.0.

**Step 38:** N04 I/O — the studio forces and simulates I/O through spm_rt. `cmd force { tag, value, user }` (only DI / DO / AI / AO tags, only in Maintenance mode): a forced input is what the program sees, a forced output is what the card gets (the program's own value is kept, so Release returns to it); `unforce` / `unforce_all`; `write` on an input of the SimCard = a simulated sensor. Leaving Maintenance and an Abort end every force; a Stop keeps them; going safe (Ctrl+C) ends them. Every force, release and simulate is one JSON line in **`logs/audit.log`** (next to spm_rt.log: time, user, action, tag, kind, value, was, why) and an evt 'audit' to the studio; on connect the studio gets the card (evt hw) and the forces (evt forces).

**Step 37:** the flow engine — `program.rt.json` (loaded at start-up, or downloaded from the studio) runs while the machine is in EXECUTE: one instance per flow, one handler per op (START, SET_DO, WAIT_DI with timeout alarm, DELAY, MOVE_ABS on the card, IF with RPN, END = next cycle), never blocking. Hold pauses the flows and stops the axes; Stop halts them in the same cycle, stops the axes and switches the outputs off; Reset puts every flow back to its Start. The demo project has a demo flow that cycles on the SimCard by itself (~2 s per cycle). Exit code 7: program.rt.json refused.

**Step 36:** loads `config.json` + `tags.json`, opens the card (SimCard), binds the I/O, and runs the cycle every `cycle_us` (default 1 ms) at the highest priority the OS gives, with jitter statistics logged every `stats_s` seconds (step 35). It serves the studio on `ws://127.0.0.1:ws_port` with the same messages as the mock runtime: machine states and commands (PackML), modes, alarms and Ack, Download (CRC checked), state frames of the tag values (step 36). Next: flow engine (step 37) — then the downloaded program runs.

On the PC: close `start-mock-runtime.cmd`, double-click **`start-runtime.cmd`** (repo root), then start the studio as always.

```
studio ──ws──► civetweb threads: decode · answer ping / bad commands / failed CRC ──► command queue ──► RT cycle
studio ◄────── main thread (pump, every 5 ms): event ring ◄── RT cycle (answers, machine, alarms)
studio ◄────── state frames, 20 Hz, changed values only: value triple buffer ◄── RT cycle (every cycle)
```
The RT thread never waits, allocates or touches a socket. Exit code 6: the port is taken (another runtime or the mock is running).

```bash
cmake -S runtime -B runtime/build && cmake --build runtime/build
ctest --test-dir runtime/build --output-on-failure          # Unity tests
./runtime/build/spm_rt projects/demo/config.json             # Ctrl+C stops
./runtime/build/spm_rt projects/demo/config.json --seconds 3600   # the 1 h run
```

Windows `spm_rt.exe` from Linux (MinGW-w64): `cmake -S runtime -B runtime/build-win -DCMAKE_TOOLCHAIN_FILE=runtime/cmake/mingw-w64.cmake`.
On Windows itself: the same CMake commands with MSVC Build Tools or MinGW-w64.

## config.json (`spm.config/1`, next to the project's tags.json)

| key | default | meaning |
|---|---|---|
| `card` | `"sim"` | the I/O card driver (gts, adv, delta: later) |
| `cycle_us` | `1000` | the cycle, 250 … 10000 µs |
| `spin_us` | `200` | the last part of each wait is done on the clock (a timer alone wakes too late). Windows: 800 (the demo) — on the machine PC the timer woke up to 500 µs late; 200 → 31 % of cycles within 10 µs, 500 → 94 %, 800 → 97 % |
| `cpu` | `-1` | pin the RT thread to this core (-1: no) |
| `tags` / `program` / `log` | `tags.json` / `program.rt.json` / `logs/spm_rt.log` | relative to config.json |
| `ws_port` | `7600` | the studio link, 127.0.0.1 only |
| `stats_s` | `10` | a stats line every N seconds |
| `sim.cylinder_ms` | `200` | SimCard: cylinder end sensors follow the valve after N ms |
| `sim.demo_alarms` | `false` | SimCard: the mock's alarm demo — W0310 after 6 s in EXECUTE, E1202 (P1, abort) after 12 s without a program (the demo project: on) |

An unknown key is an error (a typo must not be ignored).

## Layers (unity build, Software implementation › 11c)

`src/spm_rt_all.c` includes, in order: `base/` (errors, arena, CRC) → `os/` (clock, files, atomics, mutex, RT thread for Windows and Linux) → `data/` (config.json, tags.json → TagDB, the download check `prog.c`) → `drv/` (card interface, SimCard) → `feat/` (I/O map, cycle statistics; `machine.c`: PackML, alarms, queue, ring, triple buffer; `comm.c`: messages and the WebSocket server). `spm_rt_main.c` adds `main()`; `tests/test_runtime.c` adds the Unity tests.

Third party (MIT, unchanged copies): `third_party/cjson` (cJSON 1.7.18), `third_party/unity` (Unity 2.6.0), `third_party/civetweb` (civetweb 1.16, built without TLS, CGI and file serving).

Tests: `ctest` (Unity, U-35.x … U-38.x) · `cd studio && npm run test:rt` (the built studio against the built spm_rt, UI-36.x … UI-38.x).
