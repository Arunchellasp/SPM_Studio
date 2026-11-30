/*
 * Unity tests of step 41 (included by test_runtime.c after test_recipe.c, whose rig and helpers they use): N07 Alarms.
 *   U-41.1 the ISA-18.2 state machine of one alarm: Normal → Unack → Acked → Normal · Unack → RTN Unack → Normal ·
 *          raised again → a new ack · first out = the first of a burst
 *   U-41.2 shelving: who may not (no alarm, already, not shelved, minutes 1 … 480 whole), ack refused while shelved,
 *          a shelved alarm that comes again stays shelved
 *   U-41.3 shelving ends by itself: still active → shown again and unacked; gone meanwhile → out of the list
 *   U-41.4 the flood test: SimCard only, 1 … 60 alarms, one first out, their conditions go after 60 s
 *   U-41.5 the link: shelve / unshelve / alarm_flood decode, evt alarm shelve (until = wall ms) / unshelve, the list on connect
 */

static const AlarmEntry *al(const char *code) { return alarm_find(&R.m.alarms, code); }
/* the ISA-18.2 name of an alarm's state, as shared/alarms.ts alarmState */
static const char *isa(const AlarmList *l, const char *code)
{
    const AlarmEntry *a = alarm_find(l, code);
    if (!a) return "normal";
    if (a->shelved) return "shelved";
    if (!a->active) return "rtn_unack";
    return a->acked ? "acked" : "unack";
}
static Cmd al_cmd(CmdOp op, const char *code, double value)
{
    Cmd c = io_cmd(op, NULL, 0, value, "A. Engineer");
    snprintf(c.code, sizeof c.code, "%s", code ? code : "");
    return c;
}

/* ---------------------------------------------------------------- U-41.1 */
static void test_U41_1_isa_18_2_state_machine_and_first_out(void)
{
    static AlarmList l;
    memset(&l, 0, sizeof l);
    TEST_ASSERT_EQUAL_STRING("normal", isa(&l, "E1202"));
    alarm_apply(&l, AL_RAISE, "E1202", "plasma", 1, "1");
    TEST_ASSERT_EQUAL_STRING("unack", isa(&l, "E1202"));
    TEST_ASSERT_TRUE(alarm_find(&l, "E1202")->first_out);
    alarm_apply(&l, AL_RAISE, "W0310", "glue", 3, "2"); /* E1202 still active: W0310 is not the first */
    TEST_ASSERT_FALSE(alarm_find(&l, "W0310")->first_out);
    alarm_apply(&l, AL_ACK, "E1202", NULL, 0, "3");
    TEST_ASSERT_EQUAL_STRING("acked", isa(&l, "E1202"));
    alarm_apply(&l, AL_CLEAR, "E1202", NULL, 0, "4");
    TEST_ASSERT_EQUAL_STRING("normal", isa(&l, "E1202")); /* acked + gone: Normal */
    alarm_apply(&l, AL_CLEAR, "W0310", NULL, 0, "5");
    TEST_ASSERT_EQUAL_STRING("rtn_unack", isa(&l, "W0310")); /* gone, nobody acknowledged it */
    alarm_apply(&l, AL_RAISE, "W0310", "glue", 3, "6");
    TEST_ASSERT_EQUAL_STRING("unack", isa(&l, "W0310"));
    TEST_ASSERT_TRUE(alarm_find(&l, "W0310")->first_out); /* the only active one again */
    alarm_apply(&l, AL_CLEAR, "W0310", NULL, 0, "7");
    alarm_apply(&l, AL_ACK, "W0310", NULL, 0, "8");
    TEST_ASSERT_EQUAL_STRING("normal", isa(&l, "W0310"));
    TEST_ASSERT_EQUAL_UINT16(0, l.n);
}

