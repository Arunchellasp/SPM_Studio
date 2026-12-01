/*
 * feat — step 36: the machine as the RT thread owns it. Step 37: the flow engine (design 5d) — one instance per flow,
 *   one handler per op, never blocking; flows run only in EXECUTE; Stop halts them in the same cycle.
 *   PackML: the table of the studio's shared/packml.ts, word for word (also the refusal texts).
 *   Alarms: the list rule of shared/alarms.ts applyAlarm; the SimCard demo of the mock runtime (sim.demo_alarms).
 *   Command queue (comm → RT), event ring (RT → comm), value triple buffer (RT → comm): nothing here waits
 *   or allocates — the RT cycle drains the queue, steps the machine and publishes, all in microseconds.
 */
#include <stdarg.h>
#include <stdio.h>
#include <string.h>

/* ---------------------------------------------------------------- PackML */
static const char *const PS_NAMES[PS_COUNT] = {"STOPPED",   "IDLE",     "EXECUTE",   "COMPLETE",    "HELD",       "SUSPENDED",
                                                "ABORTED",   "RESETTING", "STARTING", "COMPLETING",  "HOLDING",    "UNHOLDING",
                                                "SUSPENDING", "UNSUSPENDING", "STOPPING", "ABORTING", "CLEARING"};
static const char *const PM_NAMES[PM_COUNT] = {"Auto", "Manual", "Maintenance"};

const char *pack_state_name(PackState s) { return (unsigned)s < PS_COUNT ? PS_NAMES[s] : "?"; }
const char *pack_mode_name(PackMode m) { return (unsigned)m < PM_COUNT ? PM_NAMES[m] : "?"; }
int pack_mode_parse(const char *s)
{
    for (int i = 0; s && i < PM_COUNT; i++)
        if (str_eq(s, PM_NAMES[i])) return i;
    return -1;
}
int pack_is_acting(PackState s) { return s >= PS_RESETTING && s < PS_COUNT; }
PackState pack_settle(PackState s)
{
    switch (s) {
    case PS_RESETTING: return PS_IDLE;
    case PS_STARTING: return PS_EXECUTE;
    case PS_COMPLETING: return PS_COMPLETE;
    case PS_HOLDING: return PS_HELD;
    case PS_UNHOLDING: return PS_EXECUTE;
    case PS_SUSPENDING: return PS_SUSPENDED;
    case PS_UNSUSPENDING: return PS_EXECUTE;
    case PS_STOPPING: return PS_STOPPED;
    case PS_ABORTING: return PS_ABORTED;
    case PS_CLEARING: return PS_STOPPED;
    default: return s;
    }
}
static int no_stop(PackState s)
{
    return s == PS_STOPPED || s == PS_STOPPING || s == PS_ABORTING || s == PS_ABORTED || s == PS_CLEARING;
}
int pack_command(PackState s, PackCmd c, PackState *next, char *reason, size_t cap)
{
    static const char *const WORD[] = {"Start", "Hold", "Stop", "Reset"};
    static const char *const WHERE[] = {"IDLE or HELD", "EXECUTE", "any state except STOPPED and the abort group",
                                        "STOPPED, COMPLETE or ABORTED"};
    PackState n = PS_COUNT;
    switch (c) {
    case PC_START: n = s == PS_IDLE ? PS_STARTING : s == PS_HELD ? PS_UNHOLDING : PS_COUNT; break; /* Start on held = Unhold */
    case PC_HOLD: n = s == PS_EXECUTE ? PS_HOLDING : PS_COUNT; break;
    case PC_STOP: n = no_stop(s) ? PS_COUNT : PS_STOPPING; break;
    case PC_RESET: n = (s == PS_STOPPED || s == PS_COMPLETE) ? PS_RESETTING : s == PS_ABORTED ? PS_CLEARING : PS_COUNT; break;
    }
    if (n != PS_COUNT) {
        *next = n;
        return 0;
    }
    snprintf(reason, cap, "%s is not possible in %s (only in %s)", WORD[c], pack_state_name(s), WHERE[c]);
    return 1;
}
int pack_abort(PackState s, PackState *next)
{
    if (s == PS_ABORTING || s == PS_ABORTED || s == PS_CLEARING) return 1;
    *next = PS_ABORTING;
    return 0;
}
int pack_mode_ok(PackState s, char *reason, size_t cap)
{
    if (s == PS_STOPPED || s == PS_IDLE || s == PS_ABORTED) return 0;
    snprintf(reason, cap, "the mode can change only in STOPPED, IDLE or ABORTED (now %s)", pack_state_name(s));
    return 1;
}

/* ---------------------------------------------------------------- alarms */
static const AlarmDef ALARM_DEFS[] = {{"E1202", "Plasma ready signal lost during cleaning (station 2)", 1},
                                      {"W0310", "Glue level below 20 % (station 3)", 3},
                                      {"E9001", "A flow step could not run — machine aborted (details in the runtime log)", 1}};
