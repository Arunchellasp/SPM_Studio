/* feat — the runtime's features (11c layer 4): I/O mapping, cycle statistics, the machine (PackML, alarms),
 * and the studio link (step 36: WebSocket server, command queue, event ring, state buffer). Flows: step 37. */
#ifndef SPM_FEAT_INC_H
#define SPM_FEAT_INC_H

#include <stdint.h>
#include "../drv/card.h"

/* ---------------------------------------------------------------- I/O map: tags ↔ process image */
typedef struct IoMap {
    uint16_t *in, *out; /* tag ids of DI + AI, of DO + AO — so the cycle never scans all tags */
    uint16_t n_in, n_out;
} IoMap;
int io_map_bind(TagDB *db, Card *c, Arena *a, IoMap *m, Err *e);
void io_read_inputs(TagDB *db, const Card *c, const IoMap *m, uint32_t now_ms);
void io_write_outputs(const TagDB *db, Card *c, const IoMap *m); /* step 38: a forced output gets its forced value */
void io_all_safe(TagDB *db, Card *c, const IoMap *m); /* outputs off / 0 (on stop) */

/* ---------------------------------------------------------------- cycle statistics (design 5b: 'jitter + max time → UI') */
#define JIT_BUCKETS 6 /* ≤ 10, ≤ 50, ≤ 100, ≤ 250, ≤ 500, > 500 µs */
typedef struct CycleWin {
    uint64_t n;
    uint32_t per_min, per_max; /* period between cycle starts, µs */
    uint64_t per_sum;
    uint32_t jit_max;  /* max |period − nominal| */
    uint32_t late_max; /* max start − deadline */
    uint32_t exec_max; /* max time the cycle body took */
    uint64_t overruns; /* body longer than the period */
    uint64_t hist[JIT_BUCKETS];
} CycleWin;
typedef struct CycleStats {
    uint32_t nominal_us;
    uint64_t last_start;
    CycleWin win, total, snap;
    volatile uint32_t snap_req, snap_ready;
} CycleStats;
extern const char *const JIT_LABELS[JIT_BUCKETS];
void stats_init(CycleStats *s, uint32_t nominal_us);
void stats_cycle(CycleStats *s, uint64_t deadline_us, uint64_t start_us, uint64_t end_us); /* in the RT thread */
int stats_take(CycleStats *s, CycleWin *out, uint32_t wait_ms); /* main thread: the window since the last take */
double stats_avg(const CycleWin *w);
int stats_line(const CycleWin *w, char *buf, size_t cap);

/* ================================================================ step 36 · the machine (owned by the RT thread) */
/* PackML — the same table as the studio's shared/packml.ts (Improved design › "a) Machine sequence") */
typedef enum PackState {
    PS_STOPPED, PS_IDLE, PS_EXECUTE, PS_COMPLETE, PS_HELD, PS_SUSPENDED, PS_ABORTED, /* wait states */
    PS_RESETTING, PS_STARTING, PS_COMPLETING, PS_HOLDING, PS_UNHOLDING, PS_SUSPENDING, PS_UNSUSPENDING,
    PS_STOPPING, PS_ABORTING, PS_CLEARING, /* acting states: finish by themselves after PACK_ACTING_MS */
    PS_COUNT
} PackState;
typedef enum PackCmd { PC_START, PC_HOLD, PC_STOP, PC_RESET } PackCmd;
typedef enum PackMode { PM_AUTO, PM_MANUAL, PM_MAINTENANCE, PM_COUNT } PackMode;
#define PACK_ACTING_MS 800
const char *pack_state_name(PackState s);
const char *pack_mode_name(PackMode m);
int pack_mode_parse(const char *s); /* -1 = unknown */
int pack_is_acting(PackState s);
PackState pack_settle(PackState s); /* acting → the wait state it leads to */
/* 0 = ok (next set); else the reason, word for word as packml.ts says it */
int pack_command(PackState s, PackCmd c, PackState *next, char *reason, size_t cap);
int pack_abort(PackState s, PackState *next);
int pack_mode_ok(PackState s, char *reason, size_t cap);

