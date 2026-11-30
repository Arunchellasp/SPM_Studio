/*
 * Unity tests of step 38 (included by test_runtime.c after test_flow.c, whose rig they use): N04 I/O — force / simulate.
 *   U-38.1 force an output: the card gets the forced value, the program keeps its own; Unforce returns to it
 *   U-38.2 force an input: the program sees the forced value, the card is not touched
 *   U-38.3 what is refused, in the studio's words (mode, kind, value, not forced)
 *   U-38.4 leaving Maintenance and an Abort end every force; a Stop keeps them; going safe ends them
 *   U-38.5 simulate an input on the SimCard: the LED (the tag) follows, and it is audited
 *   U-38.6 a force over the WebSocket: evt force + evt audit to the studio, one line in audit.log, the list on connect
 */

static Cmd io_cmd(CmdOp op, const char *tag, int is_bool, double v, const char *user)
{
    Cmd c;
    memset(&c, 0, sizeof c);
    c.op = (uint8_t)op;
    c.id = 7;
    c.tag = tag ? id_of(tag) : -1;
    c.is_bool = (uint8_t)is_bool;
    c.value = v;
    if (user) snprintf(c.user, sizeof c.user, "%s", user);
    return c;
}
/* run one command; the answer's ok / err / msg */
static Ev io_do(Cmd c)
{
    drain();
    machine_cmd(&R.m, &c, R.now, &R.db, &R.card);
    Ev e, res;
    memset(&res, 0, sizeof res);
    while (!evr_pop(&R.ev, &e))
        if (e.type == EV_RES) res = e;
    return res;
}
static void maintenance(void)
{
    Cmd c = io_cmd(OP_MODE, NULL, 0, 0, "A. Engineer");
    c.mode = PM_MAINTENANCE;
    TEST_ASSERT_TRUE(io_do(c).ok);
    TEST_ASSERT_EQUAL_INT(PM_MAINTENANCE, R.m.mode);
}
/* the next EV_FORCE in the ring */
static int next_force(Ev *out)
{
    Ev e;
    while (!evr_pop(&R.ev, &e))
        if (e.type == EV_FORCE) {
            *out = e;
            return 1;
        }
    return 0;
}

/* ---------------------------------------------------------------- U-38.1 */
static void test_U38_1_force_an_output_card_gets_it_program_keeps_its_value_unforce_returns(void)
{
    rig_init();
    maintenance();
    const int vo = id_of("DO_S1_ClampValve");
    Tag *t = &R.db.t[vo];
    TEST_ASSERT_EQUAL_UINT8(0, R.card.dout[t->io]);
    drain();
    Cmd fc = io_cmd(OP_FORCE, "DO_S1_ClampValve", 1, 1, "A. Engineer");
    machine_cmd(&R.m, &fc, R.now, &R.db, &R.card);
    Ev f;
    TEST_ASSERT_TRUE(next_force(&f));
    TEST_ASSERT_EQUAL_INT(FA_FORCE, f.act);
    TEST_ASSERT_EQUAL_INT(vo, f.tag);
    TEST_ASSERT_EQUAL_DOUBLE(1.0, f.val);
    TEST_ASSERT_EQUAL_DOUBLE(0.0, f.was);
    TEST_ASSERT_EQUAL_UINT8(1, f.is_bool);
    TEST_ASSERT_EQUAL_STRING("A. Engineer", f.by);
    TEST_ASSERT_EQUAL_UINT16(1, R.m.n_forced);
    tick(1); /* the same cycle's outputs: the card gets the force */
    TEST_ASSERT_EQUAL_UINT8(1, R.card.dout[t->io]);
    TEST_ASSERT_EQUAL_UINT8(0, t->v.b); /* the program's own value is kept */
    ValueTriple vt;
    TEST_ASSERT_EQUAL_INT(0, vtri_init(&vt, R.db.n, &A));
    vtri_publish(&vt, &R.db, NULL, 0);
    TEST_ASSERT_EQUAL_UINT8(1, vtri_read(&vt)[vo].b); /* the studio sees what the card outputs */
    t->v.b = 0; /* the program writes FALSE every cycle: still forced */
    tick(5);
    TEST_ASSERT_EQUAL_UINT8(1, R.card.dout[t->io]);
    /* a SimCard cylinder follows the forced valve: the clamp closes after 200 ms */
    tick(200);
    TEST_ASSERT_EQUAL_UINT8(1, R.db.t[id_of("DI_S1_ClampClosed")].v.b);
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_UNFORCE, "DO_S1_ClampValve", 0, 0, "A. Engineer")).ok);
    tick(1);
    TEST_ASSERT_EQUAL_UINT8(0, R.card.dout[t->io]); /* back to what the program wrote */
    TEST_ASSERT_EQUAL_UINT16(0, R.m.n_forced);
    TEST_ASSERT_FALSE(t->flags & F_FORCED);
    /* an analog output: forced to a number in engineering units, the card gets the raw value */
    const int ao = id_of("AO_Dispense_Pressure");
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_FORCE, "AO_Dispense_Pressure", 0, 3.5, "A. Engineer")).ok);
    tick(1);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 3.5f, R.card.ao[R.db.t[ao].io] * R.db.t[ao].k + R.db.t[ao].o);
}

