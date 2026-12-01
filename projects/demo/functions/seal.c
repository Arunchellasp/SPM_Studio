/*
 * SealCycle — the demo's function plugin (step 45; Software implementation › 6a).
 * Heat-seal one part: heater on, wait until the jaw is hot enough, hold the seal time, heater off.
 *
 *   SealCycle(temp, seal_ms, heater, min_temp)
 *     temp      AI       the jaw temperature (°C)
 *     seal_ms   RECIPE | REG | number   how long to hold once hot (ms) — the recipe's RP_SealTime
 *     heater    DO       the heater contactor
 *     min_temp  number | REG | RECIPE   start the seal time only from this temperature (°C)
 *   Not hot within 30 s → the step fails (P1 alarm E9001, the machine stops) with the temperatures in the reason.
 *
 * Build: functions/build.cmd (Windows, MinGW-w64 gcc) or functions/build.sh (Linux, gcc) → seal.dll / seal.so,
 * then functions.json for the studio's palette (spm_rt --functions functions).
 */
#include <stdio.h>
#include <string.h>
#include "spm_api.h"

#define HEAT_TIMEOUT_MS 30000u

static const SpmHost *H;

typedef struct Mem { /* lives in call->mem: SPM_MEM bytes, zero when the step begins */
    uint8_t phase;   /* 0 heating, 1 sealing */
    uint64_t t0;     /* ms: heating began / sealing began */
} Mem;

static SpmRes SealCycle(SpmCall *c, const SpmArg *a, int n)
{
    Mem *m = (Mem *)c->mem;
    uint64_t now = H->now_ms();
    (void)n; /* the compiler and spm_rt checked the arguments against the signature */
    if (c->first) {
        H->set_b(a[2].tag, 1); /* heater on */
        m->phase = 0;
        m->t0 = now;
    }
    if (m->phase == 0) {
        double t = H->arg(&a[0]), want = H->arg(&a[3]);
        if (t < want) {
            if (now - m->t0 > HEAT_TIMEOUT_MS) {
                H->set_b(a[2].tag, 0);
                snprintf(c->why, c->why_cap, "%s is %.1f °C after %u s — it should reach %.1f °C", H->tag_name(a[0].tag), t, HEAT_TIMEOUT_MS / 1000u, want);
                return SPM_ERR;
            }
            return SPM_BUSY; /* still heating: called again next cycle */
        }
        m->phase = 1;
        m->t0 = now;
    }
    if (now - m->t0 < (uint64_t)H->arg(&a[1])) return SPM_BUSY; /* holding the seal */
    H->set_b(a[2].tag, 0); /* heater off */
    return SPM_DONE;
}

SPM_EXPORT int spm_register(const SpmHost *host);
SPM_EXPORT int spm_register(const SpmHost *host)
{
    H = host;
    if (sizeof(Mem) > SPM_MEM) return -1;
    H->add("SealCycle", SealCycle, "AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp",
           "Heat seal one part: heater on, wait for min_temp, hold seal_ms, heater off");
    return SPM_API_VERSION;
}