/* step 41: the SimCard flood test — F0001 … F0060, priorities 1 … 4 in turn (the texts are made once, static) */
#define FLOOD_MAX 60
static AlarmDef FLOOD_DEFS[FLOOD_MAX];
static char FLOOD_CODE[FLOOD_MAX][8], FLOOD_TEXT[FLOOD_MAX][64];
static const AlarmDef *flood_def(int i)
{
    if (!FLOOD_DEFS[i].code) {
        snprintf(FLOOD_CODE[i], sizeof FLOOD_CODE[i], "F%04u", (unsigned)(i + 1) % 10000u);
        snprintf(FLOOD_TEXT[i], sizeof FLOOD_TEXT[i], "Flood test alarm %d of the SimCard (station %d)", i + 1, i % 4 + 1);
        FLOOD_DEFS[i].code = FLOOD_CODE[i];
        FLOOD_DEFS[i].text = FLOOD_TEXT[i];
        FLOOD_DEFS[i].priority = (uint8_t)(i % 4 + 1);
    }
    return &FLOOD_DEFS[i];
}
const AlarmDef *alarm_def(const char *code)
{
    for (size_t i = 0; i < sizeof ALARM_DEFS / sizeof ALARM_DEFS[0]; i++)
        if (str_eq(code, ALARM_DEFS[i].code)) return &ALARM_DEFS[i];
    if (code[0] == 'F' && strlen(code) == 5) {
        int n = atoi(code + 1);
        if (n >= 1 && n <= FLOOD_MAX) return flood_def(n - 1);
    }
    return NULL;
}
const AlarmEntry *alarm_find(const AlarmList *l, const char *code)
{
    for (uint16_t i = 0; i < l->n; i++)
        if (str_eq(l->a[i].code, code)) return &l->a[i];
    return NULL;
}
int alarm_has(const AlarmList *l, const char *code)
{
    const AlarmEntry *a = alarm_find(l, code);
    return a && a->active;
}
static void alarm_remove(AlarmList *l, const char *code)
{
    for (uint16_t i = 0; i < l->n; i++)
        if (str_eq(l->a[i].code, code)) {
            memmove(&l->a[i], &l->a[i + 1], (size_t)(l->n - i - 1) * sizeof l->a[0]);
            l->n--;
            return;
        }
}
void alarm_apply(AlarmList *l, AlarmAct act, const char *code, const char *text, uint8_t priority, const char *time)
{
    AlarmEntry *has = (AlarmEntry *)alarm_find(l, code);
    switch (act) {
    case AL_RAISE: { /* again while still in the list: active again, needs a new ack (it moves to the end) */
        AlarmEntry keep; /* step 41: a shelved alarm stays shelved when it comes again */
        memset(&keep, 0, sizeof keep);
        if (has) keep = *has;
        alarm_remove(l, code);
        uint8_t first = 1; /* first out: nothing else active and unshelved */
        for (uint16_t i = 0; i < l->n; i++)
            if (l->a[i].active && !l->a[i].shelved) first = 0;
        if (l->n < ALARM_MAX) {
            AlarmEntry *a = &l->a[l->n++];
            memset(a, 0, sizeof *a);
            snprintf(a->code, sizeof a->code, "%s", code);
            a->text = text;
            a->priority = priority;
            snprintf(a->time, sizeof a->time, "%s", time ? time : "");
            a->active = 1;
            a->first_out = first;
            if (keep.shelved) {
                a->shelved = 1;
                a->until = keep.until;
                memcpy(a->by, keep.by, sizeof a->by);
            }
        }
        break;
    }
    case AL_ACK:
        if (!has) break;
        if (!has->active)
            alarm_remove(l, code);
        else
            has->acked = 1;
        break;
    case AL_CLEAR:
        if (!has) break;
        if (has->acked)
            alarm_remove(l, code);
        else
            has->active = 0;
        break;
    case AL_SHELVE:
    case AL_UNSHELVE: break; /* alarm_shelve / alarm_unshelve (they carry the time and who) */
    }
}
void alarm_shelve(AlarmList *l, const char *code, uint64_t until, const char *by)
{
    AlarmEntry *a = (AlarmEntry *)alarm_find(l, code);
    if (!a) return;
    a->shelved = 1;
    a->until = until;
    snprintf(a->by, sizeof a->by, "%s", by ? by : "");
}
void alarm_unshelve(AlarmList *l, const char *code)
{
    AlarmEntry *a = (AlarmEntry *)alarm_find(l, code);
    if (!a) return;
    if (!a->active) { /* its condition went while shelved: nothing left to show */
        alarm_remove(l, code);
        return;
    }
    a->shelved = 0; /* active: shown again, and it needs a new acknowledge */
    a->acked = 0;
    a->until = 0;
    a->by[0] = 0;
}

/* ---------------------------------------------------------------- command queue: many producers (locked by the caller), one consumer */
int cmdq_push(CmdQueue *q, const Cmd *c)
{
    uint32_t h = q->head, t = os_atomic_load(&q->tail);
    if (h - t >= CMDQ_N) return 1;
    q->q[h % CMDQ_N] = *c;
    os_atomic_store(&q->head, h + 1);
    return 0;
}
int cmdq_pop(CmdQueue *q, Cmd *c)
{
    uint32_t t = q->tail, h = os_atomic_load(&q->head);
    if (t == h) return 1;
    *c = q->q[t % CMDQ_N];
    os_atomic_store(&q->tail, t + 1);
    return 0;
}

/* ---------------------------------------------------------------- event ring: one producer (RT), one consumer (pump) */
void evr_push(EvRing *r, const Ev *e)
{
    uint32_t h = r->head, t = os_atomic_load(&r->tail);
    if (h - t >= EVR_N) {
        r->lost++;
        return;
    }
    r->e[h % EVR_N] = *e;
    os_atomic_store(&r->head, h + 1);
}
int evr_pop(EvRing *r, Ev *e)
{
    uint32_t t = r->tail, h = os_atomic_load(&r->head);
    if (t == h) return 1;
    *e = r->e[t % EVR_N];
    os_atomic_store(&r->tail, t + 1);
    return 0;
}

/* ---------------------------------------------------------------- value triple buffer */
#define VT_FRESH 4u
int vtri_init(ValueTriple *t, uint16_t n, Arena *a)
{
    memset(t, 0, sizeof *t);
    t->n = n;
    for (int i = 0; i < 3; i++)
        if (!(t->buf[i] = (Value *)arena_push(a, sizeof(Value) * (n ? n : 1u)))) return 1;
    t->back = 0;
    t->mid = 1;
    t->front = 2;
    return 0;
}
void vtri_publish(ValueTriple *t, const TagDB *db, const uint16_t *pc, uint8_t nf)
{
    Value *b = t->buf[t->back];
    for (uint16_t i = 0; i < t->n; i++) b[i] = (db->t[i].flags & F_FORCED) ? db->t[i].force : db->t[i].v; /* the studio sees the forced value */
    t->nf[t->back] = nf;
    for (uint8_t i = 0; i < nf; i++) t->pc[t->back][i] = pc[i];
    t->back = os_atomic_xchg(&t->mid, t->back | VT_FRESH) & 3u;
}
const AxisView *vtri_axes(const ValueTriple *t, uint8_t *n)
{
    *n = t->nax[t->front];
    return t->ax[t->front];
}
const uint16_t *vtri_pcs(const ValueTriple *t, uint8_t *nf)
{
    *nf = t->nf[t->front];
    return t->pc[t->front];
}
const Value *vtri_read(ValueTriple *t)
{
    if (os_atomic_load(&t->mid) & VT_FRESH) t->front = os_atomic_xchg(&t->mid, t->front) & 3u;
    return t->buf[t->front];
}

