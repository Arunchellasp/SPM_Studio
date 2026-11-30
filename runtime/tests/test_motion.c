/*
 * Unity tests of step 39 (included by test_runtime.c after test_io.c, whose rig and helpers they use): N05 Motion.
 *   U-39.1 jog only in Manual, never while the program runs, speed limited by the axis spec (vmax) — the studio's words
 *   U-39.2 jog limits: a continuous jog stops at the soft limit and goes no further; a step that would leave them is refused
 *   U-39.3 hold-to-run: a continuous jog stops 300 ms after the last jog command; Halt and leaving Manual stop at once
 *   U-39.4 a step jog moves exactly the step (0.01 … 10)
 *   U-39.5 Home: Homing → homed at the soft limit the tag names; Move to target only when homed
 *   U-39.6 teach a point and move back to it (the roadmap's "done when"); EV_TEACH carries who, the old and the new values
 *   U-39.7 Disabled and ErrorStop (an Abort while moving) refuse moves; Reset error and Enable bring the axis back
 *   U-39.8 a flow's MOVE_ABS goes to the point as taught now
 *   U-39.9 the link: jog decode, evt axes / points / teach, points.json written and read back, the audit line
 */

static Cmd mo_cmd(CmdOp op, const char *tag, double speed, double arg, int dir)
{
    Cmd c = io_cmd(op, tag, 0, speed, "A. Engineer");
    c.arg = arg;
    c.dir = (int8_t)dir;
    return c;
}
static void manual(void)
{
    Cmd c = io_cmd(OP_MODE, NULL, 0, 0, "A. Engineer");
    c.mode = PM_MANUAL;
    TEST_ASSERT_TRUE(io_do(c).ok);
}
static AxisRt *ax_of(const char *name) { return motion_axis(&R.m, id_of(name)); }
static double pos_of(const char *name) { return R.card.ax[R.db.t[id_of(name)].io].pos; }
static void mo_refused(Cmd c, const char *err, const char *msg)
{
    Ev r = io_do(c);
    TEST_ASSERT_FALSE_MESSAGE(r.ok, msg);
    TEST_ASSERT_EQUAL_STRING(err, r.err);
    TEST_ASSERT_EQUAL_STRING(msg, r.msg);
}
static void mo_ok(Cmd c)
{
    Ev r = io_do(c);
    TEST_ASSERT_TRUE_MESSAGE(r.ok, r.msg);
}
/* home both demo axes: X → soft_min 0 (neg_limit), Z → soft_max 120 (pos_limit) */
static void home_all(void)
{
    mo_ok(mo_cmd(OP_HOME, "AX_S1_X", 0, 0, 0));
    mo_ok(mo_cmd(OP_HOME, "AX_S1_Z", 0, 0, 0));
    tick(4000); /* Z: 120 mm at 40 mm/s = 3 s */
    TEST_ASSERT_TRUE(ax_of("AX_S1_X")->homed);
    TEST_ASSERT_TRUE(ax_of("AX_S1_Z")->homed);
}

/* ---------------------------------------------------------------- U-39.1 */
static void test_U39_1_jog_only_in_manual_never_while_running_speed_limited_by_vmax(void)
{
    rig_init();
    TEST_ASSERT_EQUAL_UINT8(2, R.m.n_ax);
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0, 1), "MODE", "jogging only in Manual mode (now Auto)");
    mo_refused(mo_cmd(OP_HOME, "AX_S1_X", 0, 0, 0), "MODE", "homing only in Manual mode (now Auto)");
    mo_refused(mo_cmd(OP_TEACH, "P_S1_Pick", 0, 0, 0), "MODE", "teaching only in Manual mode (now Auto)");
    mo_ok(mo_cmd(OP_HALT, "AX_S1_X", 0, 0, 0)); /* stopping: always */
    manual();
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 500.5, 0, 1), "SPEED", "speed 500.5 is outside 0 … 500 (vmax of AX_S1_X)");
    mo_refused(mo_cmd(OP_JOG, "AX_S1_Z", 0, 0, 1), "SPEED", "speed 0 is outside 0 … 200 (vmax of AX_S1_Z)");
    mo_refused(mo_cmd(OP_JOG, "DO_S1_ClampValve", 10, 0, 1), "NOT_AXIS", "DO_S1_ClampValve is a DO — not an axis");
    mo_refused(mo_cmd(OP_TEACH, "AX_S1_X", 0, 0, 0), "NOT_POINT", "AX_S1_X is a AXIS — not a point");
    Cmd bad = mo_cmd(OP_JOG, NULL, 10, 0, 1);
    bad.tag = 9999;
    mo_refused(bad, "UNKNOWN_TAG", "no tag 9999 in tags.json");
    to_execute(); /* Start in Manual: the program owns the axes */
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0, 1), "STATE", "the program is running (EXECUTE) — Hold or Stop it first");
}

