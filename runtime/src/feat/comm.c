/*
 * feat — step 36: the studio link (Software implementation › 'Comm thread', 5b step 2 and 6).
 *
 *   studio ──ws://127.0.0.1:7600──► civetweb threads: decode, check the message, answer what needs no machine
 *                                     (ping, malformed or unknown commands, a download that fails its CRC),
 *                                     everything else → command queue ──► RT cycle (machine_cmd)
 *   studio ◄── pump (main thread, every few ms): event ring ◄── RT cycle (answers, machine, alarms)
 *          ◄── state frames at 20 Hz: changed tag values, read from the value triple buffer
 *
 * The same messages as the mock runtime (studio/tools/mock-runtime.mjs, schemas/message.schema.json).
 * The RT thread never waits for the comm side and never touches a socket.
 */
#include <ctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../third_party/civetweb/civetweb.h"

/* ---------------------------------------------------------------- JSON text helpers (comm side: malloc is fine here) */
static int json_esc(Buf *b, const char *s)
{
    int rc = buf_put(b, "\"", 1);
    for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p && !rc; p++) {
        char tmp[8];
        switch (*p) {
        case '"': rc = buf_str(b, "\\\""); break;
        case '\\': rc = buf_str(b, "\\\\"); break;
        case '\b': rc = buf_str(b, "\\b"); break;
        case '\f': rc = buf_str(b, "\\f"); break;
        case '\n': rc = buf_str(b, "\\n"); break;
        case '\r': rc = buf_str(b, "\\r"); break;
        case '\t': rc = buf_str(b, "\\t"); break;
        default:
            if (*p < 0x20) {
                snprintf(tmp, sizeof tmp, "\\u%04x", *p);
                rc = buf_str(b, tmp);
            } else
                rc = buf_put(b, (const char *)p, 1);
        }
    }
    return rc | buf_put(b, "\"", 1);
}
static char *buf_done(Buf *b, int rc)
{
    if (rc) {
        free(b->p);
        return NULL;
    }
    return b->p;
}

/* ---------------------------------------------------------------- decode: one text frame from the studio */
static const char *const OP_NAMES[OP_COUNT] = {"start", "hold", "stop", "reset", "mode", "ack", "download", "write", "force", "unforce", "unforce_all",
                                              "jog", "halt", "home", "power", "axis_reset", "move", "move_point", "teach",
                                              "recipe_load", "shelve", "unshelve", "alarm_flood", "trace_start", "trace_stop"};

static void bad(Msg *m, const char *err, const char *fmt, ...)
{
    m->kind = MSG_BAD_CMD;
    snprintf(m->err, sizeof m->err, "%s", err);
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(m->why, sizeof m->why, fmt, ap);
    va_end(ap);
}
/* String(v) of JavaScript, for the messages that quote a value the studio sent */
static void js_string(const cJSON *v, char *out, size_t cap)
{
    if (!v)
        snprintf(out, cap, "undefined");
    else if (cJSON_IsString(v))
        snprintf(out, cap, "%s", v->valuestring);
    else {
        char *s = cJSON_PrintUnformatted(v);
        snprintf(out, cap, "%s", s ? s : "?");
        if (s) cJSON_free(s);
    }
}