/* ---------------------------------------------------------------- U-38.2 */
static void test_U38_2_force_an_input_the_program_sees_it_the_card_is_untouched(void)
{
    rig_init();
    maintenance();
    Tag *t = &R.db.t[id_of("DI_S1_PartPresent")];
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_FORCE, "DI_S1_PartPresent", 1, 1, "A. Engineer")).ok);
    tick(1);
    TEST_ASSERT_EQUAL_UINT8(1, t->v.b);
    TEST_ASSERT_EQUAL_UINT8(0, R.card.di[t->io]); /* the sensor itself still says FALSE */
    /* a Decision on it sees TRUE: the same tag value the flows read */
    RpnTok tok = {RK_TAG, (uint16_t)id_of("DI_S1_PartPresent"), 0};
    TEST_ASSERT_EQUAL_DOUBLE(1.0, rpn_eval(&tok, 1, &R.db));
    /* forced FALSE although the sensor says TRUE */
    R.card.di[t->io] = 1;
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_FORCE, "DI_S1_PartPresent", 1, 0, "A. Engineer")).ok);
    tick(1);
    TEST_ASSERT_EQUAL_UINT8(0, t->v.b);
    TEST_ASSERT_EQUAL_UINT16(1, R.m.n_forced); /* forcing again is not a second force */
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_UNFORCE, "DI_S1_PartPresent", 0, 0, "A. Engineer")).ok);
    tick(1);
    TEST_ASSERT_EQUAL_UINT8(1, t->v.b); /* the card again */
}

/* ---------------------------------------------------------------- U-38.3 */
static void expect_refused(Cmd c, const char *err, const char *msg)
{
    Ev r = io_do(c);
    TEST_ASSERT_FALSE(r.ok);
    TEST_ASSERT_EQUAL_STRING(err, r.err);
    TEST_ASSERT_EQUAL_STRING(msg, r.msg);
}
static void test_U38_3_what_is_refused_in_the_studios_words(void)
{
    rig_init();
    expect_refused(io_cmd(OP_FORCE, "DO_S1_ClampValve", 1, 1, "A. Engineer"), "MODE", "forcing only in Maintenance mode (now Auto)");
    maintenance();
    expect_refused(io_cmd(OP_FORCE, "AX_S1_X", 0, 5, "A. Engineer"), "NOT_IO", "AX_S1_X is a AXIS — only DI, DO, AI and AO tags can be forced");
    expect_refused(io_cmd(OP_FORCE, "R_PartCount", 0, 5, "A. Engineer"), "NOT_IO", "R_PartCount is a REG — only DI, DO, AI and AO tags can be forced");
    expect_refused(io_cmd(OP_FORCE, "DO_S1_ClampValve", 0, 1, "A. Engineer"), "VALUE", "DO_S1_ClampValve is BOOL: force it to true or false");
    expect_refused(io_cmd(OP_FORCE, "AI_Sealer_Temp", 1, 1, "A. Engineer"), "VALUE", "AI_Sealer_Temp is a number: force it to a number");
    expect_refused(io_cmd(OP_UNFORCE, "DO_S1_Vacuum", 0, 0, "A. Engineer"), "NOT_FORCED", "DO_S1_Vacuum is not forced");
    Cmd bad = io_cmd(OP_FORCE, NULL, 1, 1, "A. Engineer");
    bad.tag = 999;
    expect_refused(bad, "UNKNOWN_TAG", "no tag 999 in tags.json");
    TEST_ASSERT_EQUAL_UINT16(0, R.m.n_forced);
    /* decode: force / unforce / unforce_all with the user */
    Msg m;
    const char *f = "{\"t\":\"cmd\",\"id\":3,\"op\":\"force\",\"tag\":11,\"value\":true,\"user\":\"A. Engineer\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(f, strlen(f), &m));
    TEST_ASSERT_EQUAL_INT(OP_FORCE, m.cmd.op);
    TEST_ASSERT_EQUAL_INT(11, m.cmd.tag);
    TEST_ASSERT_EQUAL_UINT8(1, m.cmd.is_bool);
    TEST_ASSERT_EQUAL_STRING("A. Engineer", m.cmd.user);
    const char *u = "{\"t\":\"cmd\",\"id\":4,\"op\":\"unforce\",\"tag\":\"x\"}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(u, strlen(u), &m));
    TEST_ASSERT_EQUAL_STRING("no tag x in tags.json", m.why);
    const char *a = "{\"t\":\"cmd\",\"id\":5,\"op\":\"unforce_all\",\"user\":\"B\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(a, strlen(a), &m));
    TEST_ASSERT_EQUAL_INT(OP_UNFORCE_ALL, m.cmd.op);
    const char *mo = "{\"t\":\"cmd\",\"id\":6,\"op\":\"mode\",\"mode\":\"Auto\",\"user\":\"C\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(mo, strlen(mo), &m));
    TEST_ASSERT_EQUAL_STRING("C", m.cmd.user);
}