/* alarms — the list rule of shared/alarms.ts applyAlarm (raise · ack · clear · step 41: shelve · unshelve)
 * ISA-18.2 states: active + unacked = Unack · active + acked = Acked · not active + unacked = RTN Unack ·
 * shelved = Shelved (time-limited, it ends by itself) · not in the list = Normal */
#define ALARM_MAX 64
typedef enum AlarmAct { AL_RAISE, AL_ACK, AL_CLEAR, AL_SHELVE, AL_UNSHELVE } AlarmAct;
#define SHELVE_MAX_MIN 480 /* 8 h: shelving is always time-limited (ISA-18.2) */
typedef struct AlarmEntry {
    char code[16];
    const char *text; /* static (the alarm table) */
    uint8_t priority;
    char time[9]; /* hh:mm:ss — stamped on the comm side */
    uint8_t acked, active;
    uint8_t first_out; /* step 41: raised while no other alarm was active and unshelved — the cause of a burst */
    uint8_t shelved;
    uint64_t until;    /* shelved until — RT list: µs of the monotonic clock · comm list: wall ms */
    uint64_t since;    /* comm list: wall ms of the raise (the Duration column) */
    char by[48];       /* shelved by */
} AlarmEntry;
typedef struct AlarmList {
    AlarmEntry a[ALARM_MAX];
    uint16_t n;
} AlarmList;
typedef struct AlarmDef {
    const char *code, *text;
    uint8_t priority;
} AlarmDef;
const AlarmDef *alarm_def(const char *code); /* the SimCard demo alarms (as the mock's DEMO_ALARMS) */
const AlarmEntry *alarm_find(const AlarmList *l, const char *code);
int alarm_has(const AlarmList *l, const char *code); /* in the list and active */
void alarm_apply(AlarmList *l, AlarmAct act, const char *code, const char *text, uint8_t priority, const char *time);
void alarm_shelve(AlarmList *l, const char *code, uint64_t until, const char *by); /* step 41 */
void alarm_unshelve(AlarmList *l, const char *code); /* active: a new ack is needed · gone meanwhile: out of the list */

/* comm → RT: commands (many producers on the comm side under a lock, one consumer: the RT cycle, lock-free) */
typedef enum CmdOp { OP_START, OP_HOLD, OP_STOP, OP_RESET, OP_MODE, OP_ACK, OP_DOWNLOAD, OP_WRITE, OP_FORCE, OP_UNFORCE, OP_UNFORCE_ALL,
               OP_JOG, OP_HALT, OP_HOME, OP_POWER, OP_AXIS_RESET, OP_MOVE, OP_MOVE_POINT, OP_TEACH, /* step 39 · N05 Motion */
               OP_RECIPE_LOAD, /* step 40 · N06 Recipes */
               OP_SHELVE, OP_UNSHELVE, OP_ALARM_FLOOD, /* step 41 · N07 Alarms */
               OP_TRACE_START, OP_TRACE_STOP, /* step 42 · N08 Trace */
               OP_COUNT } CmdOp;
/* step 42 · N08 Trace: what one trace channel samples every cycle */
#define TRACE_SIG 8
typedef enum TraceKind { TK_TAG, TK_AXIS, TK_STEP, TK_CYCLE } TraceKind;
typedef struct TraceSig {
    uint8_t kind; /* TraceKind */
    uint16_t ref; /* TK_TAG: tag id · TK_AXIS: tag id (the card axis is its io) · TK_STEP: flow number · TK_CYCLE: – */
} TraceSig;
/* step 40 · N06: a recipe to load — checked against tags.json on the comm side (names, kind, type, min / max),
 * applied in one RT cycle (only when the program is not running), handed back with the values it replaced */