MsgKind msg_decode(const char *text, size_t n, Msg *m)
{
    memset(m, 0, sizeof *m);
    m->cmd.tag = -1;
    cJSON *root = cJSON_ParseWithLength(text, n);
    const cJSON *t = cJSON_IsObject(root) ? cJSON_GetObjectItemCaseSensitive(root, "t") : NULL;
    if (!cJSON_IsString(t)) { /* not JSON, or no "t": ignored (as the mock does) */
        cJSON_Delete(root);
        return m->kind = MSG_IGNORE;
    }
    if (str_eq(t->valuestring, "ping")) {
        cJSON_Delete(root);
        return m->kind = MSG_PING;
    }
    if (!str_eq(t->valuestring, "cmd")) {
        cJSON_Delete(root);
        return m->kind = MSG_IGNORE;
    }
    const cJSON *id = cJSON_GetObjectItemCaseSensitive(root, "id"), *op = cJSON_GetObjectItemCaseSensitive(root, "op");
    m->cmd.id = cJSON_IsNumber(id) ? (int32_t)id->valuedouble : 0;
    js_string(op, m->op, sizeof m->op);
    int k = -1;
    for (int i = 0; cJSON_IsString(op) && i < OP_COUNT; i++)
        if (str_eq(op->valuestring, OP_NAMES[i])) k = i;
    m->kind = MSG_CMD;
    const cJSON *who = cJSON_GetObjectItemCaseSensitive(root, "user"); /* step 38: who asked (audit trail) */
    if (cJSON_IsString(who)) snprintf(m->cmd.user, sizeof m->cmd.user, "%s", who->valuestring);
    if (k < 0) {
        bad(m, "UNKNOWN_OP", "op '%s' not supported", m->op);
    } else {
        m->cmd.op = (uint8_t)k;
        switch ((CmdOp)k) {
        case OP_MODE: {
            const cJSON *mo = cJSON_GetObjectItemCaseSensitive(root, "mode");
            int pm = cJSON_IsString(mo) ? pack_mode_parse(mo->valuestring) : -1;
            char s[64];
            js_string(mo, s, sizeof s);
            if (pm < 0)
                bad(m, "MODE", "unknown mode '%s'", s);
            else
                m->cmd.mode = (uint8_t)pm;
            break;
        }
        case OP_ACK: {
            const cJSON *code = cJSON_GetObjectItemCaseSensitive(root, "code"), *user = cJSON_GetObjectItemCaseSensitive(root, "user");
            js_string(code, m->cmd.code, sizeof m->cmd.code);
            if (cJSON_IsString(user)) snprintf(m->cmd.user, sizeof m->cmd.user, "%s", user->valuestring);
            break;
        }
        case OP_DOWNLOAD:
            m->rt = cJSON_DetachItemFromObjectCaseSensitive(root, "rt");
            break;
        case OP_SHELVE: /* step 41 · N07 */
        case OP_UNSHELVE:
        case OP_ALARM_FLOOD: {
            const cJSON *code = cJSON_GetObjectItemCaseSensitive(root, "code"), *user = cJSON_GetObjectItemCaseSensitive(root, "user");
            const cJSON *num = cJSON_GetObjectItemCaseSensitive(root, k == OP_SHELVE ? "minutes" : "count");
            if (k != OP_ALARM_FLOOD) js_string(code, m->cmd.code, sizeof m->cmd.code);
            if (cJSON_IsString(user)) snprintf(m->cmd.user, sizeof m->cmd.user, "%s", user->valuestring);
            if (k != OP_UNSHELVE) {
                if (!cJSON_IsNumber(num)) {
                    bad(m, "VALUE", "%s must be a number", k == OP_SHELVE ? "minutes" : "count");
                    break;
                }
                m->cmd.value = num->valuedouble;
            }
            break;
        }
        case OP_TRACE_START: { /* step 42: tags (ids), steps (flow numbers), cycle — kinds against tags.json in on_data */
            const cJSON *tags = cJSON_GetObjectItemCaseSensitive(root, "tags"), *steps = cJSON_GetObjectItemCaseSensitive(root, "steps");
            const cJSON *cyc = cJSON_GetObjectItemCaseSensitive(root, "cycle");
            if ((tags && !cJSON_IsArray(tags)) || (steps && !cJSON_IsArray(steps)) || (cyc && !cJSON_IsBool(cyc))) {
                bad(m, "VALUE", "tags and steps must be lists of numbers, cycle true or false");
                break;
            }
            int total = cJSON_GetArraySize(tags) + cJSON_GetArraySize(steps) + (cJSON_IsTrue(cyc) ? 1 : 0);
            if (total < 1 || total > TRACE_SIG) {
                bad(m, "VALUE", "trace 1 … %d signals (asked for %d)", TRACE_SIG, total);
                break;
            }
            const cJSON *x;
            cJSON_ArrayForEach(x, tags)
            {
                char s[64];
                js_string(x, s, sizeof s);
                if (!cJSON_IsNumber(x) || x->valuedouble < 0 || x->valuedouble > 65535 || x->valuedouble != (double)(int32_t)x->valuedouble) {
                    bad(m, "UNKNOWN_TAG", "no tag %s in tags.json", s);
                    break;
                }
                m->cmd.sig[m->cmd.nsig++] = (TraceSig){TK_TAG, (uint16_t)x->valuedouble};
            }
            if (m->kind == MSG_BAD_CMD) break;
            cJSON_ArrayForEach(x, steps)
            {
                if (!cJSON_IsNumber(x) || x->valuedouble < 0 || x->valuedouble >= FLOW_MAX || x->valuedouble != (double)(int32_t)x->valuedouble) {
                    bad(m, "VALUE", "steps are flow numbers 0 … %d", FLOW_MAX - 1);
                    break;
                }
                m->cmd.sig[m->cmd.nsig++] = (TraceSig){TK_STEP, (uint16_t)x->valuedouble};
            }
            if (m->kind == MSG_BAD_CMD) break;
            if (cJSON_IsTrue(cyc)) m->cmd.sig[m->cmd.nsig++] = (TraceSig){TK_CYCLE, 0};
            break;
        }
        case OP_RECIPE_LOAD: { /* step 40: the shape here; names, kinds and limits against tags.json in on_data */
            const cJSON *rid = cJSON_GetObjectItemCaseSensitive(root, "recipe"), *ver = cJSON_GetObjectItemCaseSensitive(root, "version");
            int okid = cJSON_IsString(rid) && rid->valuestring[0] && strlen(rid->valuestring) < sizeof m->cmd.code;
            for (const char *q = okid ? rid->valuestring : ""; okid && *q; q++)
                if (!isalnum((unsigned char)*q) && *q != '-' && *q != '_' && *q != '.') okid = 0;
            if (!okid) {
                bad(m, "VALUE", "recipe must be a name of 1 … 15 letters, digits, - _ or .");
                break;
            }
            if (!cJSON_IsNumber(ver) || ver->valuedouble < 1 || ver->valuedouble != (double)(int32_t)ver->valuedouble) {
                bad(m, "VALUE", "version must be a whole number from 1");
                break;
            }
            m->values = cJSON_DetachItemFromObjectCaseSensitive(root, "values");
            if (!cJSON_IsObject(m->values) || !m->values->child) {
                bad(m, "VALUE", "values must be an object {tag: value} with at least one value");
                break;
            }
            snprintf(m->cmd.code, sizeof m->cmd.code, "%s", rid->valuestring);
            m->cmd.value = ver->valuedouble;
            break;
        }
        case OP_UNFORCE: {
            const cJSON *tag = cJSON_GetObjectItemCaseSensitive(root, "tag");
            char s[64];
            js_string(tag, s, sizeof s);
            if (!cJSON_IsNumber(tag) || tag->valuedouble != (double)(int32_t)tag->valuedouble)
                bad(m, "UNKNOWN_TAG", "no tag %s in tags.json", s);
            else
                m->cmd.tag = (int32_t)tag->valuedouble;
            break;
        }
        case OP_FORCE:
        case OP_WRITE: {
            const cJSON *tag = cJSON_GetObjectItemCaseSensitive(root, "tag"), *v = cJSON_GetObjectItemCaseSensitive(root, "value");
            char s[64];
            js_string(tag, s, sizeof s);
            if (!cJSON_IsNumber(tag) || tag->valuedouble != (double)(int32_t)tag->valuedouble)
                bad(m, "UNKNOWN_TAG", "no tag %s in tags.json", s);
            else if (!cJSON_IsBool(v) && !cJSON_IsNumber(v))
                bad(m, "VALUE", "value must be true, false or a number");
            else {
                m->cmd.tag = (int32_t)tag->valuedouble;
                m->cmd.is_bool = (uint8_t)cJSON_IsBool(v);
                m->cmd.value = cJSON_IsBool(v) ? (cJSON_IsTrue(v) ? 1.0 : 0.0) : v->valuedouble;
            }
            break;
        }
        case OP_JOG: /* step 39 · N05 */
        case OP_HALT:
        case OP_HOME:
        case OP_POWER:
        case OP_AXIS_RESET:
        case OP_MOVE:
        case OP_MOVE_POINT:
        case OP_TEACH: {
            const cJSON *tag = cJSON_GetObjectItemCaseSensitive(root, "tag"), *sp = cJSON_GetObjectItemCaseSensitive(root, "speed");
            char s[64];
            js_string(tag, s, sizeof s);
            if (!cJSON_IsNumber(tag) || tag->valuedouble != (double)(int32_t)tag->valuedouble) {
                bad(m, "UNKNOWN_TAG", "no tag %s in tags.json", s);
                break;
            }
            m->cmd.tag = (int32_t)tag->valuedouble;
            if (k == OP_JOG || k == OP_MOVE || k == OP_MOVE_POINT) {
                if (!cJSON_IsNumber(sp)) {
                    bad(m, "VALUE", "speed must be a number");
                    break;
                }
                m->cmd.value = sp->valuedouble;
            }
            if (k == OP_JOG) {
                const cJSON *dir = cJSON_GetObjectItemCaseSensitive(root, "dir"), *st = cJSON_GetObjectItemCaseSensitive(root, "step");
                if (!cJSON_IsNumber(dir) || (dir->valuedouble != 1.0 && dir->valuedouble != -1.0)) {
                    bad(m, "VALUE", "dir must be -1 or 1");
                    break;
                }
                if (st && (!cJSON_IsNumber(st) || st->valuedouble < 0)) {
                    bad(m, "VALUE", "step must be 0 (continuous) or a distance");
                    break;
                }
                m->cmd.dir = (int8_t)dir->valuedouble;
                m->cmd.arg = st ? st->valuedouble : 0.0;
            }
            if (k == OP_MOVE) {
                const cJSON *to = cJSON_GetObjectItemCaseSensitive(root, "target");
                if (!cJSON_IsNumber(to)) {
                    bad(m, "VALUE", "target must be a number");
                    break;
                }
                m->cmd.arg = to->valuedouble;
            }
            if (k == OP_POWER) {
                const cJSON *on = cJSON_GetObjectItemCaseSensitive(root, "on");
                if (!cJSON_IsBool(on)) {
                    bad(m, "VALUE", "on must be true or false");
                    break;
                }
                m->cmd.value = cJSON_IsTrue(on) ? 1.0 : 0.0;
            }
            break;
        }
        default: break;
        }
    }
    cJSON_Delete(root);
    return m->kind;
}
void msg_free(Msg *m)
{
    cJSON_Delete(m->rt);
    m->rt = NULL;
    cJSON_Delete(m->values);
    m->values = NULL;
}

