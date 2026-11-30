/*
 * Unity tests of step 42 (included by test_runtime.c after test_alarm.c; the rig of test_flow.c): N08 Trace.
 *   U-42.1 what can be traced: 1 … 8 signals; a tag with one value (DI DO AI AO REG RECIPE), an AXIS (its position);
 *          not a TIMER, UDT, POINT …; unknown tags — in the studio's words
 *   U-42.2 every cycle one sample: seq without a gap, t in µs from the start, the values as the program and the card
 *          see them, the step of a flow, the cycle time — the demo flow traced for 3 s
 *   U-42.3 the ring: a full ring drops the sample (counted) and the studio sees the gap in seq; the binary frame,
 *          byte for byte (Software implementation › 'trace': [seq u32][t u32][n × f32], little-endian)
 *   U-42.4 the RT command: trace_start numbers each trace (gen), restarts seq and t; a step of a flow the program does
 *          not have is refused; trace_stop stops sampling
 *   U-42.5 the link: trace_start decode and what it refuses, res with gen, binary frames over the WebSocket; the trace stops
 *          when the last studio goes
 */

static Trace T42;
static TraceRing TR42;
static void trace_rig(void)
{
    rig_init();
    memset(&T42, 0, sizeof T42);
    memset(&TR42, 0, sizeof TR42);
    T42.ring = &TR42;
    R.m.trace = &T42;
}
static Cmd tr_cmd(const char *const *tags, int nt, const uint16_t *steps, int ns, int cycle)
{
    Cmd c;
    memset(&c, 0, sizeof c);
    c.op = OP_TRACE_START;
    c.id = 42;
    c.tag = -1;
    snprintf(c.user, sizeof c.user, "A. Engineer");
    for (int i = 0; i < nt; i++) c.sig[c.nsig++] = (TraceSig){TK_TAG, (uint16_t)id_of(tags[i])};
    for (int i = 0; i < ns; i++) c.sig[c.nsig++] = (TraceSig){TK_STEP, steps[i]};
    if (cycle) c.sig[c.nsig++] = (TraceSig){TK_CYCLE, 0};
    return c;
}
/* one RT cycle with the trace sample, as rt_cycle does it */
static void tick_traced(int n)
{
    for (int i = 0; i < n; i++) {
        tick(1);
        trace_sample(&R.m, R.now, 1000);
    }
}
static Ev tr_do(Cmd c)
{
    Ev e, res;
    memset(&res, 0, sizeof res);
    machine_cmd(&R.m, &c, R.now, &R.db, &R.card);
    while (!evr_pop(&R.ev, &e))
        if (e.type == EV_RES) res = e;
    return res;
}

/* ---------------------------------------------------------------- U-42.1 */
static void test_U42_1_what_can_be_traced(void)
{
    trace_rig();
    char err[12], why[200];
    const char *ok[] = {"DI_S1_PartPresent", "DO_S1_ClampValve", "AI_Sealer_Temp", "AO_Dispense_Pressure", "R_PartCount", "RP_SealTime", "AX_S1_X"};
    Cmd c = tr_cmd(ok, 7, NULL, 0, 1);
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, trace_check(&c, &R.db, err, why), why);
    TEST_ASSERT_EQUAL_INT(8, c.nsig);
    TEST_ASSERT_EQUAL_INT(TK_TAG, c.sig[0].kind);
    TEST_ASSERT_EQUAL_INT(TK_AXIS, c.sig[6].kind); /* an axis: its position */
    TEST_ASSERT_EQUAL_INT(TK_CYCLE, c.sig[7].kind);

    const char *timer[] = {"T_S1_ClampDwell"};
    c = tr_cmd(timer, 1, NULL, 0, 0);
    TEST_ASSERT_EQUAL_INT(1, trace_check(&c, &R.db, err, why));
    TEST_ASSERT_EQUAL_STRING("NOT_SIGNAL", err);
    TEST_ASSERT_EQUAL_STRING("T_S1_ClampDwell is a TIMER structure — it has no single value to trace", why);
    const char *udt[] = {"CY_S1_Clamp"};
    c = tr_cmd(udt, 1, NULL, 0, 0);
    TEST_ASSERT_EQUAL_INT(1, trace_check(&c, &R.db, err, why));
    TEST_ASSERT_EQUAL_STRING("CY_S1_Clamp is a UDT structure — it has no single value to trace", why);
    const char *pt[] = {"P_S1_Pick"};
    c = tr_cmd(pt, 1, NULL, 0, 0);
    TEST_ASSERT_EQUAL_INT(1, trace_check(&c, &R.db, err, why));
    TEST_ASSERT_NOT_NULL(strstr(why, "P_S1_Pick is a POINT"));
    c = tr_cmd(NULL, 0, NULL, 0, 0);
    TEST_ASSERT_EQUAL_INT(1, trace_check(&c, &R.db, err, why));
    TEST_ASSERT_EQUAL_STRING("VALUE", err);
    TEST_ASSERT_EQUAL_STRING("trace 1 … 8 signals (asked for 0)", why);
    c = tr_cmd(ok, 1, NULL, 0, 0);
    c.sig[0].ref = 999;
    TEST_ASSERT_EQUAL_INT(1, trace_check(&c, &R.db, err, why));
    TEST_ASSERT_EQUAL_STRING("UNKNOWN_TAG", err);
    TEST_ASSERT_EQUAL_STRING("no tag 999 in tags.json", why);
}

