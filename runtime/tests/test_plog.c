/*
 * Unity tests of step 43 (included by test_runtime.c after test_trace.c; the rig of test_flow.c): N09 Data — the
 * production logger.
 *   U-43.1 config.json "production": the defaults, what is refused (in the words the engineer reads)
 *   U-43.2 the RT cycle: END of the part flow = one EV_PART with its cycle time (from Start) and OK / NG from the NG tag;
 *          the demo flow run for 10 s
 *   U-43.3 production.db: the tables, a part with its traceability values, states when they change, alarms; one commit
 *          per second; a clean stop writes OFF; after a crash OFF goes in at the last time written; record tags checked
 *   U-43.4 the comm side writes it: the operator who pressed Start, the active recipe, through the real link
 */
#include "sqlite3.h"

static sqlite3 *open_ro(const char *path)
{
    sqlite3 *db = NULL;
    TEST_ASSERT_EQUAL_INT(SQLITE_OK, sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, NULL));
    return db;
}
static long long q_int(sqlite3 *db, const char *sql)
{
    sqlite3_stmt *st = NULL;
    TEST_ASSERT_EQUAL_INT_MESSAGE(SQLITE_OK, sqlite3_prepare_v2(db, sql, -1, &st, NULL), sql);
    long long v = sqlite3_step(st) == SQLITE_ROW ? sqlite3_column_int64(st, 0) : -1;
    sqlite3_finalize(st);
    return v;
}
static void q_text(sqlite3 *db, const char *sql, char *out, size_t cap)
{
    sqlite3_stmt *st = NULL;
    TEST_ASSERT_EQUAL_INT_MESSAGE(SQLITE_OK, sqlite3_prepare_v2(db, sql, -1, &st, NULL), sql);
    out[0] = 0;
    if (sqlite3_step(st) == SQLITE_ROW) snprintf(out, cap, "%s", (const char *)sqlite3_column_text(st, 0));
    sqlite3_finalize(st);
}
static void no_log(const char *fmt, ...) { (void)fmt; }

/* ---------------------------------------------------------------- U-43.1 */
static void test_U43_1_config_production_defaults_and_refusals(void)
{
    RtConfig c;
    Err e = {""};
    TEST_ASSERT_EQUAL_INT(0, cfg_load(put("p_min.json", "{\"schema\":\"spm.config/1\"}"), &c, &e));
    TEST_ASSERT_EQUAL_UINT8(1, c.prod_on);
    TEST_ASSERT_NOT_NULL(strstr(c.prod_db, "data"));
    TEST_ASSERT_NOT_NULL(strstr(c.prod_db, "production.db"));
    TEST_ASSERT_EQUAL_STRING("", c.prod_flow);
    TEST_ASSERT_EQUAL_INT(0, cfg_load(put("p_ok.json", "{\"schema\":\"spm.config/1\",\"production\":{\"enabled\":true,\"db\":\"x/p.db\","
                                                       "\"part_flow\":\"S1_Main\",\"ng_tag\":\"DI_S2_DoorClosed\",\"record\":[\"AI_Sealer_Temp\"],"
                                                       "\"ideal_cycle_ms\":2000,\"shifts\":[{\"name\":\"A\",\"start\":\"06:00\"}]}}"),
                                      &c, &e));
    TEST_ASSERT_EQUAL_STRING("S1_Main", c.prod_flow);
    TEST_ASSERT_EQUAL_STRING("DI_S2_DoorClosed", c.prod_ng);
    TEST_ASSERT_EQUAL_UINT8(1, c.prod_n_record);
    struct { const char *json, *why; } bad[] = {
        {"{\"schema\":\"spm.config/1\",\"production\":{\"oee\":1}}", "p_bad.json: unknown setting \"production.oee\""},
        {"{\"schema\":\"spm.config/1\",\"production\":{\"enabled\":1}}", "p_bad.json: \"production.enabled\" must be true or false"},
        {"{\"schema\":\"spm.config/1\",\"production\":{\"record\":[\"a\",\"b\",\"c\",\"d\",\"e\",\"f\",\"g\",\"h\",\"i\"]}}",
         "p_bad.json: \"production.record\" must be a list of up to 8 tag names"},
        {"{\"schema\":\"spm.config/1\",\"production\":{\"shifts\":[{\"name\":\"A\",\"start\":\"6 am\"}]}}",
         "p_bad.json: each of \"production.shifts\" is { \"name\": \"A\", \"start\": \"06:00\" }"},
        {"{\"schema\":\"spm.config/1\",\"production\":{\"shifts\":[]}}", "p_bad.json: \"production.shifts\" must be a list of 1 … 4 shifts"},
        {"{\"schema\":\"spm.config/1\",\"production\":{\"ideal_cycle_ms\":0}}", "p_bad.json: \"ideal_cycle_ms\" must be 1 … 3600000 (is 0)"},
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        TEST_ASSERT_NOT_EQUAL_MESSAGE(0, cfg_load(put("p_bad.json", bad[i].json), &c, &e), bad[i].json);
        TEST_ASSERT_EQUAL_STRING(bad[i].why, e.msg);
    }
}