/* ---------------------------------------------------------------- step 40 · N06 Recipes: the values, the active recipe */
int recipe_parse(const void *values_json, const TagDB *db, RecipeSet *rs, char err[12], char msg[200])
{
    const cJSON *vals = (const cJSON *)values_json;
    rs->n = 0;
    for (const cJSON *v = vals ? vals->child : NULL; v; v = v->next) {
        if (rs->n >= RECIPE_PARAMS) {
            snprintf(err, 12, "VALUE");
            snprintf(msg, 200, "a recipe holds at most %d values", RECIPE_PARAMS);
            return 1;
        }
        int id = tagdb_find(db, v->string);
        if (id < 0) {
            snprintf(err, 12, "UNKNOWN_TAG");
            snprintf(msg, 200, "no tag %s in tags.json", v->string);
            return 1;
        }
        const Tag *t = &db->t[id];
        RecipeParam *p = &rs->p[rs->n];
        memset(p, 0, sizeof *p);
        p->tag = (uint16_t)id;
        if (t->kind != K_RECIPE) {
            snprintf(err, 12, "NOT_RECIPE");
            snprintf(msg, 200, "%s is a %s — a recipe holds RECIPE tags only", t->name, kind_name(t->kind));
            return 1;
        }
        if (t->dtype == D_BOOL) {
            if (!cJSON_IsBool(v)) {
                snprintf(err, 12, "VALUE");
                snprintf(msg, 200, "%s is BOOL: true or false", t->name);
                return 1;
            }
            p->v.b = (uint8_t)cJSON_IsTrue(v);
        } else if (t->dtype == D_INT || t->dtype == D_DINT || t->dtype == D_REAL) {
            if (!cJSON_IsNumber(v)) {
                snprintf(err, 12, "VALUE");
                snprintf(msg, 200, "%s is a number", t->name);
                return 1;
            }
            double x = v->valuedouble;
            if (t->dtype != D_REAL && x != (double)(int32_t)x) {
                snprintf(err, 12, "VALUE");
                snprintf(msg, 200, "%s is %s: a whole number", t->name, t->dtype == D_INT ? "INT" : "DINT");
                return 1;
            }
            if ((t->lim & LIM_LO) && x < t->lo) {
                snprintf(err, 12, "LIMIT");
                snprintf(msg, 200, "%s = %g is below its min %g", t->name, x, t->lo);
                return 1;
            }
            if ((t->lim & LIM_HI) && x > t->hi) {
                snprintf(err, 12, "LIMIT");
                snprintf(msg, 200, "%s = %g is above its max %g", t->name, x, t->hi);
                return 1;
            }
            if (t->dtype == D_REAL) p->v.f = (float)x;
            else p->v.i = (int32_t)x;
        } else {
            snprintf(err, 12, "VALUE");
            snprintf(msg, 200, "%s is %s — not supported in a recipe yet", t->name, t->dtype == D_STRING ? "STRING" : "a structure");
            return 1;
        }
        rs->n++;
    }
    return 0;
}
static void recipe_value(cJSON *o, const Tag *t, Value v)
{
    if (t->dtype == D_BOOL) cJSON_AddBoolToObject(o, t->name, v.b != 0);
    else cJSON_AddNumberToObject(o, t->name, t->dtype == D_REAL ? (double)v.f : (double)v.i);
}
char *msg_recipe(uint64_t ts, const RecipeActive *ra)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"recipe\",\"ts\":%llu,\"active\":", (unsigned long long)ts);
    if (!ra || !ra->set) rc |= buf_str(&b, "null");
    else {
        rc |= buf_str(&b, "{\"recipe\":");
        rc |= json_esc(&b, ra->id);
        rc |= buf_fmt(&b, ",\"version\":%d,\"by\":", (int)ra->version);
        rc |= json_esc(&b, ra->by);
        rc |= buf_str(&b, ",\"at\":");
        rc |= json_esc(&b, ra->at);
        rc |= buf_str(&b, "}");
    }
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
int recipe_active_save(const RecipeActive *ra, const RecipeSet *rs, const TagDB *db, Err *e)
{
    cJSON *root = cJSON_CreateObject(), *vals = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "schema", "spm.recipe-active/1");
    cJSON_AddStringToObject(root, "recipe", ra->id);
    cJSON_AddNumberToObject(root, "version", ra->version);
    cJSON_AddStringToObject(root, "by", ra->by);
    cJSON_AddStringToObject(root, "at", ra->at);
    for (uint16_t i = 0; i < rs->n; i++) recipe_value(vals, &db->t[rs->p[i].tag], rs->p[i].v);
    cJSON_AddItemToObject(root, "values", vals);
    char *text = cJSON_Print(root);
    cJSON_Delete(root);
    if (!text) return err_set(e, 2, "out of memory (recipe_active.json)");
    char tmp[SPM_PATH_MAX + 8];
    snprintf(tmp, sizeof tmp, "%s.tmp", ra->path);
    FILE *fp = fopen(tmp, "wb"); /* beside, then renamed over: never half a file */
    int rc = !fp || fputs(text, fp) < 0 || fputs("\n", fp) < 0;
    if (fp && fclose(fp)) rc = 1;
    cJSON_free(text);
    if (rc || os_replace_file(tmp, ra->path)) return err_set(e, 2, "cannot write %s", ra->path);
    return 0;
}
int recipe_active_load(const char *path, TagDB *db, RecipeActive *ra, Err *e)
{
    memset(ra, 0, sizeof *ra);
    ra->path = path;
    FILE *fp = fopen(path, "rb");
    if (!fp) return 0; /* no recipe loaded yet: the defaults of tags.json */
    fclose(fp);
    Arena a;
    char *text = NULL;
    size_t len = 0;
    if (arena_init(&a, 4u << 20)) return err_set(e, 2, "out of memory (recipe_active.json)");
    if (os_read_file(path, &a, &text, &len, e)) {
        arena_free(&a);
        return 2;
    }
    cJSON *root = cJSON_ParseWithLength(text, len);
    arena_free(&a);
    const cJSON *id = cJSON_GetObjectItemCaseSensitive(root, "recipe"), *ver = cJSON_GetObjectItemCaseSensitive(root, "version"),
                *by = cJSON_GetObjectItemCaseSensitive(root, "by"), *at = cJSON_GetObjectItemCaseSensitive(root, "at"),
                *vals = cJSON_GetObjectItemCaseSensitive(root, "values");
    int rc = 0;
    RecipeSet *rs = (RecipeSet *)calloc(1, sizeof *rs);
    char err[12], msg[200];
    if (!rs) rc = err_set(e, 2, "out of memory (recipe_active.json)");
    else if (!cJSON_IsString(id) || !cJSON_IsNumber(ver) || !cJSON_IsObject(vals))
        rc = err_set(e, 2, "%s: not an active recipe (recipe, version, values missing)", path);
    else if (recipe_parse(vals, db, rs, err, msg)) /* tags.json may have changed since: a value it no longer allows stops the start */
        rc = err_set(e, 2, "%s: %s", path, msg);
    else {
        for (uint16_t i = 0; i < rs->n; i++) db->t[rs->p[i].tag].v = db->t[rs->p[i].tag].prev = rs->p[i].v;
        ra->set = 1;
        snprintf(ra->id, sizeof ra->id, "%s", id->valuestring);
        ra->version = (int32_t)ver->valuedouble;
        snprintf(ra->by, sizeof ra->by, "%s", cJSON_IsString(by) ? by->valuestring : "?");
        snprintf(ra->at, sizeof ra->at, "%s", cJSON_IsString(at) ? at->valuestring : "");
    }
    free(rs);
    cJSON_Delete(root);
    return rc;
}

