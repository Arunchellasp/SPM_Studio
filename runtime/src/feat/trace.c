/*
 * feat — step 42 · N08 Trace (Improved design › N08 'record signals and step changes with a trigger').
 *
 *   studio ── cmd trace_start { tags: [id …], steps: [flow …], cycle: bool, user } ──► comm: trace_check (kinds, count)
 *                                                                                    ──► queue ──► RT: OP_TRACE_START
 *   RT cycle (every cycle, after the outputs): trace_sample → ring ──► pump: binary frames of up to 500 samples
 *
 * Channel order in every sample: the tags as listed, then the steps, then the cycle time. The trigger, the pre-trigger
 * and the record length are the studio's (shared/trace.ts): it gets every cycle, so it triggers on the exact sample.
 * Nothing here allocates or waits on the RT side.
 */
#include <math.h>
#include <string.h>

int trace_check(Cmd *c, const TagDB *db, char err[12], char why[200])
{
    if (c->nsig < 1 || c->nsig > TRACE_SIG) {
        snprintf(err, 12, "VALUE");
        snprintf(why, 200, "trace 1 … %d signals (asked for %u)", TRACE_SIG, c->nsig);
        return 1;
    }
    for (uint8_t i = 0; i < c->nsig; i++) {
        TraceSig *s = &c->sig[i];
        if (s->kind != TK_TAG) continue; /* steps: the RT side knows the program · the cycle time: always there */
        if (s->ref >= db->n) {
            snprintf(err, 12, "UNKNOWN_TAG");
            snprintf(why, 200, "no tag %u in tags.json", s->ref);
            return 1;
        }
        const Tag *t = &db->t[s->ref];
        if (t->kind == K_AXIS) {
            if (t->io < 0) {
                snprintf(err, 12, "NOT_SIGNAL");
                snprintf(why, 200, "%s is not on the card", t->name);
                return 1;
            }
            s->kind = TK_AXIS; /* its position */
            continue;
        }
        int one = (t->kind == K_DI || t->kind == K_DO || t->kind == K_AI || t->kind == K_AO || t->kind == K_REG || t->kind == K_RECIPE) &&
                  (t->dtype == D_BOOL || t->dtype == D_INT || t->dtype == D_DINT || t->dtype == D_REAL);
        if (!one) {
            snprintf(err, 12, "NOT_SIGNAL");
            snprintf(why, 200, "%s is a %s %s — it has no single value to trace", t->name, kind_name(t->kind),
                     t->dtype == D_STRING ? "STRING" : "structure");
            return 1;
        }
    }
    return 0;
}

static float trace_value(const Machine *m, const TraceSig *s, uint32_t dt_us)
{
    switch ((TraceKind)s->kind) {
    case TK_TAG: {
        const Tag *t = &m->db->t[s->ref];
        /* what is real: an input as the program sees it (forced included), an output as the card gets it */
        const Value v = ((t->flags & F_FORCED) && (t->kind == K_DO || t->kind == K_AO)) ? t->force : t->v;
        if (t->dtype == D_BOOL) return v.b ? 1.0f : 0.0f;
        if (t->dtype == D_REAL) return v.f;
        return (float)v.i;
    }
    case TK_AXIS: return m->card ? (float)m->card->ax[m->db->t[s->ref].io].pos : 0.0f;
    case TK_STEP: return m->prog && s->ref < m->prog->n_flows ? (float)m->inst[s->ref].pc : -1.0f;
    case TK_CYCLE: return (float)dt_us;
    }
    return 0.0f;
}

void trace_sample(Machine *m, uint64_t now_us, uint32_t dt_us)
{
    Trace *tr = m->trace;
    if (!tr || !tr->on || !tr->ring) return;
    TraceRing *r = tr->ring;
    uint32_t h = r->head, t = os_atomic_load(&r->tail), seq = tr->seq++;
    if (h - t >= TRACE_RING) { /* the pump is behind: this cycle is lost, and the studio sees the gap in seq */
        os_atomic_store(&r->dropped, r->dropped + 1);
        return;
    }
    TraceSample *s = &r->s[h % TRACE_RING];
    s->gen = tr->gen;
    s->seq = seq;
    s->t = (uint32_t)(now_us - tr->t0);
    s->n = tr->n;
    for (uint8_t i = 0; i < tr->n; i++) s->v[i] = trace_value(m, &tr->sig[i], dt_us);
    os_atomic_store(&r->head, h + 1);
}

int trace_pop(TraceRing *r, TraceSample *s)
{
    uint32_t t = r->tail, h = os_atomic_load(&r->head);
    if (t == h) return 1;
    *s = r->s[t % TRACE_RING];
    os_atomic_store(&r->tail, t + 1);
    return 0;
}

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}
size_t trace_frame(const TraceSample *s, uint32_t count, uint32_t dropped, uint8_t *out, size_t cap)
{
    uint8_t n = count ? s[0].n : 0;
    size_t rec = 8u + 4u * n, size = TRACE_HDR + rec * count;
    if (size > cap) return 0;
    out[0] = 'T';
    out[1] = 'R';
    out[2] = 1; /* version */
    out[3] = n;
    put32(out + 4, count ? s[0].gen : 0);
    put32(out + 8, count);
    put32(out + 12, dropped);
    uint8_t *p = out + TRACE_HDR;
    for (uint32_t k = 0; k < count; k++) {
        put32(p, s[k].seq);
        put32(p + 4, s[k].t);
        for (uint8_t i = 0; i < n; i++) {
            uint32_t bits;
            memcpy(&bits, &s[k].v[i], 4);
            put32(p + 8 + 4u * i, bits);
        }
        p += rec;
    }
    return size;
}
