/*
 * feat — step 39 · N05 Motion: jog, halt, home, enable / disable, reset error, move to a target or a point, teach.
 * (Improved design › N05: "Jog only in Manual mode; hold-to-run; speed limited by axis spec" · PLCopen axis states ·
 *  teaching stores who / when, keeps history and shows Δ before saving · teach is audited.)
 *
 *   studio ──jog every 100 ms while the button is held──► motion_cmd ──► card move toward the soft limit
 *                                                         motion_tick: no jog for 300 ms → halt (the deadman)
 *   studio ──teach──► motion_cmd: the axes' positions → the POINT tag → EV_TEACH ──► comm: points.json, audit, evt teach
 *
 * The rules and their words are the studio's shared/motion-sim.ts (the browser simulator and the mock say the same).
 * RT thread only: no allocation, no waiting.
 */

const char *const AX_STATE_NAMES[AX__N] = {"Disabled", "Standstill", "Homing", "DiscreteMotion", "ContinuousMotion", "Stopping", "ErrorStop"};

AxisRt *motion_axis(Machine *m, int tag)
{
    for (uint8_t i = 0; i < m->n_ax; i++)
        if (m->ax[i].tag == tag) return &m->ax[i];
    return NULL;
}
static int has_limits(const AxisDef *d) { return d->soft_min < d->soft_max; }
static double rnd3(double v) { return (double)(long long)(v * 1000.0 + (v < 0 ? -0.5 : 0.5)) / 1000.0; }

static void halt_axis(Machine *m, AxisRt *a)
{
    const Tag *t = &m->db->t[a->tag];
    if (m->card->ax[t->io].moving) m->card->vt->halt(m->card, t->io);
    a->jog_until = 0;
    a->manual = 0;
    if (a->state == AX_HOMING || a->state == AX_DISCRETE || a->state == AX_CONTINUOUS) a->state = AX_STOPPING;
}
/* a mode change or Start: every manual move stops (the program's own moves are not touched) */
static void motion_halt_manual(Machine *m, const char *why)
{
    for (uint8_t i = 0; i < m->n_ax; i++) {
        AxisRt *a = &m->ax[i];
        if (!a->manual) continue;
        emit_log(m, "%s stopped: %s", m->db->t[a->tag].name, why);
        halt_axis(m, a);
    }
}
/* Abort: a moving axis is stopped hard — PLCopen ErrorStop until Reset error */
static void motion_abort(Machine *m)
{
    for (uint8_t i = 0; i < m->n_ax; i++) {
        AxisRt *a = &m->ax[i];
        const Tag *t = &m->db->t[a->tag];
        if (a->state == AX_DISABLED || !m->card->ax[t->io].moving) continue;
        m->card->vt->halt(m->card, t->io);
        if (a->state == AX_HOMING) a->homed = 0;
        a->state = AX_ERRORSTOP;
        a->jog_until = 0;
        a->manual = 0;
        snprintf(a->err, sizeof a->err, "stopped by Abort while moving");
    }
}

void motion_tick(Machine *m, uint64_t now)
{
    for (uint8_t i = 0; i < m->n_ax; i++) {
        AxisRt *a = &m->ax[i];
        const Tag *t = &m->db->t[a->tag];
        const CardAxis *c = &m->card->ax[t->io];
        if (a->jog_until && now >= a->jog_until) { /* hold-to-run: the button was let go, or the link is gone */
            emit_log(m, "jog of %s stopped: no jog command for %u ms (hold-to-run)", t->name, JOG_DEADMAN_US / 1000u);
            halt_axis(m, a);
        }
        if (a->state == AX_DISABLED || a->state == AX_ERRORSTOP) continue;
        if (c->moving) {
            if (a->state != AX_HOMING && a->state != AX_CONTINUOUS && a->state != AX_STOPPING) a->state = AX_DISCRETE; /* a flow's MOVE_ABS too */
            continue;
        }
        if (a->state == AX_HOMING) {
            a->homed = 1;
            emit_log(m, "%s homed at %g", t->name, c->pos);
        }
        if (a->state == AX_CONTINUOUS && has_limits(t->axis) && (c->pos <= t->axis->soft_min || c->pos >= t->axis->soft_max))
            emit_log(m, "jog of %s stopped at its soft limit %g", t->name, c->pos);
        if (a->state != AX_STANDSTILL) {
            a->state = AX_STANDSTILL;
            a->manual = 0;
            a->jog_until = 0;
        }
    }
}