/* ---------------------------------------------------------------- encode: what the studio receives */
char *msg_pong(const char *version, uint32_t cycle_us, uint32_t cycle_max_us)
{
    Buf b = {0};
    int rc = buf_str(&b, "{\"t\":\"pong\",\"version\":");
    rc |= json_esc(&b, version);
    rc |= buf_fmt(&b, ",\"cycle_us\":%u,\"cycle_max_us\":%u}", cycle_us, cycle_max_us);
    return buf_done(&b, rc);
}
char *msg_res(const Ev *e)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"res\",\"id\":%d,\"ok\":%s", (int)e->id, e->ok ? "true" : "false");
    if (!e->ok) {
        rc |= buf_str(&b, ",\"err\":");
        rc |= json_esc(&b, e->err);
        rc |= buf_str(&b, ",\"msg\":");
        rc |= json_esc(&b, e->msg);
    } else if (e->crc[0]) {
        rc |= buf_str(&b, ",\"crc\":");
        rc |= json_esc(&b, e->crc);
    } else if (e->gen)
        rc |= buf_fmt(&b, ",\"gen\":%u", e->gen); /* step 42: trace_start */
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
char *msg_machine(uint64_t ts, uint8_t state, uint8_t mode, const char *prog)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"machine\",\"ts\":%llu,\"state\":\"%s\",\"mode\":\"%s\",\"prog\":", (unsigned long long)ts,
                     pack_state_name((PackState)state), pack_mode_name((PackMode)mode));
    rc |= prog && prog[0] ? json_esc(&b, prog) : buf_str(&b, "null");
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
static const char *const ACT_NAMES[] = {"raise", "ack", "clear", "shelve", "unshelve"};
char *msg_alarm(uint64_t ts, const Ev *e, const char *time)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ts\":%llu,\"ev\":\"alarm\",\"act\":\"%s\",\"code\":", (unsigned long long)ts, ACT_NAMES[e->act % 5]);
    rc |= json_esc(&b, e->code);
    if (e->act == AL_RAISE) {
        rc |= buf_str(&b, ",\"text\":");
        rc |= json_esc(&b, e->text ? e->text : e->code);
        rc |= buf_fmt(&b, ",\"priority\":%u", e->priority ? e->priority : 3u);
    }
    rc |= buf_str(&b, ",\"time\":");
    rc |= json_esc(&b, time);
    if (e->act == AL_ACK || e->act == AL_SHELVE || e->act == AL_UNSHELVE) {
        rc |= buf_str(&b, ",\"by\":");
        rc |= json_esc(&b, e->by);
    }
    if (e->act == AL_SHELVE) /* step 41: until = wall ms */
        rc |= buf_fmt(&b, ",\"minutes\":%d,\"until\":%llu", (int)e->val, (unsigned long long)(ts + (uint64_t)(e->val * 60000.0)));
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
char *msg_alarms(uint64_t ts, const AlarmList *l)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ts\":%llu,\"ev\":\"alarms\",\"list\":[", (unsigned long long)ts);
    for (uint16_t i = 0; i < l->n; i++) {
        const AlarmEntry *a = &l->a[i];
        rc |= buf_str(&b, i ? ",{\"code\":" : "{\"code\":");
        rc |= json_esc(&b, a->code);
        rc |= buf_str(&b, ",\"text\":");
        rc |= json_esc(&b, a->text ? a->text : a->code);
        rc |= buf_fmt(&b, ",\"priority\":%u,\"time\":", a->priority);
        rc |= json_esc(&b, a->time);
        rc |= buf_fmt(&b, ",\"acked\":%s,\"active\":%s,\"first_out\":%s", a->acked ? "true" : "false", a->active ? "true" : "false",
                      a->first_out ? "true" : "false");
        if (a->since) rc |= buf_fmt(&b, ",\"since\":%llu", (unsigned long long)a->since); /* step 41 */
        if (a->shelved) {
            rc |= buf_str(&b, ",\"shelved\":{\"by\":");
            rc |= json_esc(&b, a->by);
            rc |= buf_fmt(&b, ",\"until\":%llu}", (unsigned long long)a->until);
        }
        rc |= buf_str(&b, "}");
    }
    rc |= buf_str(&b, "]}");
    return buf_done(&b, rc);
}
static int has_value(const Tag *t) { return t->dtype == D_BOOL || t->dtype == D_INT || t->dtype == D_DINT || t->dtype == D_REAL; }
char *msg_step(uint64_t ts, uint8_t flow, uint16_t pc)
{
    Buf b = {0};
    return buf_done(&b, buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"step\",\"ts\":%llu,\"flow\":%u,\"pc\":%u}", (unsigned long long)ts, flow, pc));
}
/* ---------------------------------------------------------------- step 38: N04 I/O — card, forces, audit */
static int put_val(Buf *b, int is_bool, double v) { return is_bool ? buf_str(b, v != 0.0 ? "true" : "false") : buf_fmt(b, "%.7g", v); }
static const char *const FA_NAMES[] = {"force", "unforce", "simulate"};
char *msg_hw(uint64_t ts, const char *card, int sim)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"hw\",\"ts\":%llu,\"card\":", (unsigned long long)ts);
    rc |= json_esc(&b, card);
    rc |= buf_fmt(&b, ",\"sim\":%s}", sim ? "true" : "false");
    return buf_done(&b, rc);
}
static int force_item(Buf *b, const TagDB *db, uint16_t tag, int on, int is_bool, double v, const char *by, const char *time)
{
    int rc = buf_fmt(b, "\"tag\":%u,\"name\":", tag);
    rc |= json_esc(b, db->t[tag].name);
    rc |= buf_str(b, ",\"value\":");
    rc |= on ? put_val(b, is_bool, v) : buf_str(b, "null");
    rc |= buf_str(b, ",\"by\":");
    rc |= json_esc(b, by);
    rc |= buf_str(b, ",\"time\":");
    return rc | json_esc(b, time);
}
char *msg_forces(uint64_t ts, const TagDB *db, const ForceInfo *fi)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"forces\",\"ts\":%llu,\"list\":[", (unsigned long long)ts), first = 1;
    for (uint16_t i = 0; i < db->n && !rc; i++) {
        if (!fi[i].on) continue;
        rc |= buf_str(&b, first ? "{" : ",{");
        first = 0;
        rc |= force_item(&b, db, i, 1, fi[i].is_bool, fi[i].v, fi[i].by, fi[i].time);
        rc |= buf_str(&b, "}");
    }
    rc |= buf_str(&b, "]}");
    return buf_done(&b, rc);
}
char *msg_force(uint64_t ts, const TagDB *db, const Ev *e, const char *time)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"force\",\"ts\":%llu,", (unsigned long long)ts);
    rc |= force_item(&b, db, (uint16_t)e->tag, e->act == FA_FORCE, e->is_bool, e->val, e->by, time);
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
/* step 39: a point's values as {"AX_S1_X":120,"AX_S1_Z":85.5} */
static int point_vals(Buf *b, const TagDB *db, const PointDef *pd, const float *v)
{
    int rc = buf_str(b, "{");
    for (uint8_t q = 0; q < pd->n; q++) {
        rc |= buf_str(b, q ? "," : "");
        rc |= json_esc(b, db->t[pd->axis[q]].name);
        rc |= buf_fmt(b, ":%.7g", (double)v[q]);
    }
    return rc | buf_str(b, "}");
}
static int audit_fields(Buf *b, const char *stamp, const TagDB *db, const Ev *e)
{
    int rc = buf_str(b, "\"time\":");
    rc |= json_esc(b, stamp);
    rc |= buf_str(b, ",\"user\":");
    rc |= json_esc(b, e->by);
    if (e->type == EV_RECIPE && e->free_me) { /* step 40: a recipe load is audited (design N10) */
        const RecipeSet *rs = (const RecipeSet *)e->free_me;
        rc |= buf_str(b, ",\"action\":\"recipe_load\",\"tag\":");
        char what[40];
        snprintf(what, sizeof what, "%s v%d", rs->id, (int)rs->version);
        rc |= json_esc(b, what);
        rc |= buf_str(b, ",\"kind\":\"RECIPE\",\"value\":{");
        for (uint16_t i = 0; i < rs->n; i++) {
            const Tag *pt = &db->t[rs->p[i].tag];
            rc |= buf_str(b, i ? "," : "");
            rc |= json_esc(b, pt->name);
            rc |= pt->dtype == D_BOOL ? buf_str(b, rs->p[i].v.b ? ":true" : ":false") : buf_fmt(b, ":%.7g", val_num(pt, rs->p[i].v));
        }
        rc |= buf_str(b, "},\"was\":{");
        for (uint16_t i = 0; i < rs->n; i++) {
            const Tag *pt = &db->t[rs->p[i].tag];
            rc |= buf_str(b, i ? "," : "");
            rc |= json_esc(b, pt->name);
            rc |= pt->dtype == D_BOOL ? buf_str(b, rs->p[i].was.b ? ":true" : ":false") : buf_fmt(b, ":%.7g", val_num(pt, rs->p[i].was));
        }
        return rc | buf_str(b, "}");
    }
    const Tag *t = &db->t[e->tag];
    if (e->type == EV_TEACH) { /* step 39: teach is audited (design N10) */
        rc |= buf_str(b, ",\"action\":\"teach\",\"tag\":");
        rc |= json_esc(b, t->name);
        rc |= buf_str(b, ",\"kind\":\"POINT\",\"value\":");
        rc |= point_vals(b, db, t->point, e->pv);
        rc |= buf_str(b, ",\"was\":");
        return rc | point_vals(b, db, t->point, e->pw);
    }
    rc |= buf_fmt(b, ",\"action\":\"%s\",\"tag\":", FA_NAMES[e->act % 3]);
    rc |= json_esc(b, t->name);
    rc |= buf_fmt(b, ",\"kind\":\"%s\",\"value\":", kind_name(t->kind));
    rc |= put_val(b, e->is_bool, e->val);
    rc |= buf_str(b, ",\"was\":");
    rc |= put_val(b, e->is_bool, e->was);
    if (e->msg[0]) {
        rc |= buf_str(b, ",\"why\":");
        rc |= json_esc(b, e->msg);
    }
    return rc;
}
char *audit_line(const char *stamp, const TagDB *db, const Ev *e)
{
    Buf b = {0};
    int rc = buf_str(&b, "{");
    rc |= audit_fields(&b, stamp, db, e);
    rc |= buf_str(&b, "}\n");
    return buf_done(&b, rc);
}
char *msg_audit(uint64_t ts, const char *stamp, const TagDB *db, const Ev *e)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"audit\",\"ts\":%llu,", (unsigned long long)ts);
    rc |= audit_fields(&b, stamp, db, e);
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
/* ---------------------------------------------------------------- step 39: N05 Motion — axes, points, teach, points.json */
char *msg_axes(uint64_t ts, const TagDB *db, const AxisView *a, uint8_t n)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"axes\",\"ts\":%llu,\"list\":[", (unsigned long long)ts);
    for (uint8_t i = 0; i < n && !rc; i++) {
        const Tag *t = &db->t[a[i].tag];
        rc |= buf_fmt(&b, "%s{\"tag\":%u,\"name\":", i ? "," : "", a[i].tag);
        rc |= json_esc(&b, t->name);
        rc |= buf_fmt(&b, ",\"state\":\"%s\",\"pos\":%.3f,\"vel\":%.3f,\"target\":%.3f,\"homed\":%s,\"vmax\":%.7g,\"soft_min\":%.7g,\"soft_max\":%.7g,\"err\":",
                      AX_STATE_NAMES[a[i].state % AX__N], (double)a[i].pos, (double)a[i].vel, (double)a[i].target, a[i].homed ? "true" : "false",
                      (double)t->axis->vmax, (double)t->axis->soft_min, (double)t->axis->soft_max);
        rc |= json_esc(&b, a[i].err);
        rc |= buf_str(&b, "}");
    }
    rc |= buf_str(&b, "]}");
    return buf_done(&b, rc);
}
static int point_item(Buf *b, const TagDB *db, const PointBook *pb, uint16_t tag)
{
    const Tag *t = &db->t[tag];
    const PointInfo *pi = &pb->p[tag];
    int rc = buf_fmt(b, "{\"tag\":%u,\"name\":", tag);
    rc |= json_esc(b, t->name);
    rc |= buf_str(b, ",\"values\":");
    rc |= point_vals(b, db, t->point, t->point->val);
    rc |= buf_fmt(b, ",\"teach\":%s,\"by\":", t->point->teach ? "true" : "false");
    rc |= pi->taught ? json_esc(b, pi->by) : buf_str(b, "null");
    rc |= buf_str(b, ",\"at\":");
    rc |= pi->taught ? json_esc(b, pi->at) : buf_str(b, "null");
    rc |= buf_str(b, ",\"history\":[");
    for (uint8_t h = 0; h < pi->nh; h++) {
        rc |= buf_str(b, h ? ",{\"values\":" : "{\"values\":");
        rc |= point_vals(b, db, t->point, pi->h[h].v);
        rc |= buf_str(b, ",\"by\":");
        rc |= json_esc(b, pi->h[h].by);
        rc |= buf_str(b, ",\"at\":");
        rc |= json_esc(b, pi->h[h].at);
        rc |= buf_str(b, "}");
    }
    return rc | buf_str(b, "]}");
}
char *msg_points(uint64_t ts, const TagDB *db, const PointBook *pb)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"points\",\"ts\":%llu,\"list\":[", (unsigned long long)ts), first = 1;
    for (uint16_t i = 0; i < db->n && !rc; i++) {
        if (db->t[i].kind != K_POINT || !db->t[i].point) continue;
        rc |= buf_str(&b, first ? "" : ",");
        first = 0;
        rc |= point_item(&b, db, pb, i);
    }
    rc |= buf_str(&b, "]}");
    return buf_done(&b, rc);
}
char *msg_teach(uint64_t ts, const TagDB *db, const PointBook *pb, uint16_t tag)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"evt\",\"ev\":\"teach\",\"ts\":%llu,\"point\":", (unsigned long long)ts);
    rc |= point_item(&b, db, pb, tag);
    rc |= buf_str(&b, "}");
    return buf_done(&b, rc);
}
void points_teach(PointBook *pb, const TagDB *db, const Ev *e, const char *stamp)
{
    if (!pb || !pb->p || e->tag < 0 || e->tag >= db->n) return;
    PointInfo *pi = &pb->p[e->tag];
    memmove(&pi->h[1], &pi->h[0], sizeof(PointHist) * (POINT_HIST - 1)); /* the values before, newest first */
    memset(&pi->h[0], 0, sizeof pi->h[0]);
    memcpy(pi->h[0].v, e->pw, sizeof e->pw);
    snprintf(pi->h[0].by, sizeof pi->h[0].by, "%s", pi->taught ? pi->by : "tags.json");
    snprintf(pi->h[0].at, sizeof pi->h[0].at, "%s", pi->taught ? pi->at : "");
    if (pi->nh < POINT_HIST) pi->nh++;
    pi->taught = 1;
    snprintf(pi->by, sizeof pi->by, "%s", e->by);
    snprintf(pi->at, sizeof pi->at, "%s", stamp);
}
static cJSON *vals_json(const TagDB *db, const PointDef *pd, const float *v)
{
    cJSON *o = cJSON_CreateObject();
    for (uint8_t q = 0; o && q < pd->n; q++) cJSON_AddNumberToObject(o, db->t[pd->axis[q]].name, rnd3((double)v[q]));
    return o;
}
int points_save(const PointBook *pb, const TagDB *db, Err *e)
{
    cJSON *root = cJSON_CreateObject(), *pts = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "schema", "spm.points/1");
    cJSON_AddItemToObject(root, "points", pts);
    for (uint16_t i = 0; i < db->n; i++) {
        const PointInfo *pi = &pb->p[i];
        if (db->t[i].kind != K_POINT || !pi->taught) continue;
        const PointDef *pd = db->t[i].point;
        cJSON *p = cJSON_CreateObject(), *h = cJSON_CreateArray();
        cJSON_AddItemToObject(p, "values", vals_json(db, pd, pd->val));
        cJSON_AddStringToObject(p, "by", pi->by);
        cJSON_AddStringToObject(p, "at", pi->at);
        for (uint8_t k = 0; k < pi->nh; k++) {
            cJSON *o = cJSON_CreateObject();
            cJSON_AddItemToObject(o, "values", vals_json(db, pd, pi->h[k].v));
            cJSON_AddStringToObject(o, "by", pi->h[k].by);
            cJSON_AddStringToObject(o, "at", pi->h[k].at);
            cJSON_AddItemToArray(h, o);
        }
        cJSON_AddItemToObject(p, "history", h);
        cJSON_AddItemToObject(pts, db->t[i].name, p);
    }
    char *text = cJSON_Print(root);
    cJSON_Delete(root);
    if (!text) return err_set(e, 2, "out of memory (points.json)");
    char tmp[SPM_PATH_MAX + 8];
    snprintf(tmp, sizeof tmp, "%s.tmp", pb->path);
    FILE *fp = fopen(tmp, "wb"); /* write beside, then replace: a crash never leaves half a file */
    int rc = !fp || fputs(text, fp) < 0 || fputs("\n", fp) < 0;
    if (fp && fclose(fp)) rc = 1;
    cJSON_free(text);
    if (rc || os_replace_file(tmp, pb->path)) return err_set(e, 2, "cannot write %s", pb->path);
    return 0;
}
int points_load(const char *path, TagDB *db, PointBook *pb, Err *e)
{
    memset(pb, 0, sizeof *pb);
    pb->path = path;
    pb->n = db->n;
    if (!(pb->p = (PointInfo *)calloc(db->n ? db->n : 1u, sizeof(PointInfo)))) return err_set(e, 2, "out of memory (points)");
    FILE *fp = fopen(path, "rb");
    if (!fp) return 0; /* nothing taught yet: the values of tags.json */
    fclose(fp);
    Arena a;
    char *text = NULL;
    size_t len = 0;
    if (arena_init(&a, 4u << 20)) return err_set(e, 2, "out of memory (points.json)");
    if (os_read_file(path, &a, &text, &len, e)) {
        arena_free(&a);
        return 2;
    }
    cJSON *root = cJSON_ParseWithLength(text, len);
    arena_free(&a);
    const cJSON *pts = cJSON_GetObjectItemCaseSensitive(root, "points");
    int rc = 0;
    if (!cJSON_IsObject(root) || !cJSON_IsObject(pts)) rc = err_set(e, 2, "%s: not a points file (\"points\": { … } missing)", path);
    for (const cJSON *p = pts ? pts->child : NULL; !rc && p; p = p->next) {
        int id = tagdb_find(db, p->string);
        if (id < 0 || db->t[id].kind != K_POINT) {
            rc = err_set(e, 2, "%s: \"%s\" is not a POINT in tags.json", path, p->string);
            break;
        }
        PointDef *pd = db->t[id].point;
        PointInfo *pi = &pb->p[id];
        const cJSON *vals = cJSON_GetObjectItemCaseSensitive(p, "values"), *by = cJSON_GetObjectItemCaseSensitive(p, "by"),
                    *at = cJSON_GetObjectItemCaseSensitive(p, "at"), *hist = cJSON_GetObjectItemCaseSensitive(p, "history");
        float v[POINT_AXES];
        for (uint8_t q = 0; !rc && q < pd->n; q++) {
            const Tag *ax = &db->t[pd->axis[q]];
            const cJSON *x = cJSON_GetObjectItemCaseSensitive(vals, ax->name);
            if (!cJSON_IsNumber(x)) rc = err_set(e, 2, "%s: %s has no value for %s", path, p->string, ax->name);
            else if (ax->axis->soft_min < ax->axis->soft_max && (x->valuedouble < ax->axis->soft_min || x->valuedouble > ax->axis->soft_max))
                rc = err_set(e, 2, "%s: %s = %g is outside the soft limits of %s (%g … %g)", path, p->string, x->valuedouble, ax->name,
                             (double)ax->axis->soft_min, (double)ax->axis->soft_max);
            else v[q] = (float)x->valuedouble;
        }
        if (rc) break;
        memcpy(pd->val, v, sizeof(float) * pd->n);
        pi->taught = 1;
        snprintf(pi->by, sizeof pi->by, "%s", cJSON_IsString(by) ? by->valuestring : "?");
        snprintf(pi->at, sizeof pi->at, "%s", cJSON_IsString(at) ? at->valuestring : "");
        for (const cJSON *h = cJSON_IsArray(hist) ? hist->child : NULL; h && pi->nh < POINT_HIST; h = h->next) {
            PointHist *ph = &pi->h[pi->nh++];
            const cJSON *hv = cJSON_GetObjectItemCaseSensitive(h, "values"), *hb = cJSON_GetObjectItemCaseSensitive(h, "by"),
                        *ha = cJSON_GetObjectItemCaseSensitive(h, "at");
            for (uint8_t q = 0; q < pd->n; q++) {
                const cJSON *x = cJSON_GetObjectItemCaseSensitive(hv, db->t[pd->axis[q]].name);
                ph->v[q] = cJSON_IsNumber(x) ? (float)x->valuedouble : 0.0f;
            }
            snprintf(ph->by, sizeof ph->by, "%s", cJSON_IsString(hb) ? hb->valuestring : "?");
            snprintf(ph->at, sizeof ph->at, "%s", cJSON_IsString(ha) ? ha->valuestring : "");
        }
    }
    cJSON_Delete(root);
    return rc;
}