/* ---------------------------------------------------------------- the machine (RT thread) */
void machine_init(Machine *m, EvRing *out, int demo)
{
    memset(m, 0, sizeof *m);
    m->state = PS_STOPPED;
    m->mode = PM_AUTO;
    m->out = out;
    m->demo = (uint8_t)demo;
    m->ng_tag = -1; /* step 43: no NG tag = every part OK */
}
static void emit_machine(Machine *m)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_MACHINE;
    e.state = (uint8_t)m->state;
    e.mode = (uint8_t)m->mode;
    if (m->prog) memcpy(e.prog, m->prog->meta.crc, 9);
    evr_push(m->out, &e);
}
static void emit_res(Machine *m, const Cmd *c, int ok, const char *err, const char *msg)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_RES;
    e.client = c->client;
    e.id = c->id;
    e.ok = (uint8_t)ok;
    if (err) snprintf(e.err, sizeof e.err, "%s", err);
    if (msg) snprintf(e.msg, sizeof e.msg, "%s", msg);
    evr_push(m->out, &e);
}
static void emit_alarm_full(Machine *m, AlarmAct act, const char *code, const char *text, uint8_t priority, const char *by)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_ALARM;
    e.act = (uint8_t)act;
    snprintf(e.code, sizeof e.code, "%s", code);
    if (act == AL_RAISE) {
        e.text = text;
        e.priority = priority;
    }
    if (by) snprintf(e.by, sizeof e.by, "%s", by);
    alarm_apply(&m->alarms, act, code, e.text, e.priority, NULL);
    evr_push(m->out, &e);
}
/* step 41: shelve for minutes (until = now + minutes on the RT clock) · unshelve (by a person, or "expired") */
static void emit_shelf(Machine *m, AlarmAct act, const char *code, double minutes, const char *by, uint64_t now)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_ALARM;
    e.act = (uint8_t)act;
    snprintf(e.code, sizeof e.code, "%s", code);
    snprintf(e.by, sizeof e.by, "%s", by && by[0] ? by : "unknown user");
    e.val = minutes;
    if (act == AL_SHELVE) alarm_shelve(&m->alarms, code, now + (uint64_t)(minutes * 60e6), e.by);
    else alarm_unshelve(&m->alarms, code);
    evr_push(m->out, &e);
}
static void emit_alarm(Machine *m, AlarmAct act, const char *code, const char *by)
{
    const AlarmDef *d = alarm_def(code);
    emit_alarm_full(m, act, code, d ? d->text : NULL, d ? d->priority : 0, by);
}
static void emit_log(Machine *m, const char *fmt, ...)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_LOG;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(e.msg, sizeof e.msg, fmt, ap);
    va_end(ap);
    evr_push(m->out, &e);
}
static void emit_step(Machine *m, uint8_t flow, uint16_t pc)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_STEP;
    e.flow = flow;
    e.pc = pc;
    evr_push(m->out, &e);
}

/* ---------------------------------------------------------------- step 38: forces (N04 I/O) */
static double val_num(const Tag *t, Value v) { return t->dtype == D_BOOL ? (double)(v.b ? 1 : 0) : t->dtype == D_REAL ? (double)v.f : (double)v.i; }
static void emit_force(Machine *m, ForceAct act, uint16_t tag, double val, double was, const char *by, const char *why)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_FORCE;
    e.act = (uint8_t)act;
    e.tag = tag;
    e.is_bool = (uint8_t)(m->db->t[tag].dtype == D_BOOL);
    e.val = val;
    e.was = was;
    snprintf(e.by, sizeof e.by, "%s", by && by[0] ? by : "unknown user");
    if (why) snprintf(e.msg, sizeof e.msg, "%s", why);
    evr_push(m->out, &e);
}
static int is_io(const Tag *t) { return t->io >= 0 && (t->kind == K_DI || t->kind == K_DO || t->kind == K_AI || t->kind == K_AO); }
/* every force ends (leaving Maintenance, Abort): one unforce event each, so each is in the audit trail */
static void unforce_all(Machine *m, const char *by, const char *why)
{
    for (uint16_t i = 0; m->db && m->n_forced && i < m->db->n; i++) {
        Tag *t = &m->db->t[i];
        if (!(t->flags & F_FORCED)) continue;
        t->flags &= (uint16_t)~F_FORCED;
        m->n_forced--;
        emit_force(m, FA_UNFORCE, i, val_num(t, t->v), val_num(t, t->force), by, why);
    }
    m->n_forced = 0;
}

static void alarm_clear_if(Machine *m, const char *code)
{
    if (alarm_find(&m->alarms, code)) emit_alarm(m, AL_CLEAR, code, NULL);
}
/* ---------------------------------------------------------------- step 37: the flows */
static void flows_fresh(Machine *m, uint64_t now) /* Reset / Download: every flow back to its Start */
{
    for (int i = 0; i < FLOW_MAX; i++) {
        FlowInst *f = &m->inst[i];
        if (f->raised && m->prog) { /* an alarm this flow raised belongs to the old run */
            const Step *st = &m->prog->steps[m->prog->flow[i].first + f->pc];
            if (st->alarm != NO_TAG && m->db && alarm_has(&m->alarms, m->db->t[st->alarm].alarm->code)) emit_alarm(m, AL_CLEAR, m->db->t[st->alarm].alarm->code, NULL);
        }
        memset(f, 0, sizeof *f);
        f->jump = -1;
        f->t_step = now;
        m->pcs[i] = 0;
    }
    for (uint16_t i = 0; m->prog && i < m->prog->n_flows; i++) emit_step(m, (uint8_t)i, 0);
}
static void flows_halt(Machine *m, int safe_outputs) /* Stop, Abort (safe outputs) and Hold (outputs stay) */
{
    if (m->card) m->card->vt->stop_axes(m->card);
    for (int i = 0; i < FLOW_MAX; i++) m->inst[i].entered = 0; /* a MOVE_ABS issues its move again on resume */
    if (safe_outputs && m->db)
        for (uint16_t i = 0; i < m->db->n; i++)
            if (m->db->t[i].kind == K_DO) m->db->t[i].v.i = 0; /* safe state of every DO: off */
}

