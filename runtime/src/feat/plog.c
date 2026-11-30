/*
 * feat — step 43 · the production logger (N09 Data: production log, OEE, traceability).
 *
 *   RT cycle: END of the part flow → EV_PART (flow, cycle ms, OK / NG)
 *   comm side (never the RT thread): EV_PART / EV_MACHINE / EV_ALARM → production.db (SQLite, WAL), in one transaction
 *   per second — the studio reads the file at the same time (read-only) and does the analysis (DuckDB worker).
 *
 * The logger runs whether a studio is connected or not: the shift report counts every part. When spm_rt was not running,
 * the states table says OFF (written at a clean stop, or — after a crash — at the last time written, at the next start).
 * A write that fails (disk full …) is logged once and the machine keeps running: production must not stop for its log.
 */
#include <string.h>
#include "sqlite3.h"

#define PLOG_SCHEMA "spm.production/1"
#define PLOG_COMMIT_US 1000000u

static const char *const PLOG_DDL =
    "PRAGMA journal_mode=WAL;"
    "PRAGMA synchronous=NORMAL;"
    "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);"
    "CREATE TABLE IF NOT EXISTS parts(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, flow TEXT NOT NULL,"
    " result TEXT NOT NULL CHECK(result IN ('OK','NG')), cycle_ms REAL NOT NULL, recipe TEXT NOT NULL DEFAULT '',"
    " operator TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}');"
    "CREATE TABLE IF NOT EXISTS states(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, state TEXT NOT NULL, by TEXT NOT NULL DEFAULT '');"
    "CREATE TABLE IF NOT EXISTS alarms(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, act TEXT NOT NULL, code TEXT NOT NULL,"
    " text TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL DEFAULT '');"
    "CREATE INDEX IF NOT EXISTS parts_ts ON parts(ts);"
    "CREATE INDEX IF NOT EXISTS states_ts ON states(ts);"
    "CREATE INDEX IF NOT EXISTS alarms_ts ON alarms(ts);"
    "INSERT OR IGNORE INTO meta(key, value) VALUES('schema', '" PLOG_SCHEMA "');";

static void plog_fail(Plog *p, const char *what)
{
    if (!p->failed && p->log) p->log("production log: %s failed — %s (the machine keeps running; parts are not logged)", what, sqlite3_errmsg(p->db));
    p->failed = 1;
}
static int plog_exec(Plog *p, const char *sql)
{
    if (sqlite3_exec(p->db, sql, NULL, NULL, NULL) == SQLITE_OK) return 0;
    plog_fail(p, sql);
    return 1;
}
static void plog_begin(Plog *p)
{
    if (!p->db || p->in_tx) return;
    if (!plog_exec(p, "BEGIN")) p->in_tx = 1;
}
static sqlite3_int64 plog_last_ts(Plog *p)
{
    sqlite3_stmt *st = NULL;
    sqlite3_int64 ts = 0;
    if (sqlite3_prepare_v2(p->db, "SELECT value FROM meta WHERE key='last_ts'", -1, &st, NULL) == SQLITE_OK && sqlite3_step(st) == SQLITE_ROW)
        ts = sqlite3_column_int64(st, 0);
    sqlite3_finalize(st);
    return ts;
}
static void plog_last_state(Plog *p, char *out, size_t cap)
{
    sqlite3_stmt *st = NULL;
    out[0] = 0;
    if (sqlite3_prepare_v2(p->db, "SELECT state FROM states ORDER BY id DESC LIMIT 1", -1, &st, NULL) == SQLITE_OK && sqlite3_step(st) == SQLITE_ROW)
        snprintf(out, cap, "%s", (const char *)sqlite3_column_text(st, 0));
    sqlite3_finalize(st);
}