char *msg_state(uint32_t seq, const TagDB *db, const Value *v, const Value *prev, const uint16_t *pc, uint8_t nf)
{
    Buf b = {0};
    int rc = buf_fmt(&b, "{\"t\":\"state\",\"seq\":%u,\"v\":{", seq), first = 1;
    for (uint16_t i = 0; i < db->n && !rc; i++) {
        const Tag *t = &db->t[i];
        if (!has_value(t) || (prev && !memcmp(&v[i], &prev[i], sizeof v[i]))) continue;
        rc |= buf_fmt(&b, first ? "\"%u\":" : ",\"%u\":", i);
        first = 0;
        if (t->dtype == D_BOOL)
            rc |= buf_str(&b, v[i].b ? "true" : "false");
        else if (t->dtype == D_REAL)
            rc |= buf_fmt(&b, "%.7g", (double)v[i].f);
        else
            rc |= buf_fmt(&b, "%d", (int)v[i].i);
    }
    rc |= buf_str(&b, "},\"pc\":{"); /* step 37: the step of every flow (by flow id) */
    for (uint8_t i = 0; i < nf && !rc; i++) rc |= buf_fmt(&b, i ? ",\"%u\":%u" : "\"%u\":%u", i, pc[i]);
    rc |= buf_str(&b, "}}");
    return buf_done(&b, rc);
}

