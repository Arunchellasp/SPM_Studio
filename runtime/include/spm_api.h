/*
 * spm_api.h — the only header a function plugin needs (Software implementation › 6a, step 45).
 *
 * A plugin is a DLL (Windows) or .so (Linux) in the project's functions/ folder. spm_rt loads every plugin there at
 * start-up and calls its spm_register(): the plugin adds its functions with host->add(name, fn, sig, doc) and
 * returns the SPM_API_VERSION it was built with — a different version is refused, with the reason.
 * A flow calls a function with a Call step (CALL in program.rt.json); the RT cycle calls it once per cycle while the
 * step is current, exactly like a built-in step:
 *
 *   - never wait, never sleep, never block: return SPM_BUSY and you are called again next cycle (1 ms);
 *   - keep what you need between calls in call->mem (SPM_MEM bytes per flow, zero when the step begins);
 *   - SPM_DONE: the flow goes on · SPM_ERR: the machine stops (P1 alarm E9001), with your reason in call->why.
 *
 * Signature (sig): one entry per argument, "KINDS:name", KINDS = tag kinds (DI DO AI AO REG RECIPE COUNTER TIMER
 * ALARM POINT AXIS) and K (a number), joined with '|'. Example: "AI:temp, RECIPE|REG|K:seal_ms, DO:heater".
 * The studio's compiler and spm_rt both check every Call against it; your function never sees a wrong kind.
 */
#ifndef SPM_API_H
#define SPM_API_H

#include <stddef.h>
#include <stdint.h>

#define SPM_API_VERSION 1 /* a change that breaks plugins raises it */
#define SPM_MEM 64        /* bytes of per-flow memory for a function */
#define SPM_ARGS_MAX 8

#ifdef _WIN32
#define SPM_EXPORT __declspec(dllexport)
#else
#define SPM_EXPORT __attribute__((visibility("default")))
#endif

typedef enum SpmRes { SPM_BUSY = 0, SPM_DONE = 1, SPM_ERR = 2 } SpmRes;

/* one argument: a tag (its id in tags.json) or a number */
typedef struct SpmArg {
    uint16_t tag;
    uint8_t is_tag;
    double k;
} SpmArg;

/* what one call gets besides its arguments */
typedef struct SpmCall {
    uint8_t first;    /* 1 on the step's first call (also after Hold / Stop → Start: the step begins again) */
    uint16_t flow;    /* the flow that calls (0 … 31) */
    uint8_t *mem;     /* SPM_MEM bytes for this flow, zero when the step begins */
    char *why;        /* on SPM_ERR: say why (shown in the log and on N07) */
    size_t why_cap;
} SpmCall;

typedef SpmRes (*SpmFunc)(SpmCall *call, const SpmArg *a, int n);

/* what spm_rt offers a plugin (valid for the life of the process) */
typedef struct SpmHost {
    uint32_t api; /* the host's SPM_API_VERSION */
    /* at registration only: 0 = added; else the reason is logged and the plugin is refused */
    int (*add)(const char *name, SpmFunc fn, const char *sig, const char *doc);
    /* in a call: values of tags (BOOL → 0 / 1, numbers as they are; inputs as read this cycle) */
    double (*get_f)(uint16_t tag);
    int (*get_b)(uint16_t tag);
    double (*arg)(const SpmArg *a); /* an argument's value: the tag's, or the number */
    /* in a call: write an output (DO, AO) or a register (REG) — written to the card at the end of this cycle.
     * Anything else (an input, a recipe value …) is refused: the step fails with the reason. */
    void (*set_f)(uint16_t tag, double v);
    void (*set_b)(uint16_t tag, int v);
    uint64_t (*now_ms)(void); /* the RT clock of this cycle, ms */
    void (*alarm)(uint16_t tag); /* raise an ALARM tag (its text, priority and reaction from tags.json) */
    const char *(*tag_name)(uint16_t tag);
} SpmHost;

/* every plugin exports this one function; it returns the SPM_API_VERSION it was built with */
typedef int (*SpmRegisterFn)(const SpmHost *host);
#define SPM_REGISTER_NAME "spm_register"

#endif