/* ---------------------------------------------------------------- U-43.2 */
static void test_U43_2_end_of_the_part_flow_is_one_part_with_cycle_time_and_ng(void)
{
    rig_init();
    Err e = {""};
    Prog *p = NULL;
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, prog_load_file(demo("program.rt.json"), &R.db, &p, &e), e.msg);
    machine_start_program(&R.m, p, R.now);
    R.m.ng_tag = id_of("DO_S1_Vacuum"); /* the test's "NG" signal */
    to_execute();
    Ev ev;
    int parts = 0, ng = 0;
    double sum = 0, mn = 1e9, mx = 0;
    for (int ms = 0; ms < 10000; ms++) {
        R.db.t[id_of("DO_S1_Vacuum")].v.b = (uint8_t)(ms > 5000); /* NG from 5 s on (an output: the card does not overwrite it) */
        tick(1);
        while (!evr_pop(&R.ev, &ev)) {
            if (ev.type != EV_PART) continue;
            TEST_ASSERT_EQUAL_STRING("S1_Main", ev.msg);
            TEST_ASSERT_EQUAL_UINT8(0, ev.flow);
            parts++;
            ng += !ev.ok;
            TEST_ASSERT_EQUAL_UINT8(ms > 5000 ? 0 : 1, ev.ok);
            sum += ev.val;
            if (ev.val < mn) mn = ev.val;
            if (ev.val > mx) mx = ev.val;
        }
    }
    printf("demo flow 10 s: %d parts (%d NG), cycle %.0f … %.0f ms, avg %.0f ms (= %u END)\n", parts, ng, mn, mx, sum / parts, R.m.inst[0].cycles);
    TEST_ASSERT_EQUAL_INT((int)R.m.inst[0].cycles, parts); /* every END of the part flow is a part */
    TEST_ASSERT_TRUE(parts >= 4);
    TEST_ASSERT_TRUE(ng >= 1 && ng < parts);
    TEST_ASSERT_DOUBLE_WITHIN(500.0, sum / parts, mx); /* the cycles are alike (the first is shorter: the axis starts at 0) … */
    TEST_ASSERT_TRUE(mn > 1000.0);                    /* … and each is the whole cycle, Start to END */
    /* a part flow the program does not have: no parts (and no crash) */
    snprintf(R.m.part_flow, sizeof R.m.part_flow, "S9_Nothing");
    for (int ms = 0; ms < 3000; ms++) {
        tick(1);
        while (!evr_pop(&R.ev, &ev)) TEST_ASSERT_NOT_EQUAL(EV_PART, ev.type);
    }
    free(R.m.prog);
}