/* ---------------------------------------------------------------- U-38.4 */
static void test_U38_4_leaving_maintenance_and_abort_end_every_force_stop_keeps_them(void)
{
    rig_init();
    maintenance();
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_FORCE, "DO_S1_ClampValve", 1, 1, "A. Engineer")).ok);
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_FORCE, "DI_S1_PartPresent", 1, 1, "A. Engineer")).ok);
    TEST_ASSERT_EQUAL_UINT16(2, R.m.n_forced);
    /* a Stop keeps the forces: forcing a valve on a stopped machine is the point of it */
    rig_cmd(OP_RESET);
    tick(800);
    rig_cmd(OP_START);
    tick(800);
    rig_cmd(OP_STOP);
    tick(1);
    TEST_ASSERT_EQUAL_UINT16(2, R.m.n_forced);
    TEST_ASSERT_EQUAL_UINT8(1, R.card.dout[R.db.t[id_of("DO_S1_ClampValve")].io]);
    tick(800);
    /* leaving Maintenance: every force ends, one unforce event each (the audit trail), with who and why */
    Cmd c = io_cmd(OP_MODE, NULL, 0, 0, "A. Engineer");
    c.mode = PM_AUTO;
    drain();
    machine_cmd(&R.m, &c, R.now, &R.db, &R.card);
    Ev f;
    int n = 0;
    while (next_force(&f)) {
        TEST_ASSERT_EQUAL_INT(FA_UNFORCE, f.act);
        TEST_ASSERT_EQUAL_STRING("A. Engineer", f.by);
        TEST_ASSERT_EQUAL_STRING("leaving Maintenance", f.msg);
        n++;
    }
    TEST_ASSERT_EQUAL_INT(2, n);
    TEST_ASSERT_EQUAL_UINT16(0, R.m.n_forced);
    tick(1);
    TEST_ASSERT_EQUAL_UINT8(0, R.card.dout[R.db.t[id_of("DO_S1_ClampValve")].io]);
    /* an abort ends them too */
    maintenance();
    TEST_ASSERT_TRUE(io_do(io_cmd(OP_FORCE, "DO_S1_Vacuum", 1, 1, "A. Engineer")).ok);
    /* a P1 alarm aborts — here the SimCard demo's E1202 after 12 s in EXECUTE (no program loaded) */
    R.m.demo = 1;
    rig_cmd(OP_RESET);
    tick(800);
    rig_cmd(OP_START);
    tick(800);
    drain();
    for (int i = 0; i < 12100 && R.m.state != PS_ABORTING; i++) tick(1);
    TEST_ASSERT_EQUAL_STRING("ABORTING", pack_state_name(R.m.state));
    int aborted = 0;
    while (next_force(&f))
        if (f.act == FA_UNFORCE && str_eq(f.msg, "abort")) aborted++;
    TEST_ASSERT_EQUAL_INT(1, aborted);
    TEST_ASSERT_EQUAL_UINT16(0, R.m.n_forced);
    /* going safe (spm_rt closing) ends a force on the spot */
    R.db.t[id_of("DO_S1_ClampValve")].flags |= F_FORCED;
    R.db.t[id_of("DO_S1_ClampValve")].force.b = 1;
    io_all_safe(&R.db, &R.card, &R.io);
    TEST_ASSERT_EQUAL_UINT8(0, R.card.dout[R.db.t[id_of("DO_S1_ClampValve")].io]);
}