/* ---------------------------------------------------------------- the server */
#define CLIENT_MAX 8
typedef struct Client {
    struct mg_connection *conn;
    uint32_t id;
} Client;
struct Comm {
    CommConf c;
    struct mg_context *ctx;
    OsMutex lock; /* clients, the mirror, sending, the command queue's producer side */
    Client cl[CLIENT_MAX];
    uint32_t next_id, n_cl;
    /* what the studio was last told — a new connection gets this first */
    uint8_t state, mode;
    char prog[9];
    AlarmList alarms;
    Value *last; /* tag values in the last state frame */
    uint16_t last_pc[FLOW_MAX];
    uint8_t last_nf;
    uint32_t seq;
    uint64_t next_state_us;
    /* step events: at most one per flow every STEP_EV_US — the newest step wins (state frames carry it anyway) */
    ForceInfo *forces; /* step 38: what is forced (sent to a new connection; the runtime's own list is the tags' F_FORCED) */
    AxisView last_ax[AXV_MAX]; /* step 39: the axes in the last evt axes */
    uint8_t last_nax;
    int32_t step_pending[FLOW_MAX]; /* -1 = nothing to send */
    uint64_t step_sent_us[FLOW_MAX];
    /* step 42 · N08: the trace samples go out in binary frames of up to 500, at least every 20 ms */
    TraceSample *tbuf;
    uint8_t *tframe;
    uint64_t trace_sent_us;
    char operator_[48]; /* step 43: who started the machine last — kept with each part (under lock) */
};
#define TRACE_SEND_US 20000u
#define STEP_EV_US 20000u

static void send_conn(struct mg_connection *conn, char *text) /* frees text */
{
    if (!text) return;
    mg_websocket_write(conn, MG_WEBSOCKET_OPCODE_TEXT, text, strlen(text));
    free(text);
}
static void broadcast(Comm *c, char *text) /* under c->lock; frees text */
{
    if (!text) return;
    for (int i = 0; i < CLIENT_MAX; i++)
        if (c->cl[i].conn) mg_websocket_write(c->cl[i].conn, MG_WEBSOCKET_OPCODE_TEXT, text, strlen(text));
    free(text);
}
static Client *client_of(Comm *c, const struct mg_connection *conn)
{
    for (int i = 0; i < CLIENT_MAX; i++)
        if (c->cl[i].conn == conn) return &c->cl[i];
    return NULL;
}

static int on_connect(const struct mg_connection *conn, void *user)
{
    Comm *c = (Comm *)user;
    (void)conn;
    os_mutex_lock(&c->lock);
    int full = c->n_cl >= CLIENT_MAX;
    os_mutex_unlock(&c->lock);
    if (full) c->c.log("link: refused a connection (already %d clients)", CLIENT_MAX);
    return full; /* 0 = accept */
}
static void on_ready(struct mg_connection *conn, void *user)
{
    Comm *c = (Comm *)user;
    os_mutex_lock(&c->lock);
    for (int i = 0; i < CLIENT_MAX; i++)
        if (!c->cl[i].conn) {
            c->cl[i].conn = conn;
            c->cl[i].id = ++c->next_id;
            c->n_cl++;
            break;
        }
    uint64_t ts = os_wall_ms();
    send_conn(conn, msg_state(++c->seq, c->c.db, c->last, NULL, c->last_pc, c->last_nf)); /* as the mock: state, machine, alarms */
    send_conn(conn, msg_machine(ts, c->state, c->mode, c->prog));
    send_conn(conn, msg_alarms(ts, &c->alarms));
    send_conn(conn, msg_hw(ts, c->c.card ? c->c.card : "?", c->c.sim)); /* step 38: N04's card tree and Simulate */
    send_conn(conn, msg_forces(ts, c->c.db, c->forces));
    if (c->last_nax) send_conn(conn, msg_axes(ts, c->c.db, c->last_ax, c->last_nax)); /* step 39: N05 (a card with axes) */
    if (c->c.points) send_conn(conn, msg_points(ts, c->c.db, c->c.points));
    if (c->c.recipe) send_conn(conn, msg_recipe(ts, c->c.recipe)); /* step 40: N06 */
    uint32_t n = c->n_cl;
    os_mutex_unlock(&c->lock);
    c->c.log("link: studio connected (%u connected)", n);
}
static void on_close(const struct mg_connection *conn, void *user)
{
    Comm *c = (Comm *)user;
    os_mutex_lock(&c->lock);
    Client *k = client_of(c, conn);
    if (k) {
        k->conn = NULL;
        c->n_cl--;
    }
    uint32_t n = c->n_cl;
    if (!n && c->c.trace) { /* step 42: nobody to send a trace to — the RT cycle stops sampling */
        Cmd stop;
        memset(&stop, 0, sizeof stop);
        stop.op = OP_TRACE_STOP;
        stop.tag = -1;
        cmdq_push(c->c.cmdq, &stop);
    }
    os_mutex_unlock(&c->lock);
    c->c.log("link: studio disconnected (%u connected)", n);
}
static void answer(Comm *c, struct mg_connection *conn, int32_t id, const char *err, const char *why)
{
    Ev e;
    memset(&e, 0, sizeof e);
    e.id = id;
    snprintf(e.err, sizeof e.err, "%s", err);
    snprintf(e.msg, sizeof e.msg, "%s", why);
    os_mutex_lock(&c->lock);
    send_conn(conn, msg_res(&e));
    os_mutex_unlock(&c->lock);
}
static int on_data(struct mg_connection *conn, int bits, char *data, size_t len, void *user)
{
    Comm *c = (Comm *)user;
    int opcode = bits & 0x0f;
    if (opcode == MG_WEBSOCKET_OPCODE_CONNECTION_CLOSE) return 0;
    if (opcode != MG_WEBSOCKET_OPCODE_TEXT) return 1;
    Msg m;
    switch (msg_decode(data, len, &m)) {
    case MSG_PING: {
        char *p = msg_pong(c->c.version, c->c.cycle_us, os_atomic_load(c->c.cycle_max_us));
        os_mutex_lock(&c->lock);
        send_conn(conn, p);
        os_mutex_unlock(&c->lock);
        break;
    }
    case MSG_BAD_CMD: answer(c, conn, m.cmd.id, m.err, m.why); break;
    case MSG_CMD: {
        if (m.cmd.op == OP_DOWNLOAD) { /* the heavy part (parse, CRC, step table) here, not in the RT cycle */
            RtProg p;
            char code[8];
            Err e = {""};
            if (prog_verify(m.rt, &p, code, &e) || prog_build(m.rt, c->c.db, &g_funcs, &m.cmd.prog, code, &e)) {
                c->c.log("download refused: %s %s", code, e.msg);
                answer(c, conn, m.cmd.id, code, e.msg);
                break;
            }
            m.cmd.prog->meta = p;
            c->c.log("download: program %s, %u flow%s, %u step%s (tags_crc %s)", p.crc, p.n_flows, p.n_flows == 1 ? "" : "s", p.n_steps,
                     p.n_steps == 1 ? "" : "s", p.tags_crc);
        }
        if (m.cmd.op == OP_RECIPE_LOAD) { /* step 40: names → ids, kinds, types and limits here; the RT cycle only writes */
            char err[12], why[200];
            RecipeSet *rs = (RecipeSet *)calloc(1, sizeof *rs);
            if (!rs || recipe_parse(m.values, c->c.db, rs, err, why)) {
                if (!rs) {
                    snprintf(err, sizeof err, "BUSY");
                    snprintf(why, sizeof why, "out of memory");
                }
                c->c.log("recipe %s v%d refused: %s %s", m.cmd.code, (int)m.cmd.value, err, why);
                answer(c, conn, m.cmd.id, err, why);
                free(rs);
                break;
            }
            snprintf(rs->id, sizeof rs->id, "%s", m.cmd.code);
            rs->version = (int32_t)m.cmd.value;
            snprintf(rs->by, sizeof rs->by, "%s", m.cmd.user[0] ? m.cmd.user : "unknown user");
            m.cmd.rs = rs;
        }
        if (m.cmd.op == OP_TRACE_START) { /* step 42: the tags' kinds here; the RT cycle only starts sampling */
            char err[12], why[200];
            if (trace_check(&m.cmd, c->c.db, err, why)) {
                c->c.log("trace refused: %s %s", err, why);
                answer(c, conn, m.cmd.id, err, why);
                break;
            }
        }
        os_mutex_lock(&c->lock);
        Client *k = client_of(c, conn);
        m.cmd.client = k ? k->id : 0;
        if (m.cmd.op == OP_START && m.cmd.user[0]) snprintf(c->operator_, sizeof c->operator_, "%s", m.cmd.user); /* step 43 */
        int full = cmdq_push(c->c.cmdq, &m.cmd);
        os_mutex_unlock(&c->lock);
        if (full) {
            free(m.cmd.prog);
            free(m.cmd.rs);
            answer(c, conn, m.cmd.id, "BUSY", "command queue full");
        } else if (m.cmd.op == OP_RECIPE_LOAD) {
            c->c.log("cmd recipe_load %s v%d (%u value%s) by %s", m.cmd.code, (int)m.cmd.value, m.cmd.rs->n, m.cmd.rs->n == 1 ? "" : "s",
                     m.cmd.rs->by);
        } else if (m.cmd.op == OP_TRACE_START || m.cmd.op == OP_TRACE_STOP) { /* step 42: the RT side logs what it did */
        } else if (m.cmd.op >= OP_JOG && m.cmd.op != OP_JOG) { /* step 39: a jog comes every 100 ms while held — not logged */
            const char *nm = m.cmd.tag >= 0 && m.cmd.tag < c->c.db->n ? c->c.db->t[m.cmd.tag].name : "?";
            c->c.log("cmd %s %s%s%s", OP_NAMES[m.cmd.op], nm, m.cmd.user[0] ? " by " : "", m.cmd.user);
        } else if (m.cmd.op != OP_JOG && m.cmd.op != OP_DOWNLOAD && m.cmd.op != OP_FORCE && m.cmd.op != OP_UNFORCE && m.cmd.op != OP_WRITE) /* step 38: those log their result */
            c->c.log("cmd %s%s%s", OP_NAMES[m.cmd.op], m.cmd.op == OP_ACK ? " " : "", m.cmd.op == OP_ACK ? m.cmd.code : "");
        break;
    }
    default: break;
    }
    msg_free(&m);
    return 1;
}