static void motion_halt_manual(Machine *m, const char *why); /* step 39 (motion.c) */
static void motion_abort(Machine *m);

/* every state change: the event, then what the mock runtime does on that state (alarm demo timers, E1202 clear) */
static void set_state(Machine *m, PackState s, uint64_t now)
{
    PackState was = m->state;
    m->state = s;
    m->acting_until = pack_is_acting(s) ? now + PACK_ACTING_MS * 1000ull : 0;
    emit_machine(m);
    m->t_w0310 = m->t_e1202 = 0;
    if (m->demo && s == PS_EXECUTE) {
        m->t_w0310 = now + 6000000ull;
        m->t_e1202 = now + 12000000ull;
    }
    if (s == PS_STOPPED) alarm_clear_if(m, "E1202"); /* cleared by Reset after the abort */
    if (s == PS_RESETTING) flows_fresh(m, now);
    if (s == PS_HOLDING) flows_halt(m, 0);
    if (s == PS_ABORTING && was != s) unforce_all(m, "runtime", "abort"); /* step 38: an abort leaves nothing forced */
    if (s == PS_ABORTING && was != s) motion_abort(m);                     /* step 39: a moving axis goes to ErrorStop */
    if (s == PS_STARTING) motion_halt_manual(m, "Start");                  /* the program takes the axes */
    if ((s == PS_STOPPING || s == PS_ABORTING) && was != s) {
        flows_halt(m, 1);
        if (m->prog) /* "stop is instant": the flows run no further step after this cycle's command */
            emit_log(m, "%s: flows halted in the same cycle, axes stopped, outputs off — %s at step %u (%s)", pack_state_name(s),
                     m->prog->flow[0].name, m->inst[0].pc, STEP_OP_NAMES[m->prog->steps[m->prog->flow[0].first + m->inst[0].pc].op]);
    }
}

/* the op handlers (design 5d): called once per cycle while the step is current; never wait, never sleep */
typedef StepRes (*StepFn)(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap);
static StepRes h_start(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)m, (void)s, (void)why, (void)cap;
    f->t_cycle = now; /* step 43: a part's cycle starts here */
    return R_DONE;
}
/* step 43 · N09: the flow whose END makes a part — by name, the first flow when none is named */
static int part_flow(const Machine *m)
{
    if (!m->prog) return -1;
    if (!m->part_flow[0]) return 0;
    for (uint16_t i = 0; i < m->prog->n_flows; i++)
        if (str_eq(m->prog->flow[i].name, m->part_flow)) return i;
    return -1;
}
static StepRes h_end(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)s, (void)why, (void)cap;
    f->cycles++;
    m->cycles_total++;
    if ((int)(f - m->inst) == part_flow(m) && f->t_cycle) { /* one part: the logger (comm side) writes it to production.db */
        Ev e;
        memset(&e, 0, sizeof e);
        e.type = EV_PART;
        e.flow = (uint8_t)(f - m->inst);
        e.val = (double)(now - f->t_cycle) / 1000.0;
        e.ok = (uint8_t)!(m->ng_tag >= 0 && m->db->t[m->ng_tag].v.b);
        snprintf(e.msg, sizeof e.msg, "%s", m->prog->flow[e.flow].name);
        evr_push(m->out, &e);
    }
    f->jump = 0; /* the next part: from Start again */
    return R_DONE;
}
static StepRes h_wait_di(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)why, (void)cap;
    const Tag *t = &m->db->t[s->tag];
    if ((t->v.b ? 1 : 0) == s->val) {
        if (f->raised && alarm_has(&m->alarms, m->db->t[s->alarm].alarm->code)) emit_alarm(m, AL_CLEAR, m->db->t[s->alarm].alarm->code, NULL);
        f->raised = 0;
        return R_DONE;
    }
    if (s->tmo && !f->raised && s->alarm != NO_TAG && now - f->t_step >= (uint64_t)s->tmo * 1000u) {
        const AlarmTagDef *a = m->db->t[s->alarm].alarm; /* timeout: the step's alarm, with the tag's reaction */
        f->raised = 1;
        emit_alarm_full(m, AL_RAISE, a->code, a->text, a->priority, NULL);
        PackState next;
        char r[160];
        if (a->reaction == AR_PAUSE && !pack_command(m->state, PC_HOLD, &next, r, sizeof r)) set_state(m, next, now);
        if (a->reaction == AR_STOP && !pack_command(m->state, PC_STOP, &next, r, sizeof r)) set_state(m, next, now);
        if (a->reaction == AR_ABORT && !pack_abort(m->state, &next)) set_state(m, next, now);
    }
    return R_BUSY; /* the input has not come: wait (the step stays, the alarm says why) */
}
static StepRes h_set_do(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)f, (void)now, (void)why, (void)cap;
    m->db->t[s->tag].v.i = 0;
    m->db->t[s->tag].v.b = s->val; /* written to the card in step 5 of this cycle */
    return R_DONE;
}
static StepRes h_move_abs(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)now;
    const Tag *ax = &m->db->t[s->axis];
    if (!f->entered) {
        const AxisRt *r = motion_axis(m, s->axis); /* step 39: a disabled axis or one in ErrorStop does not move */
        if (r && (r->state == AX_DISABLED || r->state == AX_ERRORSTOP)) {
            snprintf(why, cap, "%s is %s%s%s", ax->name, AX_STATE_NAMES[r->state], r->err[0] ? " — " : "", r->err);
            return R_ERR;
        }
        const PointDef *pd = m->db->t[s->point].point; /* step 39: the point as taught now, not as downloaded */
        double target = (double)s->target;
        for (uint8_t q = 0; q < pd->n; q++)
            if (pd->axis[q] == s->axis) target = (double)pd->val[q];
        f->entered = 1;
        double vel = (double)ax->axis->vmax * s->spd / 100.0;
        if (m->card->vt->move_abs(m->card, ax->io, target, vel)) {
            snprintf(why, cap, "the card refused the move of %s to %g at %g", ax->name, target, vel);
            return R_ERR;
        }
        return R_BUSY;
    }
    const CardAxis *a = &m->card->ax[ax->io];
    return a->in_pos && !a->moving ? R_DONE : R_BUSY;
}
static StepRes h_delay(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)m, (void)why, (void)cap;
    return now - f->t_step >= (uint64_t)s->ms * 1000u ? R_DONE : R_BUSY;
}
static StepRes h_if(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    (void)now, (void)why, (void)cap;
    f->jump = rpn_eval(&m->prog->rpn[s->rpn_at], s->rpn_n, m->db) != 0.0 ? s->yes : s->no;
    return R_DONE;
}