/* ---------------------------------------------------------------- U-38.5 */
static void test_U38_5_simulate_an_input_on_the_simcard_led_follows_audited(void)
{
    rig_init(); /* any mode: simulating a sensor on the SimCard changes nothing real */
    Tag *t = &R.db.t[id_of("DI_S2_DoorClosed")];
    TEST_ASSERT_EQUAL_UINT8(0, t->v.b);
    drain();
    Cmd wc = io_cmd(OP_WRITE, "DI_S2_DoorClosed", 1, 1, "A. Engineer");
    machine_cmd(&R.m, &wc, R.now, &R.db, &R.card);
    Ev f;
    TEST_ASSERT_TRUE(next_force(&f));
    TEST_ASSERT_EQUAL_INT(FA_SIMULATE, f.act);
    TEST_ASSERT_EQUAL_DOUBLE(1.0, f.val);
    TEST_ASSERT_EQUAL_DOUBLE(0.0, f.was);
    tick(1);
    TEST_ASSERT_EQUAL_UINT8(1, t->v.b); /* the LED: the tag follows the simulated sensor */
    TEST_ASSERT_FALSE(t->flags & F_FORCED);
}

/* ---------------------------------------------------------------- U-38.6 */
static void test_U38_6_force_over_the_websocket_evt_force_audit_line_list_on_connect(void)
{
    Err e = {""};
    TagDB db;
    static EvRing r; /* static: the ring is over 1 MB — more than a Windows thread's stack (as in U-36.8) */
    static CmdQueue q;
    static Machine m;
    memset(&r, 0, sizeof r);
    memset(&q, 0, sizeof q);
    TEST_ASSERT_EQUAL_INT(0, tagdb_load(demo("tags.json"), &A, &db, &e));
    RtConfig cfg;
    TEST_ASSERT_EQUAL_INT(0, cfg_load(demo("config.json"), &cfg, &e));
    static Card card;
    TEST_ASSERT_EQUAL_INT(0, card_open(&card, &cfg, &e));
    IoMap io;
    TEST_ASSERT_EQUAL_INT(0, io_map_bind(&db, &card, &A, &io, &e));
    ValueTriple vt;
    TEST_ASSERT_EQUAL_INT(0, vtri_init(&vt, db.n, &A));
    vtri_publish(&vt, &db, NULL, 0);
    machine_init(&m, &r, 0);
    machine_bind(&m, &db, &card);
    remove("audit_test.log");
    volatile uint32_t cmax = 1000;
    CommConf cc = {17601, "0.4.0-test", 1000, &cmax, &db, &q, &r, &vt, test_log, "SimCard", 1, "audit_test.log", NULL, NULL, NULL, NULL};
    Comm *cm = comm_start(&cc, &e);
    TEST_ASSERT_NOT_NULL_MESSAGE(cm, e.msg);
    os_mutex_init(&g_rx_lock);
    g_n_rx = 0;
    char err[256] = "";
    struct mg_connection *cl = mg_connect_websocket_client("127.0.0.1", 17601, 0, err, sizeof err, "/", NULL, on_rx, on_rx_close, NULL);
    TEST_ASSERT_NOT_NULL_MESSAGE(cl, err);
    TEST_ASSERT_EQUAL_INT(5, wait_rx(cm, 5));
    TEST_ASSERT_NOT_NULL(strstr(g_rx[4], "\"ev\":\"forces\""));

    /* Maintenance, then force the clamp valve — as the studio's N04 sends it */
    send_text(cl, "{\"t\":\"cmd\",\"id\":1,\"op\":\"mode\",\"mode\":\"Maintenance\",\"user\":\"A. Engineer\"}");
    Cmd c;
    TEST_ASSERT_TRUE(wait_cmd(&q, &c));
    machine_cmd(&m, &c, os_now_us(), &db, &card);
    TEST_ASSERT_EQUAL_INT(7, wait_rx(cm, 7)); /* evt machine (Maintenance), res */
    send_text(cl, "{\"t\":\"cmd\",\"id\":2,\"op\":\"force\",\"tag\":11,\"value\":true,\"user\":\"A. Engineer\"}");
    TEST_ASSERT_TRUE(wait_cmd(&q, &c));
    machine_cmd(&m, &c, os_now_us(), &db, &card);
    TEST_ASSERT_EQUAL_INT(10, wait_rx(cm, 10)); /* evt force, evt audit, res */
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(g_rx[7], "{\"t\":\"evt\",\"ev\":\"force\""), g_rx[7]);
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(g_rx[7], "\"tag\":11,\"name\":\"DO_S1_ClampValve\",\"value\":true,\"by\":\"A. Engineer\",\"time\":\""), g_rx[7]);
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(g_rx[8], "\"ev\":\"audit\""), g_rx[8]);
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(g_rx[8], "\"user\":\"A. Engineer\",\"action\":\"force\",\"tag\":\"DO_S1_ClampValve\",\"kind\":\"DO\",\"value\":true,\"was\":false}"), g_rx[8]);
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"res\",\"id\":2,\"ok\":true}", g_rx[9]);

    /* the audit trail: one JSON line in audit.log with the date, the user, the tag and the value */
    char *text = slurp("audit_test.log");
    TEST_ASSERT_NOT_NULL(text);
    TEST_ASSERT_EQUAL_STRING_LEN("{\"time\":\"20", text, 11);
    TEST_ASSERT_NOT_NULL(strstr(text, "\"user\":\"A. Engineer\",\"action\":\"force\",\"tag\":\"DO_S1_ClampValve\",\"kind\":\"DO\",\"value\":true,\"was\":false}\n"));
    TEST_ASSERT_NULL(strchr(strchr(text, '\n') + 1, '\n')); /* exactly one line */
    free(text);

    /* a studio that connects now gets the force in the list */
    g_n_rx = 0;
    struct mg_connection *cl2 = mg_connect_websocket_client("127.0.0.1", 17601, 0, err, sizeof err, "/", NULL, on_rx, on_rx_close, NULL);
    TEST_ASSERT_NOT_NULL_MESSAGE(cl2, err);
    TEST_ASSERT_EQUAL_INT(5, wait_rx(cm, 5));
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(g_rx[4], "\"list\":[{\"tag\":11,\"name\":\"DO_S1_ClampValve\",\"value\":true,\"by\":\"A. Engineer\""), g_rx[4]);

    /* leaving Maintenance: the force ends, audited with why */
    g_n_rx = 0;
    send_text(cl, "{\"t\":\"cmd\",\"id\":3,\"op\":\"mode\",\"mode\":\"Auto\",\"user\":\"A. Engineer\"}");
    TEST_ASSERT_TRUE(wait_cmd(&q, &c));
    machine_cmd(&m, &c, os_now_us(), &db, &card);
    TEST_ASSERT_TRUE(wait_rx(cm, 6) >= 6); /* both clients: evt force (removed), evt audit, … */
    text = slurp("audit_test.log");
    TEST_ASSERT_NOT_NULL(strstr(text, "\"action\":\"unforce\",\"tag\":\"DO_S1_ClampValve\",\"kind\":\"DO\",\"value\":false,\"was\":true,\"why\":\"leaving Maintenance\"}\n"));
    free(text);
    int removed = 0;
    for (int i = 0; i < g_n_rx; i++)
        if (strstr(g_rx[i], "\"ev\":\"force\"") && strstr(g_rx[i], "\"value\":null")) removed++;
    TEST_ASSERT_EQUAL_INT(2, removed);

    mg_close_connection(cl);
    mg_close_connection(cl2);
    comm_stop(cm);
    os_mutex_free(&g_rx_lock);
    card_close(&card);
    remove("audit_test.log");
}