/* ---------------------------------------------------------------- U-39.2 */
static void test_U39_2_jog_limits_continuous_stops_at_the_soft_limit_a_step_beyond_is_refused(void)
{
    rig_init();
    manual();
    /* Z: 0 … 120 mm, at 0 now. Jog + at the full 200 mm/s, the button held (a jog every 100 ms) */
    for (int i = 0; i < 6; i++) {
        mo_ok(mo_cmd(OP_JOG, "AX_S1_Z", 200, 0, 1));
        TEST_ASSERT_EQUAL_STRING("ContinuousMotion", AX_STATE_NAMES[ax_of("AX_S1_Z")->state]);
        tick(100);
    }
    tick(300); /* the last jog would carry on for 300 ms: 0.9 s × 200 mm/s = 180 mm — but it stops at 120 */
    TEST_ASSERT_EQUAL_DOUBLE(120.0, pos_of("AX_S1_Z"));
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_Z")->state]);
    mo_refused(mo_cmd(OP_JOG, "AX_S1_Z", 200, 0, 1), "LIMIT", "AX_S1_Z is at its soft limit 120 — jog the other way");
    mo_refused(mo_cmd(OP_JOG, "AX_S1_Z", 10, 1, 1), "LIMIT", "a step of 1 to 121 would leave the soft limits of AX_S1_Z (0 … 120)");
    mo_ok(mo_cmd(OP_JOG, "AX_S1_Z", 200, 0, -1)); /* the other way: fine */
    tick(50);
    TEST_ASSERT_DOUBLE_WITHIN(1e-6, 110.0, pos_of("AX_S1_Z"));
    /* X at 0 (soft_min): − is refused, both ways */
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0, -1), "LIMIT", "AX_S1_X is at its soft limit 0 — jog the other way");
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0.1, -1), "LIMIT", "a step of 0.1 to -0.1 would leave the soft limits of AX_S1_X (0 … 600)");
}

/* ---------------------------------------------------------------- U-39.3 */
static void test_U39_3_hold_to_run_deadman_300_ms_halt_and_leaving_manual_stop_at_once(void)
{
    rig_init();
    manual();
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 100, 0, 1)); /* one jog, then nothing: the button was let go or the link died */
    tick(299);
    TEST_ASSERT_EQUAL_STRING("ContinuousMotion", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    tick(1);
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    TEST_ASSERT_DOUBLE_WITHIN(0.11, 30.0, pos_of("AX_S1_X")); /* 300 ms at 100 mm/s */
    double p = pos_of("AX_S1_X");
    tick(500);
    TEST_ASSERT_EQUAL_DOUBLE(p, pos_of("AX_S1_X"));
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 100, 0, 1));
    tick(50);
    mo_ok(mo_cmd(OP_HALT, "AX_S1_X", 0, 0, 0)); /* released: the studio sends halt at once */
    p = pos_of("AX_S1_X");
    tick(1);
    TEST_ASSERT_EQUAL_DOUBLE(p, pos_of("AX_S1_X"));
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 100, 0, 1));
    tick(50);
    Cmd md = io_cmd(OP_MODE, NULL, 0, 0, "A. Engineer");
    md.mode = PM_AUTO;
    mo_ok(md);
    p = pos_of("AX_S1_X");
    tick(10);
    TEST_ASSERT_EQUAL_DOUBLE(p, pos_of("AX_S1_X"));
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
}