/* ---------------------------------------------------------------- step 45: CALL — a function from a plugin (6a)
 * The host's get / set work on the machine of the call that is running (the RT thread: one call at a time). */
static Machine *g_hm;
static uint64_t g_hnow;
static char g_herr[128]; /* a host call the function was not allowed to make → the step fails with this */

static const Tag *host_tag(uint16_t tag)
{
    if (!g_hm || !g_hm->db || tag >= g_hm->db->n) {
        if (!g_herr[0]) snprintf(g_herr, sizeof g_herr, "tag id %u does not exist", tag);
        return NULL;
    }
    return &g_hm->db->t[tag];
}
double host_get_f(uint16_t tag)
{
    const Tag *t = host_tag(tag);
    return t ? tag_num(t) : 0.0;
}
int host_get_b(uint16_t tag)
{
    return host_get_f(tag) != 0.0;
}
double host_arg(const SpmArg *a)
{
    return a->is_tag ? host_get_f(a->tag) : a->k;
}
void host_set_f(uint16_t tag, double v)
{
    Tag *t = (Tag *)host_tag(tag);
    if (!t) return;
    if (!(t->kind == K_DO || t->kind == K_AO || t->kind == K_REG) || t->dtype == D_STRING || t->dtype == D_STRUCT) {
        if (!g_herr[0]) snprintf(g_herr, sizeof g_herr, "may not write %s (a %s) — a function writes outputs (DO, AO) and registers", t->name, kind_name(t->kind));
        return;
    }
    if (t->dtype == D_BOOL) {
        t->v.i = 0;
        t->v.b = v != 0.0;
    } else if (t->dtype == D_REAL) t->v.f = (float)v;
    else t->v.i = (int32_t)(v < -2147483648.0 ? -2147483648.0 : v > 2147483647.0 ? 2147483647.0 : v + (v < 0 ? -0.5 : 0.5));
}
void host_set_b(uint16_t tag, int v)
{
    host_set_f(tag, v ? 1.0 : 0.0);
}
uint64_t host_now_ms(void)
{
    return g_hnow / 1000u;
}
void host_alarm(uint16_t tag)
{
    const Tag *t = host_tag(tag);
    if (!t) return;
    if (t->kind != K_ALARM) {
        if (!g_herr[0]) snprintf(g_herr, sizeof g_herr, "alarm(%s): %s is a %s, not an ALARM", t->name, t->name, kind_name(t->kind));
        return;
    }
    const AlarmTagDef *a = t->alarm;
    if (alarm_has(&g_hm->alarms, a->code)) return;
    emit_alarm_full(g_hm, AL_RAISE, a->code, a->text, a->priority, NULL); /* with the tag's reaction, as a WAIT timeout */
    PackState next;
    char r[160];
    if (a->reaction == AR_PAUSE && !pack_command(g_hm->state, PC_HOLD, &next, r, sizeof r)) set_state(g_hm, next, g_hnow);
    if (a->reaction == AR_STOP && !pack_command(g_hm->state, PC_STOP, &next, r, sizeof r)) set_state(g_hm, next, g_hnow);
    if (a->reaction == AR_ABORT && !pack_abort(g_hm->state, &next)) set_state(g_hm, next, g_hnow);
}
const char *host_tag_name(uint16_t tag)
{
    const Tag *t = host_tag(tag);
    return t ? t->name : "?";
}

static StepRes h_call(Machine *m, FlowInst *f, const Step *s, uint64_t now, char *why, size_t cap)
{
    const FuncDef *d = &g_funcs.f[s->func];
    SpmCall c;
    c.first = !f->entered;
    if (c.first) { /* the step begins (also again after Hold / Stop): fresh memory */
        memset(f->fmem, 0, sizeof f->fmem);
        f->entered = 1;
    }
    c.flow = (uint16_t)(f - m->inst);
    c.mem = f->fmem;
    char said[160] = "";
    c.why = said;
    c.why_cap = sizeof said;
    g_hm = m;
    g_hnow = now;
    g_herr[0] = 0;
    SpmRes r = d->fn(&c, &m->prog->args[s->arg_at], s->arg_n);
    g_hm = NULL;
    if (g_herr[0]) {
        snprintf(why, cap, "%s (%s): %s", d->name, d->file, g_herr);
        return R_ERR;
    }
    if (r == SPM_DONE) return R_DONE;
    if (r == SPM_BUSY) return R_BUSY;
    said[sizeof said - 1] = 0;
    snprintf(why, cap, "%s: %s", d->name, said[0] ? said : r == SPM_ERR ? "failed (no reason given)" : "returned an unknown result");
    return R_ERR;
}

static const StepFn STEP_FN[SO__N] = {[SO_START] = h_start, [SO_END] = h_end, [SO_WAIT_DI] = h_wait_di, [SO_SET_DO] = h_set_do,
                                      [SO_MOVE_ABS] = h_move_abs, [SO_DELAY] = h_delay, [SO_IF] = h_if, [SO_CALL] = h_call};