Comm *comm_start(const CommConf *conf, Err *e)
{
    Comm *c = (Comm *)calloc(1, sizeof *c);
    if (!c) {
        err_set(e, 1, "out of memory");
        return NULL;
    }
    c->c = *conf;
    c->state = PS_STOPPED;
    c->mode = PM_AUTO;
    c->last = (Value *)calloc(conf->db->n ? conf->db->n : 1u, sizeof(Value));
    c->forces = (ForceInfo *)calloc(conf->db->n ? conf->db->n : 1u, sizeof(ForceInfo));
    if (!c->last || !c->forces || os_mutex_init(&c->lock)) {
        free(c->forces);
        free(c->last);
        free(c);
        err_set(e, 1, "out of memory");
        return NULL;
    }
    if (conf->trace) { /* step 42 */
        c->tbuf = (TraceSample *)calloc(TRACE_FRAME_MAX, sizeof(TraceSample));
        c->tframe = (uint8_t *)malloc(TRACE_HDR + (size_t)TRACE_FRAME_MAX * (8u + 4u * TRACE_SIG));
        if (!c->tbuf || !c->tframe) {
            free(c->tbuf);
            free(c->tframe);
            free(c->forces);
            free(c->last);
            free(c);
            err_set(e, 1, "out of memory");
            return NULL;
        }
    }
    memcpy(c->last, vtri_read(conf->values), sizeof(Value) * conf->db->n);
    const AxisView *av = vtri_axes(conf->values, &c->last_nax); /* step 39 */
    memcpy(c->last_ax, av, sizeof(AxisView) * c->last_nax);
    for (int i = 0; i < FLOW_MAX; i++) c->step_pending[i] = -1;
    char port[32];
    snprintf(port, sizeof port, "127.0.0.1:%u", conf->port); /* only this PC (design: remote access later, with a token) */
    const char *opts[] = {"listening_ports", port, "num_threads", "16", "websocket_timeout_ms", "3600000", "enable_websocket_ping_pong", "no",
                          "tcp_nodelay", "1", NULL}; /* small frames go out at once (Nagle + delayed ACK: ~40 ms per answer) */
    struct mg_callbacks cb;
    memset(&cb, 0, sizeof cb);
    mg_init_library(0);
    struct mg_init_data init = {&cb, c, opts};
    struct mg_error_data err;
    char text[256] = "";
    memset(&err, 0, sizeof err);
    err.text = text;
    err.text_buffer_size = sizeof text;
    c->ctx = mg_start2(&init, &err);
    if (!c->ctx) {
        err_set(e, 6, "WebSocket server: cannot listen on %s (%s) — is another runtime or the mock running?", port, text[0] ? text : "unknown");
        os_mutex_free(&c->lock);
        free(c->forces);
        free(c->last);
        free(c);
        mg_exit_library();
        return NULL;
    }
    mg_set_websocket_handler(c->ctx, "/", on_connect, on_ready, on_data, on_close, c);
    return c;
}

/* step 42: one binary frame to every studio */
static void trace_send(Comm *c, uint32_t count)
{
    size_t size = trace_frame(c->tbuf, count, os_atomic_load(&c->c.trace->dropped), c->tframe,
                              TRACE_HDR + (size_t)TRACE_FRAME_MAX * (8u + 4u * TRACE_SIG));
    if (!size) return;
    os_mutex_lock(&c->lock);
    for (int i = 0; i < CLIENT_MAX; i++)
        if (c->cl[i].conn) mg_websocket_write(c->cl[i].conn, MG_WEBSOCKET_OPCODE_BINARY, (const char *)c->tframe, size);
    os_mutex_unlock(&c->lock);
}
static void trace_pump(Comm *c)
{
    TraceRing *r = c->c.trace;
    if (!r || !c->tbuf) return;
    uint32_t pending = os_atomic_load(&r->head) - r->tail;
    uint64_t now = os_now_us();
    if (!pending || (pending < 50u && now - c->trace_sent_us < TRACE_SEND_US)) return;
    c->trace_sent_us = now;
    uint32_t k = 0;
    while (!trace_pop(r, &c->tbuf[k])) {
        if (k && (c->tbuf[k].gen != c->tbuf[0].gen || c->tbuf[k].n != c->tbuf[0].n)) { /* a new trace: its own frames */
            trace_send(c, k);
            c->tbuf[0] = c->tbuf[k];
            k = 0;
        }
        if (++k == TRACE_FRAME_MAX) {
            trace_send(c, k);
            k = 0;
        }
    }
    if (k) trace_send(c, k);
}