/* ---------------------------------------------------------------- U-39.4 */
static void test_U39_4_a_step_jog_moves_exactly_the_step(void)
{
    rig_init();
    manual();
    static const double STEPS[] = {10, 1, 0.1, 0.01};
    double want = 0;
    for (int i = 0; i < 4; i++) {
        mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 50, STEPS[i], 1));
        TEST_ASSERT_EQUAL_STRING("DiscreteMotion", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
        mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 50, STEPS[i], 1), "BUSY", "AX_S1_X is moving — a step starts from standstill");
        tick(300);
        want += STEPS[i];
        TEST_ASSERT_DOUBLE_WITHIN(1e-9, want, pos_of("AX_S1_X"));
        TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    }
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 50, 1, -1));
    tick(100);
    TEST_ASSERT_DOUBLE_WITHIN(1e-9, 10.11, pos_of("AX_S1_X"));
}

/* ---------------------------------------------------------------- U-39.5 */
static void test_U39_5_home_to_the_limit_the_tag_names_move_to_target_only_when_homed(void)
{
    rig_init();
    manual();
    mo_refused(mo_cmd(OP_MOVE, "AX_S1_X", 100, 50, 0), "NOT_HOMED", "AX_S1_X is not homed — home it first");
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 500, 30, 1)); /* away from home first */
    tick(100);
    mo_ok(mo_cmd(OP_HOME, "AX_S1_X", 0, 0, 0));
    TEST_ASSERT_EQUAL_STRING("Homing", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0, 1), "BUSY", "AX_S1_X is homing");
    tick(299); /* 30 mm at 100 mm/s (20 % of vmax) */
    TEST_ASSERT_FALSE(ax_of("AX_S1_X")->homed);
    tick(2);
    TEST_ASSERT_TRUE(ax_of("AX_S1_X")->homed);
    TEST_ASSERT_EQUAL_DOUBLE(0.0, pos_of("AX_S1_X")); /* neg_limit → soft_min */
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_refused(mo_cmd(OP_MOVE, "AX_S1_X", 100, 600.5, 0), "LIMIT", "600.5 is outside the soft limits of AX_S1_X (0 … 600)");
    mo_ok(mo_cmd(OP_MOVE, "AX_S1_X", 100, 482.382, 0));
    tick(5000);
    TEST_ASSERT_DOUBLE_WITHIN(1e-6, 482.382, pos_of("AX_S1_X"));
    mo_ok(mo_cmd(OP_HOME, "AX_S1_Z", 0, 0, 0));
    tick(3001);
    TEST_ASSERT_EQUAL_DOUBLE(120.0, pos_of("AX_S1_Z")); /* pos_limit → soft_max */
}