/* ---------------------------------------------------------------- U-41.2 */
static void test_U41_2_shelving_rules_ack_refused_while_shelved(void)
{
    rig_init();
    alarm_apply(&R.m.alarms, AL_RAISE, "W0310", "glue", 3, NULL);
    Ev r = io_do(al_cmd(OP_SHELVE, "NOPE", 60));
    TEST_ASSERT_EQUAL_STRING("no alarm NOPE in the list", r.msg);
    r = io_do(al_cmd(OP_SHELVE, "W0310", 0));
    TEST_ASSERT_EQUAL_STRING("VALUE", r.err);
    TEST_ASSERT_EQUAL_STRING("shelve for 1 … 480 whole minutes (8 h at most)", r.msg);
    TEST_ASSERT_FALSE(io_do(al_cmd(OP_SHELVE, "W0310", 481)).ok);
    TEST_ASSERT_FALSE(io_do(al_cmd(OP_SHELVE, "W0310", 1.5)).ok);
    r = io_do(al_cmd(OP_UNSHELVE, "W0310", 0));
    TEST_ASSERT_EQUAL_STRING("W0310 is not shelved", r.msg);
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_SHELVE, "W0310", 60)).ok);
    TEST_ASSERT_EQUAL_STRING("shelved", isa(&R.m.alarms, "W0310"));
    TEST_ASSERT_EQUAL_STRING("A. Engineer", al("W0310")->by);
    r = io_do(al_cmd(OP_SHELVE, "W0310", 60));
    TEST_ASSERT_EQUAL_STRING("W0310 is shelved already (by A. Engineer)", r.msg);
    r = io_do(al_cmd(OP_ACK, "W0310", 0));
    TEST_ASSERT_EQUAL_STRING("ALARM", r.err);
    TEST_ASSERT_EQUAL_STRING("W0310 is shelved — unshelve it first", r.msg);
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_UNSHELVE, "W0310", 0)).ok);
    TEST_ASSERT_EQUAL_STRING("unack", isa(&R.m.alarms, "W0310")); /* shown again: needs an ack */
    /* a shelved alarm that comes again stays shelved */
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_SHELVE, "W0310", 60)).ok);
    alarm_apply(&R.m.alarms, AL_RAISE, "W0310", "glue", 3, NULL);
    TEST_ASSERT_EQUAL_STRING("shelved", isa(&R.m.alarms, "W0310"));
    TEST_ASSERT_TRUE(al("W0310")->active);
}

/* ---------------------------------------------------------------- U-41.3 */
static void test_U41_3_shelving_ends_by_itself(void)
{
    rig_init();
    alarm_apply(&R.m.alarms, AL_RAISE, "W0310", "glue", 3, NULL);
    alarm_apply(&R.m.alarms, AL_ACK, "W0310", NULL, 0, NULL);
    alarm_apply(&R.m.alarms, AL_RAISE, "E1202", "plasma", 1, NULL);
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_SHELVE, "W0310", 1)).ok);
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_SHELVE, "E1202", 2)).ok);
    alarm_apply(&R.m.alarms, AL_CLEAR, "E1202", NULL, 0, NULL); /* E1202's condition goes while shelved */
    drain();
    tick(59999);
    TEST_ASSERT_EQUAL_STRING("shelved", isa(&R.m.alarms, "W0310"));
    tick(2);
    TEST_ASSERT_EQUAL_STRING("unack", isa(&R.m.alarms, "W0310")); /* still active: back, and it needs a new ack */
    Ev e, un;
    memset(&un, 0, sizeof un);
    while (!evr_pop(&R.ev, &e))
        if (e.type == EV_ALARM && e.act == AL_UNSHELVE) un = e;
    TEST_ASSERT_EQUAL_STRING("W0310", un.code);
    TEST_ASSERT_EQUAL_STRING("expired", un.by);
    tick(60001);
    TEST_ASSERT_EQUAL_STRING("normal", isa(&R.m.alarms, "E1202")); /* gone meanwhile: out of the list */
}