/* ---------------------------------------------------------------- U-43.3 */
static void test_U43_3_production_db_tables_rows_commit_per_second_off_rows(void)
{
    rig_init();
    const char *path = "plog_test/production.db";
    remove("plog_test/production.db");
    remove("plog_test/production.db-wal");
    remove("plog_test/production.db-shm");
    RtConfig cfg;
    memset(&cfg, 0, sizeof cfg);
    snprintf(cfg.prod_record[0], 48, "AI_Sealer_Temp");
    snprintf(cfg.prod_record[1], 48, "DI_S1_PartPresent");
    snprintf(cfg.prod_record[2], 48, "R_PartCount");
    cfg.prod_n_record = 3;
    Plog pl;
    Err e = {""};
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, plog_open(&pl, path, &R.db, &cfg, no_log, &e), e.msg);
    R.db.t[id_of("AI_Sealer_Temp")].v.f = 181.25f;
    R.db.t[id_of("DI_S1_PartPresent")].v.b = 1;
    R.db.t[id_of("R_PartCount")].v.i = 42;
    plog_state(&pl, 1000, "STOPPED", "");
    plog_state(&pl, 1001, "STOPPED", ""); /* the same state: not written again */
    plog_state(&pl, 2000, "EXECUTE", "");
    plog_part(&pl, 4000, "S1_Main", 1, 1999.5, "A-12 v2", "A. Engineer", &R.db, NULL);
    plog_part(&pl, 6000, "S1_Main", 0, 2010.0, "A-12 v2", "A. Engineer", &R.db, NULL);
    plog_alarm(&pl, 6500, "raise", "E1202", "Plasma lost", 1, "");
    plog_flush(&pl, 500000, 0); /* less than a second since the last commit … */
    sqlite3 *ro = open_ro(path);
    TEST_ASSERT_EQUAL_INT(0, (int)q_int(ro, "SELECT count(*) FROM parts")); /* … nothing to read yet */
    plog_flush(&pl, 1500000, 0);
    TEST_ASSERT_EQUAL_INT(2, (int)q_int(ro, "SELECT count(*) FROM parts"));
    TEST_ASSERT_EQUAL_INT(1, (int)q_int(ro, "SELECT count(*) FROM parts WHERE result='NG'"));
    TEST_ASSERT_EQUAL_INT(2, (int)q_int(ro, "SELECT count(*) FROM states"));
    char t[256];
    q_text(ro, "SELECT data FROM parts WHERE id=1", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("{\"AI_Sealer_Temp\":181.25,\"DI_S1_PartPresent\":true,\"R_PartCount\":42}", t);
    q_text(ro, "SELECT recipe || ' · ' || operator || ' · ' || cycle_ms FROM parts WHERE id=1", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("A-12 v2 · A. Engineer · 1999.5", t);
    q_text(ro, "SELECT code || ' ' || text || ' P' || priority FROM alarms", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("E1202 Plasma lost P1", t);
    q_text(ro, "SELECT value FROM meta WHERE key='schema'", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("spm.production/1", t);
    TEST_ASSERT_EQUAL_INT(6500, (int)q_int(ro, "SELECT value FROM meta WHERE key='last_ts'"));
    /* a crash: the file is left as it is (no OFF) … the next start writes OFF at the last time written */
    sqlite3_finalize(pl.ins_part);
    sqlite3_finalize(pl.ins_state);
    sqlite3_finalize(pl.ins_alarm);
    sqlite3_finalize(pl.set_last);
    sqlite3_close(pl.db);
    TEST_ASSERT_EQUAL_INT(0, plog_open(&pl, path, &R.db, &cfg, no_log, &e));
    q_text(ro, "SELECT state || ' ' || ts || ' ' || by FROM states ORDER BY id DESC LIMIT 1", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("EXECUTE 2000 ", t); /* not committed yet */
    plog_state(&pl, 9000, "STOPPED", "");
    plog_close(&pl, 9500); /* a clean stop */
    q_text(ro, "SELECT group_concat(state || '@' || ts, ' ') FROM (SELECT * FROM states ORDER BY id)", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("STOPPED@1000 EXECUTE@2000 OFF@6500 STOPPED@9000 OFF@9500", t);
    sqlite3_close(ro);
    /* what cannot be recorded with a part */
    snprintf(cfg.prod_record[0], 48, "T_S1_ClampDwell");
    TEST_ASSERT_NOT_EQUAL(0, plog_open(&pl, path, &R.db, &cfg, no_log, &e));
    TEST_ASSERT_EQUAL_STRING("config.json: production.record: T_S1_ClampDwell is a TIMER structure — it has no single value to keep", e.msg);
    snprintf(cfg.prod_record[0], 48, "X_Nothing");
    TEST_ASSERT_NOT_EQUAL(0, plog_open(&pl, path, &R.db, &cfg, no_log, &e));
    TEST_ASSERT_EQUAL_STRING("config.json: production.record: no tag X_Nothing in tags.json", e.msg);
}

/* ---------------------------------------------------------------- U-43.4 */
static void test_U43_4_the_comm_side_writes_operator_and_recipe(void)
{
    static CmdQueue q;
    static EvRing r;
    memset(&q, 0, sizeof q);
    memset(&r, 0, sizeof r);
    os_mutex_init(&g_rx_lock);
    g_n_rx = 0;
    TagDB db;
    Err e = {""};
    TEST_ASSERT_EQUAL_INT(0, tagdb_load(demo("tags.json"), &A, &db, &e));
    ValueTriple vt;
    TEST_ASSERT_EQUAL_INT(0, vtri_init(&vt, db.n, &A));
    vtri_publish(&vt, &db, NULL, 0);
    RtConfig cfg;
    memset(&cfg, 0, sizeof cfg);
    const char *path = "plog_test/link.db";
    remove(path);
    static Plog pl;
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, plog_open(&pl, path, &db, &cfg, no_log, &e), e.msg);
    static RecipeActive ra;
    memset(&ra, 0, sizeof ra);
    ra.set = 1;
    snprintf(ra.id, sizeof ra.id, "A-12");
    ra.version = 3;
    volatile uint32_t cmax = 1000;
    CommConf cc = {17643, "0.9.0-test", 1000, &cmax, &db, &q, &r, &vt, test_log, "SimCard", 1, NULL, NULL, &ra, NULL, &pl};
    Comm *cm = comm_start(&cc, &e);
    TEST_ASSERT_NOT_NULL_MESSAGE(cm, e.msg);
    char err[256] = "";
    struct mg_connection *cl = mg_connect_websocket_client("127.0.0.1", 17643, 0, err, sizeof err, "/", NULL, on_rx, on_rx_close, NULL);
    TEST_ASSERT_NOT_NULL_MESSAGE(cl, err);
    TEST_ASSERT_EQUAL_INT(6, wait_rx(cm, 6)); /* hello, machine, alarms, hw, axes … and the active recipe */
    send_text(cl, "{\"t\":\"cmd\",\"id\":1,\"op\":\"start\",\"user\":\"B. Operator\"}");
    Cmd c;
    TEST_ASSERT_TRUE(wait_cmd(&q, &c));
    Ev ev;
    memset(&ev, 0, sizeof ev);
    ev.type = EV_MACHINE;
    ev.state = PS_EXECUTE;
    evr_push(&r, &ev);
    memset(&ev, 0, sizeof ev);
    ev.type = EV_PART;
    ev.ok = 1;
    ev.val = 2004.0;
    snprintf(ev.msg, sizeof ev.msg, "S1_Main");
    evr_push(&r, &ev);
    comm_pump(cm);
    plog_flush(&pl, os_now_us() + 2000000u, 1);
    mg_close_connection(cl);
    comm_stop(cm);
    sqlite3 *ro = open_ro(path);
    char t[256];
    q_text(ro, "SELECT flow || ' ' || result || ' ' || cycle_ms || ' · ' || recipe || ' · ' || operator FROM parts", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("S1_Main OK 2004.0 · A-12 v3 · B. Operator", t);
    q_text(ro, "SELECT state FROM states ORDER BY id DESC LIMIT 1", t, sizeof t);
    TEST_ASSERT_EQUAL_STRING("EXECUTE", t);
    sqlite3_close(ro);
    plog_close(&pl, 0);
    os_mutex_free(&g_rx_lock);
}