int plog_open(Plog *p, const char *path, const TagDB *db, const RtConfig *cfg, void (*log)(const char *fmt, ...), Err *e)
{
    memset(p, 0, sizeof *p);
    p->log = log;
    for (uint8_t i = 0; i < cfg->prod_n_record; i++) { /* the traceability tags: one value each */
        int id = tagdb_find(db, cfg->prod_record[i]);
        if (id < 0) return err_set(e, 2, "config.json: production.record: no tag %s in tags.json", cfg->prod_record[i]);
        const Tag *t = &db->t[id];
        if (t->dtype != D_BOOL && t->dtype != D_INT && t->dtype != D_DINT && t->dtype != D_REAL)
            return err_set(e, 2, "config.json: production.record: %s is a %s %s — it has no single value to keep", t->name, kind_name(t->kind),
                           t->dtype == D_STRING ? "STRING" : "structure");
        p->rec[p->n_rec++] = (uint16_t)id;
    }
    if (os_mkdirs_for(path)) return err_set(e, 2, "production log: cannot make the folder of %s", path);
    if (sqlite3_open_v2(path, &p->db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, NULL) != SQLITE_OK) {
        int rc = err_set(e, 2, "production log: cannot open %s — %s", path, p->db ? sqlite3_errmsg(p->db) : "out of memory");
        sqlite3_close(p->db);
        p->db = NULL;
        return rc;
    }
    sqlite3_busy_timeout(p->db, 2000); /* the studio reads it too */
    char *msg = NULL;
    if (sqlite3_exec(p->db, PLOG_DDL, NULL, NULL, &msg) != SQLITE_OK) {
        int rc = err_set(e, 2, "production log: %s is not a production log (%s)", path, msg ? msg : "?");
        sqlite3_free(msg);
        sqlite3_close(p->db);
        p->db = NULL;
        return rc;
    }
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(p->db, "SELECT value FROM meta WHERE key='schema'", -1, &st, NULL) == SQLITE_OK && sqlite3_step(st) == SQLITE_ROW &&
        !str_eq((const char *)sqlite3_column_text(st, 0), PLOG_SCHEMA)) {
        int rc = err_set(e, 2, "production log: %s is %s (this runtime writes %s)", path, (const char *)sqlite3_column_text(st, 0), PLOG_SCHEMA);
        sqlite3_finalize(st);
        sqlite3_close(p->db);
        p->db = NULL;
        return rc;
    }
    sqlite3_finalize(st);
    if (sqlite3_prepare_v2(p->db, "INSERT INTO parts(ts, flow, result, cycle_ms, recipe, operator, data) VALUES(?,?,?,?,?,?,?)", -1, &p->ins_part, NULL) ||
        sqlite3_prepare_v2(p->db, "INSERT INTO states(ts, state, by) VALUES(?,?,?)", -1, &p->ins_state, NULL) ||
        sqlite3_prepare_v2(p->db, "INSERT INTO alarms(ts, act, code, text, priority, by) VALUES(?,?,?,?,?,?)", -1, &p->ins_alarm, NULL) ||
        sqlite3_prepare_v2(p->db, "INSERT OR REPLACE INTO meta(key, value) VALUES('last_ts', ?)", -1, &p->set_last, NULL)) {
        int rc = err_set(e, 2, "production log: %s", sqlite3_errmsg(p->db));
        plog_close(p, 0);
        return rc;
    }
    /* the last run ended without its OFF (a crash, power off): it ended at the last time written */
    char last[16];
    plog_last_state(p, last, sizeof last);
    sqlite3_int64 lts = plog_last_ts(p);
    if (last[0] && !str_eq(last, "OFF") && lts) plog_state(p, (uint64_t)lts, "OFF", "not closed");
    snprintf(p->path, sizeof p->path, "%s", path);
    return 0;
}

static void bind_text(sqlite3_stmt *st, int i, const char *s) { sqlite3_bind_text(st, i, s ? s : "", -1, SQLITE_TRANSIENT); }
static void plog_step(Plog *p, sqlite3_stmt *st, const char *what)
{
    if (sqlite3_step(st) != SQLITE_DONE) plog_fail(p, what);
    sqlite3_reset(st);
    sqlite3_clear_bindings(st);
}