void machine_bind(Machine *m, TagDB *db, Card *card)
{
    m->db = db;
    m->card = card;
    m->n_ax = 0; /* step 39: the axes the machine follows — enabled, not homed, at standstill */
    for (uint16_t i = 0; db && i < db->n && m->n_ax < AXV_MAX; i++)
        if (db->t[i].kind == K_AXIS && db->t[i].io >= 0) {
            AxisRt *a = &m->ax[m->n_ax++];
            memset(a, 0, sizeof *a);
            a->tag = i;
            a->state = AX_STANDSTILL;
        }
}

void machine_start_program(Machine *m, Prog *p, uint64_t now)
{
    m->prog = p;
    flows_fresh(m, now);
    emit_machine(m); /* the link side learns the program too — a studio that connects later must see its CRC */
}

int prog_load_file(const char *path, const TagDB *db, Prog **out, Err *e)
{
    *out = NULL;
    FILE *f = fopen(path, "rb");
    if (!f) return 1;
    fclose(f);
    Arena a;
    if (arena_init(&a, 8u << 20)) return err_set(e, 7, "out of memory");
    char *text = NULL;
    size_t len = 0;
    int rc = 0;
    if (os_read_file(path, &a, &text, &len, e)) rc = 7;
    cJSON *rt = rc ? NULL : cJSON_ParseWithLength(text, len);
    if (!rc && !rt) rc = err_set(e, 7, "%s is not valid JSON", path);
    RtProg meta;
    memset(&meta, 0, sizeof meta); /* MSVC C4701 */
    char code[8] = "";
    Err why = {""};
    if (!rc && (prog_verify(rt, &meta, code, &why) || prog_build(rt, db, &g_funcs, out, code, &why)))
        rc = err_set(e, 7, "%s refused (%s): %s", path, code, why.msg);
    if (!rc) (*out)->meta = meta;
    cJSON_Delete(rt);
    arena_free(&a);
    return rc;
}

void machine_flows(Machine *m, uint64_t now)
{
    if (m->state != PS_EXECUTE || !m->prog) return; /* HELD: paused · STOPPING / STOPPED: halted (the same cycle as the command) */
    for (uint16_t i = 0; i < m->prog->n_flows && m->state == PS_EXECUTE; i++) {
        FlowInst *f = &m->inst[i];
        if (f->state != FS_RUN) continue;
        const FlowDef *fd = &m->prog->flow[i];
        const Step *s = &m->prog->steps[fd->first + f->pc];
        char why[160] = "";
        f->jump = -1;
        StepRes r = STEP_FN[s->op](m, f, s, now, why, sizeof why);
        if (r == R_BUSY) continue;
        if (r == R_ERR) { /* a step that cannot run stops the machine: P1 alarm, abort, the reason in the log */
            f->state = FS_ERR;
            emit_log(m, "flow %s step %u (%s %s): %s", fd->name, f->pc, STEP_OP_NAMES[s->op], s->src, why);
            emit_alarm(m, AL_RAISE, "E9001", NULL);
            PackState next;
            if (!pack_abort(m->state, &next)) set_state(m, next, now);
            continue;
        }
        f->pc = f->jump >= 0 ? (uint16_t)f->jump : s->next;
        f->entered = 0;
        f->t_step = now;
        m->pcs[i] = f->pc;
        emit_step(m, (uint8_t)i, f->pc);
    }
}