/* ---------------------------------------------------------------- U-42.2 */
static void test_U42_2_every_cycle_one_sample_values_step_cycle_time(void)
{
    trace_rig();
    Err e = {""};
    Prog *p = NULL;
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, prog_load_file(demo("program.rt.json"), &R.db, &p, &e), e.msg);
    machine_start_program(&R.m, p, R.now);
    to_execute();
    char err[12], why[200];
    const char *tags[] = {"DO_S1_ClampValve", "DI_S1_ClampClosed", "AX_S1_X"};
    const uint16_t steps[] = {0};
    Cmd c = tr_cmd(tags, 3, steps, 1, 1);
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, trace_check(&c, &R.db, err, why), why);
    Ev res = tr_do(c);
    TEST_ASSERT_EQUAL_UINT8(1, res.ok);
    TEST_ASSERT_EQUAL_UINT32(1, res.gen);
    const Tag *valve = &R.db.t[id_of("DO_S1_ClampValve")], *closed = &R.db.t[id_of("DI_S1_ClampClosed")];
    uint32_t n = 0, seen_steps = 0, valve_on = 0;
    float last_step = -2.0f, x_min = 1e9f, x_max = -1e9f;
    TraceSample s;
    memset(&s, 0, sizeof s);
    for (int ms = 0; ms < 3000; ms++) {
        tick_traced(1);
        TEST_ASSERT_EQUAL_INT(0, trace_pop(&TR42, &s)); /* exactly one per cycle */
        TEST_ASSERT_EQUAL_INT(1, trace_pop(&TR42, &s)); /* and only one */
        TEST_ASSERT_EQUAL_UINT32(n, s.seq);
        TEST_ASSERT_EQUAL_UINT32(1000u * (n + 1u), s.t); /* µs since trace_start */
        TEST_ASSERT_EQUAL_UINT8(5, s.n);
        TEST_ASSERT_EQUAL_FLOAT(R.card.dout[valve->io] ? 1.0f : 0.0f, s.v[0]); /* what the card gets */
        TEST_ASSERT_EQUAL_FLOAT(closed->v.b ? 1.0f : 0.0f, s.v[1]);             /* what the program sees */
        TEST_ASSERT_EQUAL_FLOAT((float)R.card.ax[R.db.t[id_of("AX_S1_X")].io].pos, s.v[2]);
        TEST_ASSERT_EQUAL_FLOAT((float)R.m.inst[0].pc, s.v[3]);
        TEST_ASSERT_EQUAL_FLOAT(1000.0f, s.v[4]); /* the cycle time, µs */
        if (s.v[3] != last_step) seen_steps++;
        last_step = s.v[3];
        valve_on += s.v[0] > 0.5f;
        if (s.v[2] < x_min) x_min = s.v[2];
        if (s.v[2] > x_max) x_max = s.v[2];
        n++;
    }
    printf("trace of the demo flow: %u samples, %u step changes, valve on %u ms, X %.1f … %.1f mm\n", n, seen_steps, valve_on, (double)x_min,
           (double)x_max);
    TEST_ASSERT_TRUE(seen_steps >= 9); /* a whole demo cycle takes ~2 s: every step shows */
    TEST_ASSERT_TRUE(valve_on > 0 && valve_on < 3000);
    TEST_ASSERT_TRUE(x_max - x_min > 100.0f); /* the axis moved between the points */
    TEST_ASSERT_EQUAL_UINT32(0, TR42.dropped);
    free(R.m.prog);
}