#define RECIPE_PARAMS 64
typedef struct RecipeParam {
    uint16_t tag;
    Value v, was;
} RecipeParam;
typedef struct RecipeSet {
    char id[16]; /* "A-12" */
    int32_t version;
    char by[48];
    uint16_t n;
    RecipeParam p[RECIPE_PARAMS];
} RecipeSet;
/* the values object {"RP_SealTime": 1200, …} → rs (id / version / by are the caller's): 0, or err / msg say why */
int recipe_parse(const void *values_json, const TagDB *db, RecipeSet *rs, char err[12], char msg[200]);

typedef struct Cmd {
    uint32_t client; /* who asked (the answer goes back to it) */
    int32_t id;
    uint8_t op, mode;
    char code[16], user[48];
    int32_t tag;
    uint8_t is_bool;
    double value;   /* write / force: the value · jog / move / move_point: the speed (units / s) · power: 1 = on */
    double arg;     /* step 39 · jog: the step (0 = continuous, hold-to-run) · move: the target */
    int8_t dir;     /* jog: -1 or +1 */
    Prog *prog; /* download: checked and built on the comm side; the RT cycle only swaps the pointer */
    RecipeSet *rs; /* step 40 · recipe_load: built on the comm side; the RT cycle writes the values and hands it back */
    TraceSig sig[TRACE_SIG]; /* step 42 · trace_start: the channels, checked on the comm side (trace_check) */
    uint8_t nsig;
} Cmd;
#define CMDQ_N 256
typedef struct CmdQueue {
    Cmd q[CMDQ_N];
    volatile uint32_t head, tail;
} CmdQueue;
int cmdq_push(CmdQueue *q, const Cmd *c); /* comm side; 1 = full */
int cmdq_pop(CmdQueue *q, Cmd *c);        /* RT side; 0 = got one */

/* RT → comm: events and answers, one producer (RT) and one consumer (the pump). Events are never dropped
 * on purpose: 4096 entries; if it is ever full the event is counted in 'lost' (design 'Comm thread'). */
typedef enum EvType { EV_RES, EV_MACHINE, EV_ALARM, EV_FREE, EV_STEP, EV_LOG, EV_FORCE, EV_TEACH, EV_RECIPE, EV_PART } EvType;
/* step 43 · EV_PART: the part flow reached END — flow, val = the cycle time (ms, from its Start), ok = 1 good / 0 NG */
/* step 38: what an EV_FORCE says happened to an I/O tag — each one is an audit line */
typedef enum ForceAct { FA_FORCE, FA_UNFORCE, FA_SIMULATE } ForceAct;
typedef struct Ev {
    uint8_t type;
    uint32_t client; /* EV_RES: to this client only */
    int32_t id;
    uint8_t ok;
    char err[12], msg[200], crc[9];
    uint8_t state, mode;
    char prog[9]; /* "" = no program */
    uint8_t act, priority;
    char code[16], by[48];
    const char *text;
    void *free_me; /* EV_FREE / EV_RES / EV_RECIPE: memory the comm side gives back (an old or refused program, a RecipeSet) */
    uint8_t flow;  /* EV_STEP */
    uint16_t pc;
    int32_t tag;      /* EV_FORCE: tag id; act = ForceAct, by = user, msg = why ("leaving Maintenance", "abort") */
    uint8_t is_bool;  /* EV_FORCE: value and was are BOOL */
    double val, was;  /* EV_FORCE: the new value (force, simulate), the value before */
    uint8_t pn;       /* step 39 · EV_TEACH: tag = the point, by = who, pv = the taught values, pw = the values before */
    float pv[POINT_AXES], pw[POINT_AXES];
    uint32_t gen;     /* step 42 · EV_RES of trace_start: the trace's number (in every binary frame of it) */
} Ev;
#define EVR_N 4096
typedef struct EvRing {
    Ev e[EVR_N];
    volatile uint32_t head, tail;
    uint32_t lost;
} EvRing;
void evr_push(EvRing *r, const Ev *e); /* RT side */
int evr_pop(EvRing *r, Ev *e);         /* comm side; 0 = got one */