void plog_state(Plog *p, uint64_t ts, const char *state, const char *by)
{
    if (!p->db || !state || str_eq(state, p->state)) return;
    snprintf(p->state, sizeof p->state, "%s", state);
    plog_begin(p);
    sqlite3_bind_int64(p->ins_state, 1, (sqlite3_int64)ts);
    bind_text(p->ins_state, 2, state);
    bind_text(p->ins_state, 3, by);
    plog_step(p, p->ins_state, "writing a state");
    if (ts > p->last_ts) p->last_ts = ts;
}

void plog_alarm(Plog *p, uint64_t ts, const char *act, const char *code, const char *text, int priority, const char *by)
{
    if (!p->db) return;
    plog_begin(p);
    sqlite3_bind_int64(p->ins_alarm, 1, (sqlite3_int64)ts);
    bind_text(p->ins_alarm, 2, act);
    bind_text(p->ins_alarm, 3, code);
    bind_text(p->ins_alarm, 4, text);
    sqlite3_bind_int(p->ins_alarm, 5, priority);
    bind_text(p->ins_alarm, 6, by);
    plog_step(p, p->ins_alarm, "writing an alarm");
    if (ts > p->last_ts) p->last_ts = ts;
}

void plog_part(Plog *p, uint64_t ts, const char *flow, int ok, double cycle_ms, const char *recipe, const char *op, const TagDB *db, const Value *v)
{
    if (!p->db) return;
    char data[1024];
    size_t n = (size_t)snprintf(data, sizeof data, "{");
    for (uint8_t i = 0; i < p->n_rec && n < sizeof data - 80; i++) { /* the traceability values: {"AI_Sealer_Temp":181.2,…} */
        const Tag *t = &db->t[p->rec[i]];
        const Value x = v ? v[p->rec[i]] : t->v;
        n += (size_t)snprintf(data + n, sizeof data - n, "%s\"%s\":", i ? "," : "", t->name);
        if (t->dtype == D_BOOL) n += (size_t)snprintf(data + n, sizeof data - n, "%s", x.b ? "true" : "false");
        else if (t->dtype == D_REAL) n += (size_t)snprintf(data + n, sizeof data - n, "%.7g", (double)x.f);
        else n += (size_t)snprintf(data + n, sizeof data - n, "%lld", (long long)x.i);
    }
    snprintf(data + n, sizeof data - n, "}");
    plog_begin(p);
    sqlite3_bind_int64(p->ins_part, 1, (sqlite3_int64)ts);
    bind_text(p->ins_part, 2, flow);
    bind_text(p->ins_part, 3, ok ? "OK" : "NG");
    sqlite3_bind_double(p->ins_part, 4, cycle_ms);
    bind_text(p->ins_part, 5, recipe);
    bind_text(p->ins_part, 6, op);
    bind_text(p->ins_part, 7, data);
    plog_step(p, p->ins_part, "writing a part");
    p->parts++;
    if (ts > p->last_ts) p->last_ts = ts;
}

void plog_flush(Plog *p, uint64_t now_us, int force)
{
    if (!p->db || !p->in_tx) return;
    if (!force && now_us - p->commit_us < PLOG_COMMIT_US) return;
    p->commit_us = now_us;
    sqlite3_bind_int64(p->set_last, 1, (sqlite3_int64)p->last_ts);
    plog_step(p, p->set_last, "writing the last time");
    p->in_tx = 0;
    plog_exec(p, "COMMIT");
}

void plog_close(Plog *p, uint64_t ts)
{
    if (!p->db) return;
    if (ts) plog_state(p, ts, "OFF", "spm_rt stopped");
    plog_flush(p, 0, 1);
    sqlite3_finalize(p->ins_part);
    sqlite3_finalize(p->ins_state);
    sqlite3_finalize(p->ins_alarm);
    sqlite3_finalize(p->set_last);
    sqlite3_close(p->db);
    p->db = NULL;
}