/* ---------------------------------------------------------------- U-42.3 */
static uint32_t get32(const uint8_t *q) { return (uint32_t)q[0] | (uint32_t)q[1] << 8 | (uint32_t)q[2] << 16 | (uint32_t)q[3] << 24; }
static void test_U42_3_full_ring_drops_counted_gap_visible_binary_frame(void)
{
    trace_rig();
    const char *tags[] = {"DI_S1_PartPresent"};
    TEST_ASSERT_EQUAL_UINT8(1, tr_do(tr_cmd(tags, 1, NULL, 0, 1)).ok);
    tick_traced(TRACE_RING + 5); /* nobody reads: the last 5 do not fit */
    TEST_ASSERT_EQUAL_UINT32(5, TR42.dropped);
    TraceSample s;
    memset(&s, 0, sizeof s);
    for (int i = 0; i < TRACE_RING; i++) TEST_ASSERT_EQUAL_INT(0, trace_pop(&TR42, &s));
    TEST_ASSERT_EQUAL_UINT32(TRACE_RING - 1, s.seq);
    tick_traced(1);
    TEST_ASSERT_EQUAL_INT(0, trace_pop(&TR42, &s));
    TEST_ASSERT_EQUAL_UINT32(TRACE_RING + 5, s.seq); /* seq went on: the studio counts 5 missing */

    TraceSample two[2];
    memset(two, 0, sizeof two);
    two[0] = (TraceSample){7, 100, 1000, 2, {1.0f, 1234.5f}};
    two[1] = (TraceSample){7, 101, 2010, 2, {0.0f, -0.25f}};
    uint8_t buf[64];
    TEST_ASSERT_EQUAL_UINT(0, trace_frame(two, 2, 3, buf, 40)); /* 16 + 2 × 16 = 48 bytes do not fit in 40 */
    TEST_ASSERT_EQUAL_UINT(48, trace_frame(two, 2, 3, buf, sizeof buf));
    TEST_ASSERT_EQUAL_UINT8('T', buf[0]);
    TEST_ASSERT_EQUAL_UINT8('R', buf[1]);
    TEST_ASSERT_EQUAL_UINT8(1, buf[2]); /* version */
    TEST_ASSERT_EQUAL_UINT8(2, buf[3]); /* signals */
    TEST_ASSERT_EQUAL_UINT32(7, get32(buf + 4));
    TEST_ASSERT_EQUAL_UINT32(2, get32(buf + 8));
    TEST_ASSERT_EQUAL_UINT32(3, get32(buf + 12));
    TEST_ASSERT_EQUAL_UINT32(100, get32(buf + 16));
    TEST_ASSERT_EQUAL_UINT32(1000, get32(buf + 20));
    TEST_ASSERT_EQUAL_UINT32(0x3F800000u, get32(buf + 24)); /* 1.0f */
    TEST_ASSERT_EQUAL_UINT32(0x449A5000u, get32(buf + 28)); /* 1234.5f */
    TEST_ASSERT_EQUAL_UINT32(101, get32(buf + 32));
    TEST_ASSERT_EQUAL_UINT32(2010, get32(buf + 36));
    TEST_ASSERT_EQUAL_UINT32(0xBE800000u, get32(buf + 44)); /* -0.25f */
}

/* ---------------------------------------------------------------- U-42.4 */
static void test_U42_4_trace_start_numbers_restarts_refuses_a_missing_flow_stop_stops(void)
{
    trace_rig();
    const uint16_t steps[] = {0};
    Ev r = tr_do(tr_cmd(NULL, 0, steps, 1, 0));
    TEST_ASSERT_EQUAL_UINT8(0, r.ok);
    TEST_ASSERT_EQUAL_STRING("VALUE", r.err);
    TEST_ASSERT_EQUAL_STRING("no program in the runtime — no steps to trace", r.msg);
    Err e = {""};
    Prog *p = NULL;
    TEST_ASSERT_EQUAL_INT(0, prog_load_file(demo("program.rt.json"), &R.db, &p, &e));
    machine_start_program(&R.m, p, R.now);
    drain();
    const uint16_t two[] = {1};
    r = tr_do(tr_cmd(NULL, 0, two, 1, 0));
    TEST_ASSERT_EQUAL_STRING("no flow 1 in the program (it has 1: 0 … 0)", r.msg);
    TEST_ASSERT_EQUAL_UINT8(0, T42.on);

    r = tr_do(tr_cmd(NULL, 0, NULL, 0, 1));
    TEST_ASSERT_EQUAL_UINT32(1, r.gen);
    tick_traced(10);
    r = tr_do(tr_cmd(NULL, 0, steps, 1, 1)); /* again: trace 2, seq and t from 0 */
    TEST_ASSERT_EQUAL_UINT32(2, r.gen);
    tick_traced(3);
    TraceSample s;
    memset(&s, 0, sizeof s);
    int n1 = 0, n2 = 0;
    while (!trace_pop(&TR42, &s)) {
        if (s.gen == 1) n1++;
        else {
            TEST_ASSERT_EQUAL_UINT32((uint32_t)n2, s.seq);
            TEST_ASSERT_EQUAL_UINT32(1000u * (uint32_t)(n2 + 1), s.t);
            TEST_ASSERT_EQUAL_UINT8(2, s.n);
            n2++;
        }
    }
    TEST_ASSERT_EQUAL_INT(10, n1);
    TEST_ASSERT_EQUAL_INT(3, n2);
    Cmd stop;
    memset(&stop, 0, sizeof stop);
    stop.op = OP_TRACE_STOP;
    TEST_ASSERT_EQUAL_UINT8(1, tr_do(stop).ok);
    tick_traced(5);
    TEST_ASSERT_EQUAL_INT(1, trace_pop(&TR42, &s)); /* nothing sampled any more */
    TEST_ASSERT_EQUAL_UINT8(1, tr_do(stop).ok);       /* stopping a stopped trace is fine */
    free(R.m.prog);
}