/* ---------------------------------------------------------------- U-41.4 */
static void test_U41_4_flood_test_simcard_only_one_first_out_conditions_go_after_60_s(void)
{
    rig_init();
    Ev r = io_do(al_cmd(OP_ALARM_FLOOD, NULL, 61));
    TEST_ASSERT_EQUAL_STRING("a flood of 1 … 60 alarms", r.msg);
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_ALARM_FLOOD, NULL, 25)).ok);
    TEST_ASSERT_EQUAL_UINT16(25, R.m.alarms.n);
    int first = 0, p[5] = {0};
    for (uint16_t i = 0; i < R.m.alarms.n; i++) {
        first += R.m.alarms.a[i].first_out;
        p[R.m.alarms.a[i].priority % 5]++;
    }
    TEST_ASSERT_EQUAL_INT(1, first);
    TEST_ASSERT_TRUE(R.m.alarms.a[0].first_out);
    TEST_ASSERT_EQUAL_STRING("F0001", R.m.alarms.a[0].code);
    TEST_ASSERT_EQUAL_STRING("Flood test alarm 1 of the SimCard (station 1)", R.m.alarms.a[0].text);
    TEST_ASSERT_EQUAL_INT(7, p[1]); /* priorities 1 … 4 in turn */
    TEST_ASSERT_EQUAL_INT(6, p[4]);
    drain();
    tick(60001);
    TEST_ASSERT_EQUAL_STRING("rtn_unack", isa(&R.m.alarms, "F0025")); /* the condition went; the ack is still to do */
    TEST_ASSERT_TRUE(io_do(al_cmd(OP_ACK, "F0025", 0)).ok);
    TEST_ASSERT_EQUAL_STRING("normal", isa(&R.m.alarms, "F0025"));
    /* not the SimCard: refused */
    static CardVt other;
    other = *R.card.vt;
    other.name = "GTS";
    const CardVt *was = R.card.vt;
    R.card.vt = &other;
    r = io_do(al_cmd(OP_ALARM_FLOOD, NULL, 5));
    R.card.vt = was;
    TEST_ASSERT_EQUAL_STRING("SIM_ONLY", r.err);
    TEST_ASSERT_EQUAL_STRING("the alarm flood test runs on the SimCard only", r.msg);
}

/* ---------------------------------------------------------------- U-41.5 */
static void test_U41_5_link_shelve_decode_evt_shelve_until_list_on_connect(void)
{
    Msg m;
    const char *j = "{\"t\":\"cmd\",\"id\":3,\"op\":\"shelve\",\"code\":\"W0310\",\"minutes\":60,\"user\":\"A. Engineer\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_INT(OP_SHELVE, m.cmd.op);
    TEST_ASSERT_EQUAL_STRING("W0310", m.cmd.code);
    TEST_ASSERT_EQUAL_DOUBLE(60.0, m.cmd.value);
    j = "{\"t\":\"cmd\",\"id\":3,\"op\":\"shelve\",\"code\":\"W0310\",\"minutes\":\"1h\"}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("minutes must be a number", m.why);
    j = "{\"t\":\"cmd\",\"id\":4,\"op\":\"alarm_flood\",\"count\":25}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_DOUBLE(25.0, m.cmd.value);
    j = "{\"t\":\"cmd\",\"id\":5,\"op\":\"unshelve\",\"code\":\"W0310\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_INT(OP_UNSHELVE, m.cmd.op);

    Ev e;
    memset(&e, 0, sizeof e);
    e.type = EV_ALARM;
    e.act = AL_SHELVE;
    snprintf(e.code, sizeof e.code, "W0310");
    snprintf(e.by, sizeof e.by, "A. Engineer");
    e.val = 60;
    char *s = msg_alarm(1000, &e, "12:00:00");
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"evt\",\"ts\":1000,\"ev\":\"alarm\",\"act\":\"shelve\",\"code\":\"W0310\",\"time\":\"12:00:00\",\"by\":\"A. Engineer\","
                             "\"minutes\":60,\"until\":3601000}",
                             s);
    free(s);
    e.act = AL_UNSHELVE;
    snprintf(e.by, sizeof e.by, "expired");
    s = msg_alarm(3601000, &e, "13:00:00");
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"evt\",\"ts\":3601000,\"ev\":\"alarm\",\"act\":\"unshelve\",\"code\":\"W0310\",\"time\":\"13:00:00\",\"by\":\"expired\"}", s);
    free(s);
    /* the comm side's list: since = wall ms of the raise, shelved with wall until */
    static AlarmList l;
    memset(&l, 0, sizeof l);
    alarm_apply(&l, AL_RAISE, "W0310", "glue", 3, "12:00:00");
    ((AlarmEntry *)alarm_find(&l, "W0310"))->since = 500;
    alarm_shelve(&l, "W0310", 3601000, "A. Engineer");
    s = msg_alarms(7, &l);
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"evt\",\"ts\":7,\"ev\":\"alarms\",\"list\":[{\"code\":\"W0310\",\"text\":\"glue\",\"priority\":3,\"time\":\"12:00:00\","
                             "\"acked\":false,\"active\":true,\"first_out\":true,\"since\":500,\"shelved\":{\"by\":\"A. Engineer\",\"until\":3601000}}]}",
                             s);
    free(s);
}