/* step 39 · N05 Motion: each axis has a PLCopen state (MC_ReadStatus), the RT thread owns it */
typedef enum AxState { AX_DISABLED, AX_STANDSTILL, AX_HOMING, AX_DISCRETE, AX_CONTINUOUS, AX_STOPPING, AX_ERRORSTOP, AX__N } AxState;
extern const char *const AX_STATE_NAMES[AX__N]; /* "Disabled", "Standstill", … the PLCopen names, as shared/motion-sim.ts */
#define AXV_MAX 16              /* axes the machine follows (AXIS tags on the card) */
#define JOG_DEADMAN_US 300000u  /* hold-to-run: a continuous jog stops if no jog command came for 300 ms */
typedef struct AxisView {       /* what the studio sees of one axis (evt axes) */
    uint16_t tag;
    uint8_t state, homed;
    float pos, vel, target;
    char err[48];               /* ErrorStop: why */
} AxisView;

/* RT → comm: all tag values, a triple buffer — the RT cycle always has a buffer to write, the comm side always
 * has a complete one to read; nobody waits (the design's 'double buffer', with a spare so neither side blocks) */
typedef struct ValueTriple {
    Value *buf[3];
    uint16_t pc[3][FLOW_MAX]; /* step 37: the step of each flow, travels with the values */
    uint8_t nf[3];
    AxisView ax[3][AXV_MAX]; /* step 39 */
    uint8_t nax[3];
    uint16_t n;
    volatile uint32_t mid; /* index of the middle buffer | 4 when it holds a newer copy */
    uint32_t back, front;  /* back: RT only · front: comm only */
} ValueTriple;
int vtri_init(ValueTriple *t, uint16_t n, Arena *a);
void vtri_publish(ValueTriple *t, const TagDB *db, const uint16_t *pc, uint8_t nf); /* RT: every tag value + flow steps, then swap */
const Value *vtri_read(ValueTriple *t);                                               /* comm: the newest complete copy */
const uint16_t *vtri_pcs(const ValueTriple *t, uint8_t *nf);                          /* comm: the steps of that copy */
const AxisView *vtri_axes(const ValueTriple *t, uint8_t *n);                           /* comm: the axes of that copy (step 39) */

/* step 37: one running instance per flow (design 5d) */
typedef enum FlowState { FS_RUN, FS_ERR } FlowState;
typedef enum StepRes { R_BUSY, R_DONE, R_ERR } StepRes;
typedef struct FlowInst {
    uint16_t pc;
    int32_t jump;    /* IF / END set it: where to go instead of next */
    uint8_t entered; /* the step's first call has happened (MOVE_ABS issued its move) */
    uint8_t raised;  /* this WAIT_DI raised its timeout alarm */
    uint8_t state;   /* FlowState */
    uint64_t t_step; /* µs when the step began */
    uint32_t cycles; /* END reached since the last Reset / Download */
    uint64_t t_cycle; /* step 43: µs when this cycle passed Start — END − this = the part's cycle time */
    uint8_t fmem[SPM_MEM]; /* step 45: a CALL's memory between its calls (zero when the step begins) */
} FlowInst;

typedef struct AxisRt {
    uint16_t tag;
    uint8_t state, homed;
    uint8_t manual;       /* the move is a manual one (jog, home, move): a mode change or Start ends it */
    uint64_t jog_until;   /* continuous jog: µs when it stops unless a jog command comes again; 0 = no jog */
    char err[48];
} AxisRt;