void motion_publish(const Machine *m, ValueTriple *t)
{
    AxisView *v = t->ax[t->back];
    for (uint8_t i = 0; i < m->n_ax; i++) {
        const AxisRt *a = &m->ax[i];
        const CardAxis *c = &m->card->ax[m->db->t[a->tag].io];
        memset(&v[i], 0, sizeof v[i]); /* the comm side compares views byte by byte */
        v[i].tag = a->tag;
        v[i].state = a->state;
        v[i].homed = a->homed;
        v[i].pos = (float)c->pos;
        v[i].vel = c->moving ? (float)(c->target >= c->pos ? c->vel : -c->vel) : 0.0f;
        v[i].target = (float)c->target;
        memcpy(v[i].err, a->err, sizeof v[i].err);
    }
    t->nax[t->back] = m->n_ax;
}

/* ---------------------------------------------------------------- the commands: the same checks, in the same order, as shared/motion-sim.ts */
static const char *what_of(CmdOp op)
{
    switch (op) {
    case OP_JOG: return "jogging";
    case OP_HOME: return "homing";
    case OP_POWER: return "enable / disable";
    case OP_AXIS_RESET: return "reset error";
    case OP_MOVE:
    case OP_MOVE_POINT: return "moving to a target";
    default: return "teaching";
    }
}
/* the axis can start a move: 0, or the answer has been sent */
static int may_move(Machine *m, const Cmd *c, const AxisRt *a, int need_homed, char *why, size_t cap)
{
    const char *nm = m->db->t[a->tag].name;
    if (a->state == AX_DISABLED) {
        snprintf(why, cap, "%s is disabled — enable it first", nm);
        emit_res(m, c, 0, "DISABLED", why);
        return 1;
    }
    if (a->state == AX_ERRORSTOP) {
        snprintf(why, cap, "%s is in ErrorStop (%s) — reset the error first", nm, a->err);
        emit_res(m, c, 0, "ERROR", why);
        return 1;
    }
    if (a->state == AX_HOMING) {
        snprintf(why, cap, "%s is homing", nm);
        emit_res(m, c, 0, "BUSY", why);
        return 1;
    }
    if (need_homed && !a->homed) {
        snprintf(why, cap, "%s is not homed — home it first", nm);
        emit_res(m, c, 0, "NOT_HOMED", why);
        return 1;
    }
    return 0;
}
static int speed_bad(Machine *m, const Cmd *c, const Tag *t, char *why, size_t cap)
{
    if (c->value > 0 && c->value <= (double)t->axis->vmax) return 0;
    snprintf(why, cap, "speed %g is outside 0 … %g (vmax of %s)", c->value, (double)t->axis->vmax, t->name);
    emit_res(m, c, 0, "SPEED", why);
    return 1;
}
static int outside(const AxisDef *d, double v) { return has_limits(d) && (v < d->soft_min || v > d->soft_max); }