/* ---------------------------------------------------------------- U-39.6 */
static void test_U39_6_teach_a_point_and_move_back_to_it(void)
{
    rig_init();
    manual();
    mo_refused(mo_cmd(OP_TEACH, "P_S1_Pick", 0, 0, 0), "NOT_HOMED", "AX_S1_X is not homed — home it first");
    home_all();
    /* jog to a new pick position: X 0 → 150.25, Z 120 → 80 */
    mo_ok(mo_cmd(OP_MOVE, "AX_S1_X", 500, 150.25, 0));
    mo_ok(mo_cmd(OP_JOG, "AX_S1_Z", 200, 40, -1));
    mo_refused(mo_cmd(OP_TEACH, "P_S1_Pick", 0, 0, 0), "BUSY", "AX_S1_X is moving — teach at standstill");
    tick(1000);
    const PointDef *pd = R.db.t[id_of("P_S1_Pick")].point;
    TEST_ASSERT_EQUAL_FLOAT(120.0f, pd->val[0]);
    TEST_ASSERT_EQUAL_FLOAT(85.5f, pd->val[1]);
    drain();
    Cmd tc = mo_cmd(OP_TEACH, "P_S1_Pick", 0, 0, 0);
    machine_cmd(&R.m, &tc, R.now, &R.db, &R.card);
    Ev e, t, res;
    memset(&t, 0, sizeof t);
    memset(&res, 0, sizeof res);
    while (!evr_pop(&R.ev, &e)) {
        if (e.type == EV_TEACH) t = e;
        if (e.type == EV_RES) res = e;
    }
    TEST_ASSERT_TRUE(res.ok);
    TEST_ASSERT_EQUAL_INT(EV_TEACH, t.type);
    TEST_ASSERT_EQUAL_INT(id_of("P_S1_Pick"), t.tag);
    TEST_ASSERT_EQUAL_STRING("A. Engineer", t.by);
    TEST_ASSERT_EQUAL_UINT8(2, t.pn);
    TEST_ASSERT_EQUAL_FLOAT(150.25f, t.pv[0]);
    TEST_ASSERT_EQUAL_FLOAT(80.0f, t.pv[1]);
    TEST_ASSERT_EQUAL_FLOAT(120.0f, t.pw[0]); /* was: tags.json */
    TEST_ASSERT_EQUAL_FLOAT(85.5f, t.pw[1]);
    TEST_ASSERT_EQUAL_FLOAT(150.25f, pd->val[0]); /* the point now holds the taught position */
    /* go somewhere else, then back to the point */
    mo_ok(mo_cmd(OP_MOVE_POINT, "P_S1_Place", 200, 0, 0));
    tick(2000);
    TEST_ASSERT_DOUBLE_WITHIN(1e-6, 480.0, pos_of("AX_S1_X"));
    TEST_ASSERT_DOUBLE_WITHIN(1e-6, 85.5, pos_of("AX_S1_Z"));
    mo_refused(mo_cmd(OP_MOVE_POINT, "P_S1_Pick", 300, 0, 0), "SPEED", "speed 300 is outside 0 … 200 (vmax of AX_S1_Z)");
    mo_ok(mo_cmd(OP_MOVE_POINT, "P_S1_Pick", 200, 0, 0));
    TEST_ASSERT_EQUAL_STRING("DiscreteMotion", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    tick(2000);
    TEST_ASSERT_DOUBLE_WITHIN(1e-6, 150.25, pos_of("AX_S1_X"));
    TEST_ASSERT_DOUBLE_WITHIN(1e-6, 80.0, pos_of("AX_S1_Z"));
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
}

/* ---------------------------------------------------------------- U-39.7 */
static void test_U39_7_disabled_and_errorstop_refuse_moves_reset_and_enable_bring_it_back(void)
{
    rig_init();
    manual();
    Cmd off = mo_cmd(OP_POWER, "AX_S1_X", 0, 0, 0);
    mo_ok(off);
    TEST_ASSERT_EQUAL_STRING("Disabled", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0, 1), "DISABLED", "AX_S1_X is disabled — enable it first");
    mo_refused(mo_cmd(OP_AXIS_RESET, "AX_S1_X", 0, 0, 0), "NO_ERROR", "AX_S1_X has no error");
    Cmd on = mo_cmd(OP_POWER, "AX_S1_X", 1, 0, 0);
    mo_ok(on);
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    /* Abort while jogging: ErrorStop */
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 100, 0, 1));
    tick(50);
    PackState next;
    TEST_ASSERT_EQUAL_INT(0, pack_abort(R.m.state, &next));
    set_state(&R.m, next, R.now);
    TEST_ASSERT_EQUAL_STRING("ErrorStop", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_Z")->state]); /* Z stood still: no error */
    double p = pos_of("AX_S1_X");
    tick(400);
    TEST_ASSERT_EQUAL_DOUBLE(p, pos_of("AX_S1_X"));
    TEST_ASSERT_EQUAL_STRING("ErrorStop", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_refused(mo_cmd(OP_JOG, "AX_S1_X", 10, 0, 1), "ERROR", "AX_S1_X is in ErrorStop (stopped by Abort while moving) — reset the error first");
    mo_refused(on, "ERROR", "AX_S1_X is in ErrorStop (stopped by Abort while moving) — reset the error first");
    mo_ok(mo_cmd(OP_AXIS_RESET, "AX_S1_X", 0, 0, 0));
    TEST_ASSERT_EQUAL_STRING("Standstill", AX_STATE_NAMES[ax_of("AX_S1_X")->state]);
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 100, 1, 1));
}