typedef struct Machine {
    PackState state;
    PackMode mode;
    uint64_t acting_until; /* µs; 0 = not acting */
    Prog *prog;
    FlowInst inst[FLOW_MAX];
    uint16_t pcs[FLOW_MAX]; /* inst[i].pc, packed for the value buffer */
    uint32_t cycles_total;  /* END passes since start-up (log) */
    TagDB *db;              /* step 37: what the flows read and write */
    uint16_t n_forced;      /* step 38: I/O tags with F_FORCED */
    Card *card;
    AxisRt ax[AXV_MAX];    /* step 39: every AXIS tag on the card, in tag order */
    uint8_t n_ax;
    AlarmList alarms;
    EvRing *out;
    uint8_t demo;                                  /* SimCard alarm demo (config sim.demo_alarms) */
    uint64_t t_w0310, t_w0310_clear, t_e1202; /* demo timers, µs; 0 = off */
    uint64_t t_flood_clear; uint8_t n_flood;  /* step 41: the SimCard flood test — its alarms clear after 60 s */
    struct Trace *trace;                      /* step 42: the trace the RT cycle samples (NULL = none) */
    char part_flow[48];                       /* step 43: END of this flow is a part ("" = the first flow) */
    int32_t ng_tag;                           /* step 43: BOOL tag TRUE at END = NG, -1 = every part OK */
} Machine;
void machine_init(Machine *m, EvRing *out, int demo);
void machine_bind(Machine *m, TagDB *db, Card *card); /* step 37: the flows' tags and card */
void machine_flows(Machine *m, uint64_t now_us);      /* RT step 3: one tick of every flow, only in EXECUTE */
void machine_start_program(Machine *m, Prog *p, uint64_t now_us); /* at start-up, before the RT thread: program.rt.json */
/* step 37: program.rt.json at start-up — 0 = loaded, 1 = no file (no program), else 7 and the reason */
int prog_load_file(const char *path, const TagDB *db, Prog **out, Err *e);

/* ---------------------------------------------------------------- step 45: function plugins (plugin.c, machine.c) */
extern FuncTab g_funcs; /* filled once at start-up, before the RT thread; read-only after */
/* every plugin in dir → g_funcs; 0 = ok (no folder = no plugins), else 8 and the reason in e */
int plugins_load(const char *dir, void (*log)(const char *fmt, ...), Err *e);
char *plugins_json(void); /* functions.json for the studio; malloc'd (cJSON) */
/* what spm_api.h's SpmHost offers during a call (machine.c: the machine and the cycle of the call) */
double host_get_f(uint16_t tag);
int host_get_b(uint16_t tag);
double host_arg(const SpmArg *a);
void host_set_f(uint16_t tag, double v);
void host_set_b(uint16_t tag, int v);
uint64_t host_now_ms(void);
void host_alarm(uint16_t tag);
const char *host_tag_name(uint16_t tag);
void machine_cmd(Machine *m, const Cmd *c, uint64_t now_us, TagDB *db, Card *card); /* RT: one command → events + answer */
void machine_tick(Machine *m, uint64_t now_us);                                    /* RT: acting states, demo timers */
/* step 39 · N05 Motion (motion.c) */
AxisRt *motion_axis(Machine *m, int tag);           /* the axis of an AXIS tag, or NULL */
int motion_cmd(Machine *m, const Cmd *c, uint64_t now_us); /* jog … teach: 1 = handled (answer sent) */
void motion_tick(Machine *m, uint64_t now_us);      /* RT: the PLCopen state of each axis, the jog deadman, homing done */
void motion_publish(const Machine *m, ValueTriple *t); /* RT: the axes into the buffer vtri_publish hands over next */

/* ================================================================ step 42 · N08 Trace (trace.c)
 * The RT cycle samples up to 8 signals every cycle into a ring (one producer: RT, one consumer: the pump); the pump sends
 * them as binary WebSocket frames (Software implementation › 'trace': [seq u32][t u32][n × f32] per cycle), batched.
 * A sample that finds the ring full is counted in 'dropped' — its seq is used anyway, so the studio sees the gap. */