int motion_cmd(Machine *m, const Cmd *c, uint64_t now)
{
    CmdOp op = (CmdOp)c->op;
    if (op < OP_JOG || op > OP_TEACH) return 0;
    char why[160];
    TagDB *db = m->db;
    if (c->tag < 0 || !db || c->tag >= db->n) {
        snprintf(why, sizeof why, "no tag %d in tags.json", (int)c->tag);
        emit_res(m, c, 0, "UNKNOWN_TAG", why);
        return 1;
    }
    Tag *t = &db->t[c->tag];
    int on_point = op == OP_MOVE_POINT || op == OP_TEACH;
    if (on_point && t->kind != K_POINT) {
        snprintf(why, sizeof why, "%s is a %s — not a point", t->name, kind_name(t->kind));
        emit_res(m, c, 0, "NOT_POINT", why);
        return 1;
    }
    AxisRt *a = on_point ? NULL : motion_axis(m, c->tag);
    if (!on_point && !a) {
        if (t->kind == K_AXIS) snprintf(why, sizeof why, "%s is not on the card", t->name);
        else snprintf(why, sizeof why, "%s is a %s — not an axis", t->name, kind_name(t->kind));
        emit_res(m, c, 0, "NOT_AXIS", why);
        return 1;
    }
    if (op == OP_HALT) { /* stopping is always allowed: any mode, any state */
        halt_axis(m, a);
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    }
    if (m->mode != PM_MANUAL) {
        snprintf(why, sizeof why, "%s only in Manual mode (now %s)", what_of(op), pack_mode_name(m->mode));
        emit_res(m, c, 0, "MODE", why);
        return 1;
    }
    if (m->state == PS_EXECUTE) {
        snprintf(why, sizeof why, "the program is running (EXECUTE) — Hold or Stop it first");
        emit_res(m, c, 0, "STATE", why);
        return 1;
    }
    Card *card = m->card;
    switch (op) {
    case OP_POWER:
        if (c->value != 0.0) {
            if (a->state == AX_ERRORSTOP) {
                snprintf(why, sizeof why, "%s is in ErrorStop (%s) — reset the error first", t->name, a->err);
                emit_res(m, c, 0, "ERROR", why);
                return 1;
            }
            if (a->state == AX_DISABLED) a->state = AX_STANDSTILL;
        } else {
            halt_axis(m, a);
            a->state = AX_DISABLED;
        }
        emit_log(m, "%s %s by %s", t->name, c->value != 0.0 ? "enabled" : "disabled", c->user[0] ? c->user : "unknown user");
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    case OP_AXIS_RESET:
        if (a->state != AX_ERRORSTOP) {
            snprintf(why, sizeof why, "%s has no error", t->name);
            emit_res(m, c, 0, "NO_ERROR", why);
            return 1;
        }
        a->state = AX_STANDSTILL;
        a->err[0] = 0;
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    case OP_JOG: {
        if (may_move(m, c, a, 0, why, sizeof why) || speed_bad(m, c, t, why, sizeof why)) return 1;
        const AxisDef *d = t->axis;
        const CardAxis *ca = &card->ax[t->io];
        double pos = ca->pos;
        if (c->arg > 0) { /* a step: one discrete move, from standstill */
            if (a->state != AX_STANDSTILL) {
                snprintf(why, sizeof why, "%s is moving — a step starts from standstill", t->name);
                emit_res(m, c, 0, "BUSY", why);
                return 1;
            }
            double to = rnd3(pos + c->dir * c->arg);
            if (outside(d, to)) {
                snprintf(why, sizeof why, "a step of %g to %g would leave the soft limits of %s (%g … %g)", c->arg, to, t->name, (double)d->soft_min,
                         (double)d->soft_max);
                emit_res(m, c, 0, "LIMIT", why);
                return 1;
            }
            card->vt->move_abs(card, t->io, to, c->value);
            a->state = AX_DISCRETE;
        } else { /* continuous, hold-to-run: toward the soft limit, renewed by every jog command */
            if (a->state == AX_DISCRETE || a->state == AX_STOPPING) {
                snprintf(why, sizeof why, "%s is moving — wait for standstill", t->name);
                emit_res(m, c, 0, "BUSY", why);
                return 1;
            }
            double to = has_limits(d) ? (c->dir > 0 ? (double)d->soft_max : (double)d->soft_min) : pos + c->dir * 1e6;
            if (has_limits(d) && (c->dir > 0 ? pos >= to : pos <= to)) {
                snprintf(why, sizeof why, "%s is at its soft limit %g — jog the other way", t->name, to);
                emit_res(m, c, 0, "LIMIT", why);
                return 1;
            }
            if (a->state != AX_CONTINUOUS || ca->target != to || ca->vel != c->value) card->vt->move_abs(card, t->io, to, c->value);
            a->state = AX_CONTINUOUS;
            a->jog_until = now + JOG_DEADMAN_US;
        }
        a->manual = 1;
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    }
    case OP_HOME: {
        if (may_move(m, c, a, 0, why, sizeof why)) return 1;
        if (a->state != AX_STANDSTILL) {
            snprintf(why, sizeof why, "%s is moving — wait for standstill", t->name);
            emit_res(m, c, 0, "BUSY", why);
            return 1;
        }
        const AxisDef *d = t->axis;
        double pos = card->ax[t->io].pos, to = pos; /* none / index: the SimCard homes where it is */
        if (d->home == AH_NEG_LIMIT) to = has_limits(d) ? (double)d->soft_min : 0.0;
        if (d->home == AH_POS_LIMIT) to = has_limits(d) ? (double)d->soft_max : 0.0;
        card->vt->move_abs(card, t->io, to, (double)d->vmax * 0.2); /* homing speed: 20 % of vmax */
        a->state = AX_HOMING;
        a->homed = 0;
        a->manual = 1;
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    }
    case OP_MOVE: {
        if (may_move(m, c, a, 1, why, sizeof why) || speed_bad(m, c, t, why, sizeof why)) return 1;
        if (a->state != AX_STANDSTILL) {
            snprintf(why, sizeof why, "%s is moving — wait for standstill", t->name);
            emit_res(m, c, 0, "BUSY", why);
            return 1;
        }
        if (outside(t->axis, c->arg)) {
            snprintf(why, sizeof why, "%g is outside the soft limits of %s (%g … %g)", c->arg, t->name, (double)t->axis->soft_min, (double)t->axis->soft_max);
            emit_res(m, c, 0, "LIMIT", why);
            return 1;
        }
        card->vt->move_abs(card, t->io, c->arg, c->value);
        a->state = AX_DISCRETE;
        a->manual = 1;
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    }
    case OP_MOVE_POINT:
    case OP_TEACH: {
        const PointDef *pd = t->point;
        if (op == OP_TEACH && !pd->teach) {
            snprintf(why, sizeof why, "%s cannot be taught (\"teach\": false in tags.json)", t->name);
            emit_res(m, c, 0, "NOT_TEACHABLE", why);
            return 1;
        }
        for (uint8_t q = 0; q < pd->n; q++) { /* every axis of the point first: all or nothing */
            AxisRt *pa = motion_axis(m, pd->axis[q]);
            const Tag *at = &db->t[pd->axis[q]];
            if (!pa) {
                snprintf(why, sizeof why, "%s is not on the card", at->name);
                emit_res(m, c, 0, "NOT_AXIS", why);
                return 1;
            }
            if (may_move(m, c, pa, 1, why, sizeof why)) return 1;
            if (pa->state != AX_STANDSTILL) {
                snprintf(why, sizeof why, op == OP_TEACH ? "%s is moving — teach at standstill" : "%s is moving — wait for standstill", at->name);
                emit_res(m, c, 0, "BUSY", why);
                return 1;
            }
            if (op == OP_MOVE_POINT && speed_bad(m, c, at, why, sizeof why)) return 1;
        }
        if (op == OP_MOVE_POINT) {
            for (uint8_t q = 0; q < pd->n; q++) {
                const Tag *at = &db->t[pd->axis[q]];
                AxisRt *pa = motion_axis(m, pd->axis[q]);
                card->vt->move_abs(card, at->io, (double)pd->val[q], c->value);
                pa->state = AX_DISCRETE;
                pa->manual = 1;
            }
            emit_res(m, c, 1, NULL, NULL);
            return 1;
        }
        Ev e; /* teach: the positions now → the point; the comm side keeps who / when / history and writes points.json */
        memset(&e, 0, sizeof e);
        e.type = EV_TEACH;
        e.tag = c->tag;
        e.pn = pd->n;
        snprintf(e.by, sizeof e.by, "%s", c->user[0] ? c->user : "unknown user");
        for (uint8_t q = 0; q < pd->n; q++) {
            e.pw[q] = pd->val[q];
            e.pv[q] = (float)rnd3(card->ax[db->t[pd->axis[q]].io].pos);
            t->point->val[q] = e.pv[q];
        }
        evr_push(m->out, &e);
        emit_res(m, c, 1, NULL, NULL);
        return 1;
    }
    default: return 0;
    }
}