/* ---------------------------------------------------------------- U-39.8 */
static void test_U39_8_a_flows_move_abs_goes_to_the_point_as_taught_now(void)
{
    rig_init();
    R.db.t[id_of("P_S1_Pick")].point->val[0] = 222.5f; /* as a teach leaves it */
    const int ax = id_of("AX_S1_X");
    Step s;
    memset(&s, 0, sizeof s);
    s.op = SO_MOVE_ABS;
    s.axis = (uint16_t)ax;
    s.point = (uint16_t)id_of("P_S1_Pick");
    s.spd = 100;
    s.target = 120.0f; /* what the download said */
    FlowInst f;
    memset(&f, 0, sizeof f);
    char why[160] = "";
    TEST_ASSERT_EQUAL_INT(R_BUSY, h_move_abs(&R.m, &f, &s, R.now, why, sizeof why));
    tick(1000);
    TEST_ASSERT_EQUAL_INT(R_DONE, h_move_abs(&R.m, &f, &s, R.now, why, sizeof why));
    TEST_ASSERT_DOUBLE_WITHIN(1e-4, 222.5, pos_of("AX_S1_X"));
    /* a disabled axis: the step refuses (the flow stops with E9001) */
    manual();
    mo_ok(mo_cmd(OP_POWER, "AX_S1_X", 0, 0, 0));
    memset(&f, 0, sizeof f);
    TEST_ASSERT_EQUAL_INT(R_ERR, h_move_abs(&R.m, &f, &s, R.now, why, sizeof why));
    TEST_ASSERT_EQUAL_STRING("AX_S1_X is Disabled", why);
}