#define TRACE_RING 8192      /* samples between the RT cycle and the pump: 8 s at 1 kHz */
#define TRACE_FRAME_MAX 500  /* samples per binary frame */
#define TRACE_HDR 16         /* "TR", version 1, n · gen u32 · count u32 · dropped u32 (little-endian) */
typedef struct TraceSample {
    uint32_t gen, seq, t; /* t: µs since trace_start */
    uint8_t n;
    float v[TRACE_SIG];
} TraceSample;
typedef struct TraceRing {
    TraceSample s[TRACE_RING];
    volatile uint32_t head, tail;
    volatile uint32_t dropped;
} TraceRing;
typedef struct Trace { /* the RT side */
    TraceRing *ring;
    uint8_t on, n;
    uint32_t gen, seq;
    uint64_t t0;
    TraceSig sig[TRACE_SIG];
} Trace;
/* comm side, before the queue: tags exist and have one value; 0, or err / why say what is refused */
int trace_check(Cmd *c, const TagDB *db, char err[12], char why[200]);
void trace_sample(Machine *m, uint64_t now_us, uint32_t dt_us); /* RT, every cycle after the outputs */
int trace_pop(TraceRing *r, TraceSample *s);                    /* pump; 0 = got one */
/* one binary frame of count samples (same gen and n): its size, or 0 if cap is too small */
size_t trace_frame(const TraceSample *s, uint32_t count, uint32_t dropped, uint8_t *out, size_t cap);

/* ================================================================ step 43 · the production logger (plog.c, N09)
 * production.db: parts (one per END of the part flow), states (the machine's PackML states, OFF when spm_rt was not
 * running), alarms — written on the comm side, one transaction per second; the studio reads it at the same time. */
struct sqlite3;
struct sqlite3_stmt;
typedef struct Plog {
    struct sqlite3 *db; /* NULL = no logger (production.enabled false, or it could not open) */
    struct sqlite3_stmt *ins_part, *ins_state, *ins_alarm, *set_last;
    void (*log)(const char *fmt, ...);
    char path[SPM_PATH_MAX];
    char state[16];   /* the last state written (a state is written when it changes) */
    uint16_t rec[8];  /* production.record: tag ids */
    uint8_t n_rec;
    uint8_t in_tx, failed;
    uint64_t commit_us, last_ts;
    uint32_t parts; /* written since start */
} Plog;
int plog_open(Plog *p, const char *path, const TagDB *db, const RtConfig *cfg, void (*log)(const char *fmt, ...), Err *e);
void plog_part(Plog *p, uint64_t ts, const char *flow, int ok, double cycle_ms, const char *recipe, const char *op, const TagDB *db, const Value *v);
void plog_state(Plog *p, uint64_t ts, const char *state, const char *by);
void plog_alarm(Plog *p, uint64_t ts, const char *act, const char *code, const char *text, int priority, const char *by);
void plog_flush(Plog *p, uint64_t now_us, int force); /* commit when a second has passed (or force) */
void plog_close(Plog *p, uint64_t ts);                /* ts: write OFF at it (0 = no) */

/* ================================================================ step 36 · messages (schemas/message.schema.json) */
typedef enum MsgKind { MSG_IGNORE, MSG_PING, MSG_CMD, MSG_BAD_CMD } MsgKind;
typedef struct Msg {
    MsgKind kind;
    Cmd cmd;
    char op[24];
    char err[12], why[200]; /* MSG_BAD_CMD: the answer, decided on the comm side */
    cJSON *rt;              /* download: the program (owned by the Msg) */
    cJSON *values;          /* step 40 · recipe_load: {tag name: value} (owned by the Msg) */
} Msg;
MsgKind msg_decode(const char *text, size_t n, Msg *m);
void msg_free(Msg *m);
/* encoders: the same JSON as the mock runtime sends; return a malloc'd string */
char *msg_pong(const char *version, uint32_t cycle_us, uint32_t cycle_max_us);
char *msg_res(const Ev *e);
char *msg_machine(uint64_t ts, uint8_t state, uint8_t mode, const char *prog);
char *msg_alarm(uint64_t ts, const Ev *e, const char *time);
char *msg_alarms(uint64_t ts, const AlarmList *l);
/* state frame: changed = NULL → every tag; else only tags whose value differs from prev */
char *msg_state(uint32_t seq, const TagDB *db, const Value *v, const Value *prev, const uint16_t *pc, uint8_t nf);
char *msg_step(uint64_t ts, uint8_t flow, uint16_t pc);
/* step 38 · N04 I/O: the card (on connect), the forces (on connect and on every change), one audit line */
typedef struct ForceInfo {
    uint8_t on, is_bool;
    double v;
    char by[48], time[9];
} ForceInfo;
char *msg_hw(uint64_t ts, const char *card, int sim);
char *msg_forces(uint64_t ts, const TagDB *db, const ForceInfo *fi);
char *msg_force(uint64_t ts, const TagDB *db, const Ev *e, const char *time);
/* the audit line (logs/audit.log, one JSON object per line) and the evt 'audit' carrying the same fields */
char *audit_line(const char *stamp, const TagDB *db, const Ev *e);
char *msg_audit(uint64_t ts, const char *stamp, const TagDB *db, const Ev *e);