void machine_cmd(Machine *m, const Cmd *c, uint64_t now, TagDB *db, Card *card)
{
    char why[160];
    switch ((CmdOp)c->op) {
    case OP_START:
    case OP_HOLD:
    case OP_STOP:
    case OP_RESET: {
        static const PackCmd PC[] = {PC_START, PC_HOLD, PC_STOP, PC_RESET};
        PackState next;
        if (pack_command(m->state, PC[c->op], &next, why, sizeof why)) {
            emit_res(m, c, 0, "STATE", why);
            return;
        }
        set_state(m, next, now);
        emit_res(m, c, 1, NULL, NULL);
        return;
    }
    case OP_MODE:
        if (pack_mode_ok(m->state, why, sizeof why)) {
            emit_res(m, c, 0, "MODE", why);
            return;
        }
        if (m->mode == PM_MAINTENANCE && c->mode != PM_MAINTENANCE) unforce_all(m, c->user, "leaving Maintenance"); /* step 38 */
        if (m->mode == PM_MANUAL && c->mode != PM_MANUAL) motion_halt_manual(m, "leaving Manual");                  /* step 39 */
        m->mode = (PackMode)c->mode;
        emit_machine(m);
        if (m->state == PS_STOPPED) alarm_clear_if(m, "E1202");
        emit_res(m, c, 1, NULL, NULL);
        return;
    case OP_ACK: {
        const AlarmEntry *a = alarm_find(&m->alarms, c->code);
        if (!a) {
            snprintf(why, sizeof why, "no alarm %s in the list", c->code);
            emit_res(m, c, 0, "ALARM", why);
        } else if (a->shelved) { /* step 41 */
            snprintf(why, sizeof why, "%s is shelved — unshelve it first", c->code);
            emit_res(m, c, 0, "ALARM", why);
        } else if (a->acked) {
            snprintf(why, sizeof why, "%s is already acknowledged", c->code);
            emit_res(m, c, 0, "ALARM", why);
        } else {
            emit_alarm(m, AL_ACK, c->code, c->user[0] ? c->user : "unknown user");
            emit_res(m, c, 1, NULL, NULL);
        }
        return;
    }
    case OP_SHELVE:
    case OP_UNSHELVE: { /* step 41 · N07: shelving is time-limited; the RT clock ends it (machine_tick) */
        const AlarmEntry *a = alarm_find(&m->alarms, c->code);
        if (!a) {
            snprintf(why, sizeof why, "no alarm %s in the list", c->code);
            emit_res(m, c, 0, "ALARM", why);
        } else if (c->op == OP_UNSHELVE && !a->shelved) {
            snprintf(why, sizeof why, "%s is not shelved", c->code);
            emit_res(m, c, 0, "ALARM", why);
        } else if (c->op == OP_SHELVE && a->shelved) {
            snprintf(why, sizeof why, "%s is shelved already (by %s)", c->code, a->by);
            emit_res(m, c, 0, "ALARM", why);
        } else if (c->op == OP_SHELVE && (c->value < 1 || c->value > SHELVE_MAX_MIN || c->value != (double)(int)c->value)) {
            snprintf(why, sizeof why, "shelve for 1 … %d whole minutes (%d h at most)", SHELVE_MAX_MIN, SHELVE_MAX_MIN / 60);
            emit_res(m, c, 0, "VALUE", why);
        } else {
            emit_shelf(m, (AlarmAct)(c->op == OP_SHELVE ? AL_SHELVE : AL_UNSHELVE), c->code, c->value, c->user, now);
            emit_res(m, c, 1, NULL, NULL);
        }
        return;
    }
    case OP_ALARM_FLOOD: { /* step 41: n alarms at once on the SimCard — is the screen still readable? */
        if (!m->card || !str_eq(m->card->vt->name, "SimCard")) {
            emit_res(m, c, 0, "SIM_ONLY", "the alarm flood test runs on the SimCard only");
            return;
        }
        if (c->value < 1 || c->value > FLOOD_MAX || c->value != (double)(int)c->value) {
            snprintf(why, sizeof why, "a flood of 1 … %d alarms", FLOOD_MAX);
            emit_res(m, c, 0, "VALUE", why);
            return;
        }
        int n = (int)c->value;
        for (int i = 0; i < n; i++) emit_alarm(m, AL_RAISE, flood_def(i)->code, NULL);
        m->n_flood = (uint8_t)(n > m->n_flood ? n : m->n_flood);
        m->t_flood_clear = now + 60000000u; /* their conditions go after 60 s; the acks stay to be done */
        emit_log(m, "alarm flood test: %d alarms raised by %s", n, c->user[0] ? c->user : "unknown user");
        emit_res(m, c, 1, NULL, NULL);
        return;
    }
    case OP_TRACE_START: { /* step 42 · N08: the channels were checked on the comm side; the flows are known here */
        Trace *tr = m->trace;
        if (!tr || !tr->ring) {
            emit_res(m, c, 0, "BUSY", "this runtime has no trace buffer");
            return;
        }
        uint16_t nf = m->prog ? m->prog->n_flows : 0;
        for (uint8_t i = 0; i < c->nsig; i++)
            if (c->sig[i].kind == TK_STEP && c->sig[i].ref >= nf) {
                if (nf) snprintf(why, sizeof why, "no flow %u in the program (it has %u: 0 … %u)", c->sig[i].ref, nf, nf - 1u);
                else snprintf(why, sizeof why, "no program in the runtime — no steps to trace");
                emit_res(m, c, 0, "VALUE", why);
                return;
            }
        tr->on = 0; /* a new trace: a new number, seq and time from 0 */
        tr->gen++;
        tr->seq = 0;
        tr->t0 = now;
        tr->n = c->nsig;
        memcpy(tr->sig, c->sig, sizeof(TraceSig) * c->nsig);
        tr->on = 1;
        emit_log(m, "trace %u started: %u signal%s by %s", tr->gen, c->nsig, c->nsig == 1 ? "" : "s", c->user[0] ? c->user : "unknown user");
        Ev e;
        memset(&e, 0, sizeof e);
        e.type = EV_RES;
        e.client = c->client;
        e.id = c->id;
        e.ok = 1;
        e.gen = tr->gen;
        evr_push(m->out, &e);
        return;
    }
    case OP_TRACE_STOP: {
        if (m->trace && m->trace->on) {
            m->trace->on = 0;
            emit_log(m, "trace %u stopped after %u cycles", m->trace->gen, m->trace->seq);
        }
        emit_res(m, c, 1, NULL, NULL);
        return;
    }
    case OP_RECIPE_LOAD: { /* step 40 · N06: the values of a released recipe, all in this one cycle */
        Ev e;
        memset(&e, 0, sizeof e);
        e.client = c->client;
        e.id = c->id;
        RecipeSet *rs = c->rs;
        if (m->state != PS_STOPPED && m->state != PS_IDLE && m->state != PS_COMPLETE && m->state != PS_ABORTED) {
            e.type = EV_RES;
            snprintf(e.err, sizeof e.err, "STATE");
            snprintf(e.msg, sizeof e.msg, "a recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now %s)",
                     pack_state_name(m->state));
            e.free_me = rs; /* not taken: the comm side frees it */
            evr_push(m->out, &e);
            return;
        }
        for (uint16_t i = 0; i < rs->n; i++) {
            Tag *t = &db->t[rs->p[i].tag];
            rs->p[i].was = t->v;
            t->v = rs->p[i].v;
        }
        e.type = EV_RES;
        e.ok = 1;
        evr_push(m->out, &e);
        Ev r; /* who loaded what, the values before: the comm side writes recipe_active.json and the audit line */
        memset(&r, 0, sizeof r);
        r.type = EV_RECIPE;
        snprintf(r.code, sizeof r.code, "%s", rs->id);
        r.tag = rs->version;
        snprintf(r.by, sizeof r.by, "%s", rs->by);
        r.free_me = rs;
        evr_push(m->out, &r);
        return;
    }
    case OP_DOWNLOAD: {
        Ev e;
        memset(&e, 0, sizeof e);
        e.type = EV_RES;
        e.client = c->client;
        e.id = c->id;
        if (m->state != PS_STOPPED) {
            snprintf(e.err, sizeof e.err, "STATE");
            snprintf(e.msg, sizeof e.msg, "download only in STOPPED (now %s)", pack_state_name(m->state));
            e.free_me = c->prog; /* not taken: the comm side frees it */
            evr_push(m->out, &e);
            return;
        }
        flows_fresh(m, now); /* the old run ends (its alarms clear) … */
        e.free_me = m->prog;  /* … the old program goes back to be freed */
        m->prog = c->prog;
        flows_fresh(m, now); /* every flow of the new one at its Start */
        e.ok = 1;
        memcpy(e.crc, m->prog->meta.crc, 9);
        evr_push(m->out, &e);
        emit_machine(m); /* everyone sees the new program CRC */
        return;
    }
    case OP_WRITE: {
        if (c->tag < 0 || c->tag >= db->n) {
            snprintf(why, sizeof why, "no tag %d in tags.json", (int)c->tag);
            emit_res(m, c, 0, "UNKNOWN_TAG", why);
            return;
        }
        Tag *t = &db->t[c->tag];
        Value v;
        memset(&v, 0, sizeof v);
        if (t->dtype == D_BOOL)
            v.b = (uint8_t)(c->value != 0);
        else if (t->dtype == D_REAL)
            v.f = (float)c->value;
        else
            v.i = (int32_t)c->value;
        if (t->io >= 0 && (t->kind == K_DI || t->kind == K_AI)) { /* an input: simulated on the SimCard's process image */
            if (!str_eq(card->vt->name, "SimCard")) {
                emit_res(m, c, 0, "SIM_ONLY", "inputs can be written only on the SimCard (force / simulate: step 38)");
                return;
            }
            if (t->kind == K_DI)
                card->di[t->io] = (uint8_t)((v.b ? 1 : 0) ^ ((t->flags & F_INVERT) ? 1 : 0));
            else
                card->ai[t->io] = t->k != 0.0f ? ((float)c->value - t->o) / t->k : 0.0f;
            emit_force(m, FA_SIMULATE, (uint16_t)c->tag, val_num(t, v), val_num(t, t->v), c->user, NULL); /* step 38: audited */
        } else
            t->v = v;
        emit_res(m, c, 1, NULL, NULL);
        return;
    }
    case OP_FORCE:
    case OP_UNFORCE: { /* step 38 · N04: the same rules and words as the studio's shared/io-sim.ts */
        if (c->tag < 0 || c->tag >= db->n) {
            snprintf(why, sizeof why, "no tag %d in tags.json", (int)c->tag);
            emit_res(m, c, 0, "UNKNOWN_TAG", why);
            return;
        }
        Tag *t = &db->t[c->tag];
        if (c->op == OP_UNFORCE) {
            if (!(t->flags & F_FORCED)) {
                snprintf(why, sizeof why, "%s is not forced", t->name);
                emit_res(m, c, 0, "NOT_FORCED", why);
                return;
            }
            t->flags &= (uint16_t)~F_FORCED;
            m->n_forced--;
            emit_force(m, FA_UNFORCE, (uint16_t)c->tag, val_num(t, t->v), val_num(t, t->force), c->user, NULL);
            emit_res(m, c, 1, NULL, NULL);
            return;
        }
        if (!is_io(t)) {
            snprintf(why, sizeof why, "%s is a %s — only DI, DO, AI and AO tags can be forced", t->name, kind_name(t->kind));
            emit_res(m, c, 0, "NOT_IO", why);
            return;
        }
        if (m->mode != PM_MAINTENANCE) {
            snprintf(why, sizeof why, "forcing only in Maintenance mode (now %s)", pack_mode_name(m->mode));
            emit_res(m, c, 0, "MODE", why);
            return;
        }
        int want_bool = t->dtype == D_BOOL;
        if (want_bool != (c->is_bool != 0)) {
            snprintf(why, sizeof why, want_bool ? "%s is BOOL: force it to true or false" : "%s is a number: force it to a number", t->name);
            emit_res(m, c, 0, "VALUE", why);
            return;
        }
        Value v;
        memset(&v, 0, sizeof v);
        if (want_bool) v.b = (uint8_t)(c->value != 0);
        else if (t->dtype == D_REAL) v.f = (float)c->value;
        else v.i = (int32_t)c->value;
        double was = val_num(t, (t->flags & F_FORCED) ? t->force : t->v);
        if (!(t->flags & F_FORCED)) m->n_forced++;
        t->force = v;
        t->flags |= F_FORCED;
        emit_force(m, FA_FORCE, (uint16_t)c->tag, val_num(t, v), was, c->user, NULL);
        emit_res(m, c, 1, NULL, NULL);
        return;
    }
    case OP_UNFORCE_ALL:
        unforce_all(m, c->user, NULL);
        emit_res(m, c, 1, NULL, NULL);
        return;
    default:
        if (motion_cmd(m, c, now)) return; /* step 39 · N05: jog, halt, home, power, reset, move, teach */
        emit_res(m, c, 0, "UNKNOWN_OP", "op not supported");
        return;
    }
}