/* ---------------------------------------------------------------- U-39.9 */
static void test_U39_9_link_jog_decode_axes_points_teach_events_points_json_and_audit(void)
{
    Msg m;
    const char *j = "{\"t\":\"cmd\",\"id\":4,\"op\":\"jog\",\"tag\":5,\"dir\":-1,\"speed\":12.5,\"step\":0.1,\"user\":\"A. Engineer\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_INT(OP_JOG, m.cmd.op);
    TEST_ASSERT_EQUAL_INT(5, m.cmd.tag);
    TEST_ASSERT_EQUAL_INT(-1, m.cmd.dir);
    TEST_ASSERT_EQUAL_DOUBLE(12.5, m.cmd.value);
    TEST_ASSERT_EQUAL_DOUBLE(0.1, m.cmd.arg);
    msg_free(&m);
    j = "{\"t\":\"cmd\",\"id\":5,\"op\":\"jog\",\"tag\":5,\"dir\":2,\"speed\":1}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("dir must be -1 or 1", m.why);
    j = "{\"t\":\"cmd\",\"id\":6,\"op\":\"move\",\"tag\":5,\"speed\":10,\"target\":\"x\"}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("target must be a number", m.why);
    j = "{\"t\":\"cmd\",\"id\":7,\"op\":\"power\",\"tag\":5,\"on\":false}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_DOUBLE(0.0, m.cmd.value);
    j = "{\"t\":\"cmd\",\"id\":8,\"op\":\"teach\",\"tag\":\"P1\"}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("UNKNOWN_TAG", m.err);

    /* evt axes from the published buffer */
    rig_init();
    manual();
    mo_ok(mo_cmd(OP_JOG, "AX_S1_X", 100, 0, 1));
    tick(100);
    static ValueTriple vt;
    TEST_ASSERT_EQUAL_INT(0, vtri_init(&vt, R.db.n, &A));
    motion_publish(&R.m, &vt);
    vtri_publish(&vt, &R.db, NULL, 0);
    vtri_read(&vt);
    uint8_t n = 0;
    const AxisView *av = vtri_axes(&vt, &n);
    TEST_ASSERT_EQUAL_UINT8(2, n);
    char *s = msg_axes(1, &R.db, av, n);
    TEST_ASSERT_NOT_NULL(strstr(s, "\"name\":\"AX_S1_X\",\"state\":\"ContinuousMotion\",\"pos\":10.000,\"vel\":100.000,\"target\":600.000,"
                                   "\"homed\":false,\"vmax\":500,\"soft_min\":0,\"soft_max\":600,\"err\":\"\""));
    TEST_ASSERT_NOT_NULL(strstr(s, "\"name\":\"AX_S1_Z\",\"state\":\"Standstill\""));
    free(s);

    /* teach → the book (who, when, history) → points.json → read back into fresh tags */
    mo_ok(mo_cmd(OP_HALT, "AX_S1_X", 0, 0, 0));
    tick(1);
    home_all();
    mo_ok(mo_cmd(OP_MOVE, "AX_S1_X", 500, 333.333, 0));
    tick(1000);
    drain();
    Cmd tc = mo_cmd(OP_TEACH, "P_S1_Place", 0, 0, 0);
    machine_cmd(&R.m, &tc, R.now, &R.db, &R.card);
    Ev e, te;
    memset(&te, 0, sizeof te);
    while (!evr_pop(&R.ev, &e))
        if (e.type == EV_TEACH) te = e;
    TEST_ASSERT_EQUAL_INT(EV_TEACH, te.type);
    static PointBook pb;
    remove("points_test.json");
    Err err = {""};
    TEST_ASSERT_EQUAL_INT(0, points_load("points_test.json", &R.db, &pb, &err)); /* no file: fine */
    pb.path = "points_test.json";
    points_teach(&pb, &R.db, &te, "2026-11-30 10:15:00.000");
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, points_save(&pb, &R.db, &err), err.msg);
    const int pl = id_of("P_S1_Place");
    s = msg_teach(2, &R.db, &pb, (uint16_t)pl);
    TEST_ASSERT_NOT_NULL(strstr(s, "\"name\":\"P_S1_Place\",\"values\":{\"AX_S1_X\":333.333,\"AX_S1_Z\":120},\"teach\":true,\"by\":\"A. Engineer\","
                                   "\"at\":\"2026-11-30 10:15:00.000\",\"history\":[{\"values\":{\"AX_S1_X\":480,\"AX_S1_Z\":85.5},\"by\":\"tags.json\",\"at\":\"\"}]"));
    free(s);
    s = msg_points(3, &R.db, &pb);
    TEST_ASSERT_NOT_NULL(strstr(s, "\"ev\":\"points\""));
    TEST_ASSERT_NOT_NULL(strstr(s, "\"name\":\"P_S1_Pick\",\"values\":{\"AX_S1_X\":120,\"AX_S1_Z\":85.5},\"teach\":true,\"by\":null,\"at\":null,\"history\":[]"));
    free(s);
    s = audit_line("2026-11-30 10:15:00.000", &R.db, &te);
    TEST_ASSERT_EQUAL_STRING("{\"time\":\"2026-11-30 10:15:00.000\",\"user\":\"A. Engineer\",\"action\":\"teach\",\"tag\":\"P_S1_Place\",\"kind\":\"POINT\","
                             "\"value\":{\"AX_S1_X\":333.333,\"AX_S1_Z\":120},\"was\":{\"AX_S1_X\":480,\"AX_S1_Z\":85.5}}\n",
                             s);
    free(s);
    free(pb.p);
    /* start-up: points.json replaces the values of tags.json */
    static TagDB db2;
    TEST_ASSERT_EQUAL_INT(0, tagdb_load(demo("tags.json"), &A, &db2, &err));
    TEST_ASSERT_EQUAL_FLOAT(480.0f, db2.t[pl].point->val[0]);
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, points_load("points_test.json", &db2, &pb, &err), err.msg);
    TEST_ASSERT_EQUAL_FLOAT(333.333f, db2.t[pl].point->val[0]);
    TEST_ASSERT_TRUE(pb.p[pl].taught);
    TEST_ASSERT_EQUAL_STRING("A. Engineer", pb.p[pl].by);
    TEST_ASSERT_EQUAL_UINT8(1, pb.p[pl].nh);
    TEST_ASSERT_EQUAL_FLOAT(480.0f, pb.p[pl].h[0].v[0]);
    free(pb.p);
    /* a value outside the soft limits stops the start-up (a wrong point must never be moved to) */
    FILE *fp = fopen("points_test.json", "wb");
    fputs("{\"schema\":\"spm.points/1\",\"points\":{\"P_S1_Place\":{\"values\":{\"AX_S1_X\":700,\"AX_S1_Z\":85.5}}}}", fp);
    fclose(fp);
    TEST_ASSERT_EQUAL_INT(2, points_load("points_test.json", &db2, &pb, &err));
    TEST_ASSERT_EQUAL_STRING("points_test.json: P_S1_Place = 700 is outside the soft limits of AX_S1_X (0 … 600)", err.msg);
    free(pb.p);
    remove("points_test.json");
}