void comm_pump(Comm *c)
{
    trace_pump(c);
    if (c->c.plog) plog_flush(c->c.plog, os_now_us(), 0); /* step 43: one transaction per second */
    Ev e;
    while (!evr_pop(c->c.events, &e)) {
        uint64_t ts = os_wall_ms();
        char time[9];
        os_clock_text(ts, time);
        os_mutex_lock(&c->lock);
        switch ((EvType)e.type) {
        case EV_RES:
            for (int i = 0; i < CLIENT_MAX; i++)
                if (c->cl[i].conn && c->cl[i].id == e.client) send_conn(c->cl[i].conn, msg_res(&e));
            break;
        case EV_MACHINE:
            if (c->c.plog) plog_state(c->c.plog, ts, pack_state_name((PackState)e.state), ""); /* step 43: written when it changes */
            c->state = e.state;
            c->mode = e.mode;
            memcpy(c->prog, e.prog, 9);
            broadcast(c, msg_machine(ts, e.state, e.mode, e.prog));
            break;
        case EV_ALARM:
            if (e.act == AL_SHELVE) alarm_shelve(&c->alarms, e.code, ts + (uint64_t)(e.val * 60000.0), e.by); /* step 41: the mirror keeps wall ms */
            else if (e.act == AL_UNSHELVE) alarm_unshelve(&c->alarms, e.code);
            else alarm_apply(&c->alarms, (AlarmAct)e.act, e.code, e.text, e.priority, time);
            if (e.act == AL_RAISE) {
                AlarmEntry *ra = (AlarmEntry *)alarm_find(&c->alarms, e.code);
                if (ra) ra->since = ts;
            }
            broadcast(c, msg_alarm(ts, &e, time));
            if (c->c.plog) plog_alarm(c->c.plog, ts, ACT_NAMES[e.act % 5], e.code, e.text, e.priority, e.by); /* step 43 */
            break;
        case EV_PART: { /* step 43: one part → production.db (recipe, operator, the traceability values now) */
            if (!c->c.plog) break;
            char recipe[48] = "";
            if (c->c.recipe && c->c.recipe->set) snprintf(recipe, sizeof recipe, "%s v%d", c->c.recipe->id, (int)c->c.recipe->version);
            /* the events are taken with c->lock held: operator_ (written under it in on_data) can be read here */
            plog_part(c->c.plog, ts, e.msg, e.ok, e.val, recipe, c->operator_, c->c.db, vtri_read(c->c.values));
            break;
        }
        case EV_STEP:
            if (e.flow < FLOW_MAX) c->step_pending[e.flow] = e.pc;
            break;
        case EV_FORCE: { /* step 38: the mirror, the studio, the audit file */
            if (e.tag < 0 || e.tag >= c->c.db->n) break;
            ForceInfo *f = &c->forces[e.tag];
            if (e.act == FA_FORCE) {
                f->on = 1;
                f->is_bool = e.is_bool;
                f->v = e.val;
                snprintf(f->by, sizeof f->by, "%s", e.by);
                memcpy(f->time, time, sizeof f->time);
            } else if (e.act == FA_UNFORCE)
                f->on = 0;
            if (e.act != FA_SIMULATE) broadcast(c, msg_force(ts, c->c.db, &e, time));
            char stamp[24];
            os_stamp_text(ts, stamp);
            char *line = audit_line(stamp, c->c.db, &e);
            if (line && c->c.audit_path) {
                FILE *fp = fopen(c->c.audit_path, "ab");
                if (fp) {
                    fputs(line, fp);
                    fclose(fp);
                } else
                    c->c.log("audit: cannot write %s", c->c.audit_path);
            }
            free(line);
            broadcast(c, msg_audit(ts, stamp, c->c.db, &e));
            break;
        }
        case EV_TEACH: { /* step 39: who / when / history, points.json, the studio, the audit file */
            if (e.tag < 0 || e.tag >= c->c.db->n || !c->c.points) break;
            char stamp[24];
            os_stamp_text(ts, stamp);
            points_teach(c->c.points, c->c.db, &e, stamp);
            Err pe = {""};
            if (points_save(c->c.points, c->c.db, &pe)) c->c.log("teach: %s", pe.msg);
            broadcast(c, msg_teach(ts, c->c.db, c->c.points, (uint16_t)e.tag));
            char *line = audit_line(stamp, c->c.db, &e);
            if (line && c->c.audit_path) {
                FILE *fp = fopen(c->c.audit_path, "ab");
                if (fp) {
                    fputs(line, fp);
                    fclose(fp);
                }
            }
            free(line);
            broadcast(c, msg_audit(ts, stamp, c->c.db, &e));
            break;
        }
        case EV_RECIPE: { /* step 40: the active recipe, recipe_active.json, the studio, the audit file */
            const RecipeSet *rs = (const RecipeSet *)e.free_me;
            if (!rs || !c->c.recipe) break;
            char stamp[24];
            os_stamp_text(ts, stamp);
            RecipeActive *ra = c->c.recipe;
            ra->set = 1;
            snprintf(ra->id, sizeof ra->id, "%s", rs->id);
            ra->version = rs->version;
            snprintf(ra->by, sizeof ra->by, "%s", rs->by);
            snprintf(ra->at, sizeof ra->at, "%s", stamp);
            Err re = {""};
            if (ra->path && recipe_active_save(ra, rs, c->c.db, &re)) c->c.log("recipe: %s", re.msg);
            broadcast(c, msg_recipe(ts, ra));
            char *line = audit_line(stamp, c->c.db, &e);
            if (line && c->c.audit_path) {
                FILE *fp = fopen(c->c.audit_path, "ab");
                if (fp) {
                    fputs(line, fp);
                    fclose(fp);
                }
            }
            free(line);
            broadcast(c, msg_audit(ts, stamp, c->c.db, &e));
            break;
        }
        case EV_FREE:
        case EV_LOG: break;
        }
        os_mutex_unlock(&c->lock);
        if (e.type == EV_LOG) c->c.log("%s", e.msg);
        if (e.type == EV_MACHINE)
            c->c.log("machine %s · %s%s%s", pack_state_name((PackState)e.state), pack_mode_name((PackMode)e.mode), e.prog[0] ? " · program " : "", e.prog);
        else if (e.type == EV_ALARM)
            c->c.log("alarm %s %s%s%s", ACT_NAMES[e.act % 5], e.code, e.by[0] ? " by " : "", e.by);
        else if (e.type == EV_FORCE && e.tag >= 0 && e.tag < c->c.db->n) {
            char v[32];
            if (e.is_bool) snprintf(v, sizeof v, "%s", e.val != 0.0 ? "TRUE" : "FALSE");
            else snprintf(v, sizeof v, "%.7g", e.val);
            c->c.log("%s %s%s%s by %s%s%s%s", FA_NAMES[e.act % 3], c->c.db->t[e.tag].name, e.act == FA_UNFORCE ? "" : " = ", e.act == FA_UNFORCE ? "" : v,
                     e.by, e.msg[0] ? " (" : "", e.msg, e.msg[0] ? ")" : "");
        }
        else if (e.type == EV_TEACH && e.tag >= 0 && e.tag < c->c.db->n)
            c->c.log("teach %s by %s → %s", c->c.db->t[e.tag].name, e.by, c->c.points ? c->c.points->path : "(not saved)");
        else if (e.type == EV_RECIPE)
            c->c.log("recipe %s v%d loaded by %s (%u value%s) → %s", e.code, (int)e.tag, e.by, e.free_me ? ((const RecipeSet *)e.free_me)->n : 0u,
                     e.free_me && ((const RecipeSet *)e.free_me)->n == 1 ? "" : "s", c->c.recipe && c->c.recipe->path ? c->c.recipe->path : "(not saved)");
        else if (e.type == EV_RES && !e.ok)
            c->c.log("refused: %s %s", e.err, e.msg);
        else if (e.type == EV_RES && e.crc[0])
            c->c.log("program %s loaded", e.crc);
        free(e.free_me);
    }
    uint64_t now = os_now_us();
    for (int i = 0; i < FLOW_MAX; i++) /* step events, the newest per flow, at most every 20 ms */
        if (c->step_pending[i] >= 0 && now - c->step_sent_us[i] >= STEP_EV_US) {
            char *t = msg_step(os_wall_ms(), (uint8_t)i, (uint16_t)c->step_pending[i]);
            c->step_pending[i] = -1;
            c->step_sent_us[i] = now;
            os_mutex_lock(&c->lock);
            broadcast(c, t);
            os_mutex_unlock(&c->lock);
        }
    if (now < c->next_state_us) return;
    c->next_state_us = now + 50000u; /* 20 Hz */
    const Value *v = vtri_read(c->c.values);
    uint8_t nf;
    const uint16_t *pc = vtri_pcs(c->c.values, &nf);
    uint8_t nax;
    const AxisView *ax = vtri_axes(c->c.values, &nax); /* step 39: evt axes when an axis changed (same 20 Hz) */
    if (nax != c->last_nax || memcmp(ax, c->last_ax, sizeof(AxisView) * nax)) {
        char *t = msg_axes(os_wall_ms(), c->c.db, ax, nax);
        os_mutex_lock(&c->lock);
        memcpy(c->last_ax, ax, sizeof(AxisView) * nax);
        c->last_nax = nax;
        broadcast(c, t);
        os_mutex_unlock(&c->lock);
    }
    int pcs_same = nf == c->last_nf && !memcmp(pc, c->last_pc, sizeof(uint16_t) * nf);
    if (pcs_same && !memcmp(v, c->last, sizeof(Value) * c->c.db->n)) return; /* nothing changed: no frame */
    char *text = msg_state(c->seq + 1, c->c.db, v, c->last, pc, nf);
    os_mutex_lock(&c->lock);
    c->seq++;
    memcpy(c->last, v, sizeof(Value) * c->c.db->n);
    memcpy(c->last_pc, pc, sizeof(uint16_t) * nf);
    c->last_nf = nf;
    broadcast(c, text);
    os_mutex_unlock(&c->lock);
}

uint32_t comm_clients(const Comm *c) { return c ? c->n_cl : 0; }

void comm_stop(Comm *c)
{
    if (!c) return;
    mg_stop(c->ctx);
    mg_exit_library();
    os_mutex_free(&c->lock);
    free(c->tbuf);
    free(c->tframe);
    free(c->forces);
    free(c->last);
    free(c);
}