void machine_tick(Machine *m, uint64_t now)
{
    if (m->acting_until && now >= m->acting_until) set_state(m, pack_settle(m->state), now);
    if (m->card && m->db) motion_tick(m, now); /* step 39: axis states, jog deadman, homing done */
    for (uint16_t i = 0; i < m->alarms.n; i++) /* step 41: a shelf ends by itself */
        if (m->alarms.a[i].shelved && now >= m->alarms.a[i].until) {
            char code[16];
            snprintf(code, sizeof code, "%s", m->alarms.a[i].code);
            emit_shelf(m, AL_UNSHELVE, code, 0, "expired", now);
            break; /* the list moved: the next one in the next cycle */
        }
    if (m->t_flood_clear && now >= m->t_flood_clear) {
        for (int i = 0; i < m->n_flood; i++) alarm_clear_if(m, flood_def(i)->code);
        m->t_flood_clear = 0;
        m->n_flood = 0;
    }
    if (m->t_w0310 && now >= m->t_w0310) {
        m->t_w0310 = 0;
        if (!alarm_has(&m->alarms, "W0310")) {
            emit_alarm(m, AL_RAISE, "W0310", NULL);
            m->t_w0310_clear = now + 10000000ull; /* glue refilled */
        }
    }
    if (m->t_w0310_clear && now >= m->t_w0310_clear) {
        m->t_w0310_clear = 0;
        alarm_clear_if(m, "W0310");
    }
    if (m->t_e1202 && now >= m->t_e1202) {
        m->t_e1202 = 0;
        PackState next;
        if (!m->prog) { /* with a program loaded the sequence is left running (as the mock) */
            emit_alarm(m, AL_RAISE, "E1202", NULL);
            if (!pack_abort(m->state, &next)) set_state(m, next, now); /* P1 → Abort */
        }
    }
}