/* step 39 · N05: the axes (on connect, at 20 Hz when they change), the points with who taught them and their history */
#define POINT_HIST 8
typedef struct PointHist {
    float v[POINT_AXES];
    char by[48], at[24];
} PointHist;
typedef struct PointInfo {
    uint8_t taught; /* by / at are known (points.json or a teach since start-up) */
    char by[48], at[24];
    uint8_t nh;            /* history: the values before each teach, newest first */
    PointHist h[POINT_HIST];
} PointInfo;
typedef struct PointBook {
    PointInfo *p; /* one per tag (only POINT tags are used) */
    uint16_t n;
    const char *path; /* points.json next to config.json */
} PointBook;
/* step 40 · N06: the recipe the machine runs with (evt recipe on connect and after each load), recipe_active.json */
typedef struct RecipeActive {
    uint8_t set; /* a recipe was loaded (else the tags.json defaults) */
    char id[16], by[48], at[24];
    int32_t version;
    const char *path; /* recipe_active.json next to config.json */
} RecipeActive;
char *msg_recipe(uint64_t ts, const RecipeActive *ra);
int recipe_active_load(const char *path, TagDB *db, RecipeActive *ra, Err *e); /* start-up: 0 (or no file yet), else 2 */
int recipe_active_save(const RecipeActive *ra, const RecipeSet *rs, const TagDB *db, Err *e);
char *msg_axes(uint64_t ts, const TagDB *db, const AxisView *a, uint8_t n);
char *msg_points(uint64_t ts, const TagDB *db, const PointBook *pb);
char *msg_teach(uint64_t ts, const TagDB *db, const PointBook *pb, uint16_t tag);
/* points.json: 0 = loaded (or no file yet) — the values go into the POINT tags; else 2 and the reason */
int points_load(const char *path, TagDB *db, PointBook *pb, Err *e);
void points_teach(PointBook *pb, const TagDB *db, const Ev *e, const char *stamp); /* the history, who and when */
int points_save(const PointBook *pb, const TagDB *db, Err *e);

/* ================================================================ step 36 · the WebSocket server (civetweb) */
typedef void (*CommLog)(const char *fmt, ...);
typedef struct Comm Comm;
typedef struct CommConf {
    uint16_t port;
    const char *version;
    uint32_t cycle_us;
    volatile uint32_t *cycle_max_us; /* the RT cycle's longest period in the last second */
    const TagDB *db;
    CmdQueue *cmdq;
    EvRing *events;
    ValueTriple *values;
    CommLog log;
    const char *card;       /* step 38: the card's name (evt hw) */
    uint8_t sim;            /* the card is simulated: inputs can be simulated */
    const char *audit_path; /* logs/audit.log: every force, unforce and simulate, one JSON line each */
    PointBook *points;      /* step 39: taught points (the comm side owns it after start) */
    RecipeActive *recipe;   /* step 40: the loaded recipe (the comm side owns it after start) */
    TraceRing *trace;       /* step 42: samples to send as binary frames (NULL = no trace) */
    Plog *plog;             /* step 43: the production logger (NULL = none) */
} CommConf;
Comm *comm_start(const CommConf *c, Err *e); /* listens on 127.0.0.1:port */
void comm_pump(Comm *c);                     /* main thread, every few ms: events out, state frames at 20 Hz */
void comm_stop(Comm *c);
uint32_t comm_clients(const Comm *c);

#endif