/* ---------------------------------------------------------------- U-42.5 */
static int g_bin_frames;
static uint32_t g_bin_samples, g_bin_next, g_bin_gaps, g_bin_gen;
static int on_rx_bin(struct mg_connection *conn, int bits, char *data, size_t len, void *user)
{
    if ((bits & 0x0f) != MG_WEBSOCKET_OPCODE_BINARY) return on_rx(conn, bits, data, len, user);
    const uint8_t *q = (const uint8_t *)data;
    if (len < TRACE_HDR || q[0] != 'T' || q[1] != 'R') return 1;
    uint32_t count = get32(q + 8), rec = 8u + 4u * q[3];
    os_mutex_lock(&g_rx_lock);
    g_bin_frames++;
    g_bin_gen = get32(q + 4);
    for (uint32_t k = 0; k < count && TRACE_HDR + rec * (k + 1) <= len; k++) {
        uint32_t seq = get32(q + TRACE_HDR + rec * k);
        if (seq != g_bin_next) g_bin_gaps += seq - g_bin_next;
        g_bin_next = seq + 1;
        g_bin_samples++;
    }
    os_mutex_unlock(&g_rx_lock);
    return 1;
}
static void test_U42_5_link_decode_res_gen_binary_frames_stop_on_last_close(void)
{
    Msg m;
    const char *in = "{\"t\":\"cmd\",\"id\":1,\"op\":\"trace_start\",\"tags\":[9,2],\"steps\":[0],\"cycle\":true,\"user\":\"A\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(in, strlen(in), &m));
    TEST_ASSERT_EQUAL_INT(OP_TRACE_START, m.cmd.op);
    TEST_ASSERT_EQUAL_UINT8(4, m.cmd.nsig);
    TEST_ASSERT_EQUAL_UINT16(9, m.cmd.sig[0].ref);
    TEST_ASSERT_EQUAL_INT(TK_STEP, m.cmd.sig[2].kind);
    TEST_ASSERT_EQUAL_INT(TK_CYCLE, m.cmd.sig[3].kind);
    msg_free(&m);
    struct { const char *in, *err, *why; } bad[] = {
        {"{\"t\":\"cmd\",\"id\":1,\"op\":\"trace_start\"}", "VALUE", "trace 1 … 8 signals (asked for 0)"},
        {"{\"t\":\"cmd\",\"id\":1,\"op\":\"trace_start\",\"tags\":[1,2,3,4,5,6,7,8,9]}", "VALUE", "trace 1 … 8 signals (asked for 9)"},
        {"{\"t\":\"cmd\",\"id\":1,\"op\":\"trace_start\",\"tags\":[\"DI_X\"]}", "UNKNOWN_TAG", "no tag DI_X in tags.json"},
        {"{\"t\":\"cmd\",\"id\":1,\"op\":\"trace_start\",\"steps\":[32]}", "VALUE", "steps are flow numbers 0 … 31"},
        {"{\"t\":\"cmd\",\"id\":1,\"op\":\"trace_start\",\"tags\":3}", "VALUE", "tags and steps must be lists of numbers, cycle true or false"},
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        TEST_ASSERT_EQUAL_INT_MESSAGE(MSG_BAD_CMD, msg_decode(bad[i].in, strlen(bad[i].in), &m), bad[i].in);
        TEST_ASSERT_EQUAL_STRING(bad[i].err, m.err);
        TEST_ASSERT_EQUAL_STRING(bad[i].why, m.why);
        msg_free(&m);
    }
    Ev ev;
    memset(&ev, 0, sizeof ev);
    ev.id = 5;
    ev.ok = 1;
    ev.gen = 3;
    char *res = msg_res(&ev);
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"res\",\"id\":5,\"ok\":true,\"gen\":3}", res);
    free(res);

    /* over the WebSocket: binary frames, every sample once, then the studio goes and the trace stops */
    static CmdQueue q;
    static EvRing r;
    static Machine mm;
    static TraceRing ring;
    static Trace tr;
    memset(&q, 0, sizeof q);
    memset(&r, 0, sizeof r);
    memset(&ring, 0, sizeof ring);
    memset(&tr, 0, sizeof tr);
    os_mutex_init(&g_rx_lock);
    g_n_rx = 0;
    TagDB db;
    Err e = {""};
    TEST_ASSERT_EQUAL_INT(0, tagdb_load(demo("tags.json"), &A, &db, &e));
    ValueTriple vt;
    TEST_ASSERT_EQUAL_INT(0, vtri_init(&vt, db.n, &A));
    vtri_publish(&vt, &db, NULL, 0);
    machine_init(&mm, &r, 0);
    mm.db = &db;
    tr.ring = &ring;
    mm.trace = &tr;
    volatile uint32_t cmax = 1000;
    CommConf cc = {17642, "0.8.0-test", 1000, &cmax, &db, &q, &r, &vt, test_log, "SimCard", 1, NULL, NULL, NULL, &ring, NULL};
    Comm *cm = comm_start(&cc, &e);
    TEST_ASSERT_NOT_NULL_MESSAGE(cm, e.msg);
    char err[256] = "";
    struct mg_connection *cl = mg_connect_websocket_client("127.0.0.1", 17642, 0, err, sizeof err, "/", NULL, on_rx_bin, on_rx_close, NULL);
    TEST_ASSERT_NOT_NULL_MESSAGE(cl, err);
    TEST_ASSERT_EQUAL_INT(5, wait_rx(cm, 5));
    send_text(cl, "{\"t\":\"cmd\",\"id\":31,\"op\":\"trace_start\",\"tags\":[8],\"cycle\":true,\"user\":\"A. Engineer\"}");
    Cmd c;
    TEST_ASSERT_TRUE(wait_cmd(&q, &c));
    TEST_ASSERT_EQUAL_INT(OP_TRACE_START, c.op);
    machine_cmd(&mm, &c, 1000000, &db, NULL);
    TEST_ASSERT_EQUAL_INT(6, wait_rx(cm, 6));
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"res\",\"id\":31,\"ok\":true,\"gen\":1}", g_rx[5]);
    send_text(cl, "{\"t\":\"cmd\",\"id\":32,\"op\":\"trace_start\",\"tags\":[19],\"user\":\"A\"}"); /* a TIMER: answered on the comm side */
    TEST_ASSERT_EQUAL_INT(7, wait_rx(cm, 7));
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"res\",\"id\":32,\"ok\":false,\"err\":\"NOT_SIGNAL\",\"msg\":\"T_S1_ClampDwell is a TIMER structure — it has no single value to trace\"}", g_rx[6]);
    for (int ms = 0; ms < 2000; ms++) { /* 2 s of cycles, the pump between them as the main thread does */
        trace_sample(&mm, 1000000u + 1000u * (uint64_t)(ms + 1), 1000);
        if (ms % 3 == 0) comm_pump(cm);
    }
    for (int k = 0; k < 200; k++) {
        comm_pump(cm);
        os_mutex_lock(&g_rx_lock);
        uint32_t got = g_bin_samples;
        os_mutex_unlock(&g_rx_lock);
        if (got >= 2000) break;
        os_sleep_ms(5);
    }
    printf("trace over the WebSocket: %u samples in %d binary frames, %u missing\n", g_bin_samples, g_bin_frames, g_bin_gaps);
    TEST_ASSERT_EQUAL_UINT32(2000, g_bin_samples);
    TEST_ASSERT_EQUAL_UINT32(0, g_bin_gaps);
    TEST_ASSERT_EQUAL_UINT32(1, g_bin_gen);
    TEST_ASSERT_TRUE(g_bin_frames >= 4 && g_bin_frames <= 400); /* batched, not one per sample */
    mg_close_connection(cl);
    int stopped = 0;
    for (int k = 0; k < 200 && !stopped; k++) {
        if (!cmdq_pop(&q, &c) && c.op == OP_TRACE_STOP) stopped = 1;
        os_sleep_ms(5);
    }
    TEST_ASSERT_TRUE(stopped); /* the last studio went: the RT cycle is told to stop */
    comm_stop(cm);
    os_mutex_free(&g_rx_lock);
}
