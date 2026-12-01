/*
 * Unity tests of step 45 (included by test_runtime.c): function plugins (spm_api.h).
 *   U-45.1 plugin load: the demo's seal plugin, its signature; wrong API version, no spm_register, a bad signature refused
 *   U-45.2 CALL in the step table: bound by name, every argument against the signature, in words
 *   U-45.3 SealCycle from a flow on the SimCard: heater on, the jaw heats (sim.heaters), seal time held, heater off, flow on
 *   U-45.4 what a function may not do: write an input → the step fails with the reason; SPM_ERR → E9001 + its why
 * Plugins are built next to the tests (CMake: SPM_PLUGIN_DIR/good, old, none, badsig).
 */

static const char *pdir(const char *sub)
{
    static char p[600];
    snprintf(p, sizeof p, "%s/%s", SPM_PLUGIN_DIR, sub);
    return p;
}
static void funcs_reset(void)
{
    memset(&g_funcs, 0, sizeof g_funcs);
}

/* ---------------------------------------------------------------- U-45.1 */
static void test_U45_1_plugin_load_and_version_check(void)
{
    Err e = {""};
    funcs_reset();
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, plugins_load(pdir("good"), NULL, &e), e.msg);
    TEST_ASSERT_EQUAL_UINT16(1, g_funcs.n);
    const FuncDef *d = &g_funcs.f[0];
    TEST_ASSERT_EQUAL_STRING("SealCycle", d->name);
#ifdef _WIN32
    TEST_ASSERT_EQUAL_STRING("seal.dll", d->file);
#else
    TEST_ASSERT_EQUAL_STRING("seal.so", d->file);
#endif
    TEST_ASSERT_EQUAL_UINT8(4, d->n);
    TEST_ASSERT_EQUAL_STRING("temp", d->arg[0]);
    TEST_ASSERT_EQUAL_HEX16(1u << K_AI, d->accept[0]);
    TEST_ASSERT_EQUAL_HEX16((1u << K_RECIPE) | (1u << K_REG) | ACC_K, d->accept[1]);
    TEST_ASSERT_EQUAL_HEX16(1u << K_DO, d->accept[2]);
    char buf[96];
    TEST_ASSERT_EQUAL_STRING("REG, RECIPE or a number", func_accept_text(d->accept[1], buf, sizeof buf));
    char *json = plugins_json();
    TEST_ASSERT_NOT_NULL(strstr(json, "\"schema\":\t\"spm.functions/1\""));
    TEST_ASSERT_NOT_NULL(strstr(json, "\"sig\":\t\"AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp\""));
    free(json);

    funcs_reset();
    TEST_ASSERT_EQUAL_INT(8, plugins_load(pdir("old"), NULL, &e));
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(e.msg, "was built for spm_api 99, this spm_rt has 1 — rebuild it with this spm_api.h"), e.msg);
    TEST_ASSERT_EQUAL_UINT16(0, g_funcs.n); /* nothing of a refused plugin stays */
    TEST_ASSERT_EQUAL_INT(8, plugins_load(pdir("none"), NULL, &e));
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(e.msg, "is not an SPM plugin: it has no spm_register()"), e.msg);
    TEST_ASSERT_EQUAL_INT(8, plugins_load(pdir("badsig"), NULL, &e));
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(e.msg, "BadSig signature \"AI:temp, FLOAT:x\": argument 2: \"FLOAT\" is not DI, DO"), e.msg);
    TEST_ASSERT_EQUAL_INT(0, plugins_load(pdir("no_such_folder"), NULL, &e)); /* no folder: no plugins, not an error */
    TEST_ASSERT_EQUAL_UINT16(0, g_funcs.n);

    FuncDef s;
    memset(&s, 0, sizeof s);
    TEST_ASSERT_EQUAL_INT(0, func_sig_parse("", &s, &e));
    TEST_ASSERT_EQUAL_UINT8(0, s.n);
    TEST_ASSERT_EQUAL_INT(1, func_sig_parse("AI temp", &s, &e));
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(e.msg, "KINDS:name expected"), e.msg);
    TEST_ASSERT_EQUAL_INT(1, func_sig_parse("UDT:x", &s, &e));
    TEST_ASSERT_EQUAL_INT(1, func_sig_parse("K:a,K:b,K:c,K:d,K:e,K:f,K:g,K:h,K:i", &s, &e));
    TEST_ASSERT_NOT_NULL_MESSAGE(strstr(e.msg, "more than 8 arguments"), e.msg);
}

/* ---------------------------------------------------------------- U-45.2 */
static void test_U45_2_call_steps_bound_by_name_and_checked_against_the_signature(void)
{
    Err e = {""};
    funcs_reset();
    TEST_ASSERT_EQUAL_INT(0, plugins_load(pdir("good"), NULL, &e));
    rig_init();
    char st[600];
    int ai = id_of("AI_Sealer_Temp"), rp = id_of("RP_SealTime"), dout = id_of("DO_S2_HeaterOn"), di = id_of("DI_S1_PartPresent");
#define CALL(args) (snprintf(st, sizeof st, "{\"i\":0,\"src\":\"s\",\"op\":\"START\",\"next\":1},{\"i\":1,\"src\":\"seal\",\"op\":\"CALL\",\"func\":\"SealCycle\",\"args\":[%s],\"next\":2},{\"i\":2,\"src\":\"e\",\"op\":\"END\"}", args), st)
    char a[200];
    snprintf(a, sizeof a, "\"T:%d\",\"T:%d\",\"T:%d\",\"K:180\"", ai, rp, dout);
    Prog *p = prog_ok(CALL(a));
    const Step *c = &p->steps[1];
    TEST_ASSERT_EQUAL_UINT8(SO_CALL, c->op);
    TEST_ASSERT_EQUAL_UINT16(0, c->func);
    TEST_ASSERT_EQUAL_UINT8(4, c->arg_n);
    TEST_ASSERT_EQUAL_UINT8(1, p->args[c->arg_at].is_tag);
    TEST_ASSERT_EQUAL_UINT16(ai, p->args[c->arg_at].tag);
    TEST_ASSERT_EQUAL_UINT8(0, p->args[c->arg_at + 3].is_tag);
    TEST_ASSERT_EQUAL_DOUBLE(180.0, p->args[c->arg_at + 3].k);
    free(p);
    snprintf(a, sizeof a, "\"T:%d\",\"K:1500\",\"T:%d\",\"K:180\"", ai, dout); /* a number where K is allowed */
    free(prog_ok(CALL(a)));

    snprintf(st, sizeof st, "{\"i\":0,\"src\":\"s\",\"op\":\"START\",\"next\":1},{\"i\":1,\"src\":\"x\",\"op\":\"CALL\",\"func\":\"Glue\",\"args\":[],\"next\":2},{\"i\":2,\"src\":\"e\",\"op\":\"END\"}");
    refused(st, "flow \"T\" step 1 (x): no function \"Glue\" — no plugin in the functions folder registers it (1 functions loaded)");
    snprintf(a, sizeof a, "\"T:%d\",\"T:%d\"", ai, rp);
    refused(CALL(a), "SealCycle takes 4 arguments (AI:temp, RECIPE|REG|K:seal_ms, DO:heater, K|REG|RECIPE:min_temp), not 2");
    snprintf(a, sizeof a, "\"T:%d\",\"T:%d\",\"T:%d\",\"K:180\"", di, rp, dout);
    refused(CALL(a), "SealCycle argument temp: DI_S1_PartPresent is a DI — it takes AI");
    snprintf(a, sizeof a, "\"T:%d\",\"T:%d\",\"K:1\",\"K:180\"", ai, rp);
    refused(CALL(a), "SealCycle argument heater takes DO, not a number");
    snprintf(a, sizeof a, "\"T:%d\",\"T:%d\",\"T:%d\",\"X:1\"", ai, rp, dout);
    refused(CALL(a), "SealCycle argument 4: \"X:1\" is neither T:<tag id> nor K:<number>");
#undef CALL
}

/* ---------------------------------------------------------------- U-45.3 */
static void test_U45_3_sealcycle_from_a_flow_on_the_simcard(void)
{
    Err e = {""};
    funcs_reset();
    TEST_ASSERT_EQUAL_INT(0, plugins_load(pdir("good"), NULL, &e));
    rig_init(); /* the demo's config.json: sim.heaters DO_S2_HeaterOn → AI_Sealer_Temp, 25 … 230 °C, τ 1.5 s */
    TEST_ASSERT_EQUAL_INT(1, ((SimCard *)R.card.impl)->n_heat);
    int ai = id_of("AI_Sealer_Temp"), rp = id_of("RP_SealTime"), dout = id_of("DO_S2_HeaterOn");
    TEST_ASSERT_FLOAT_WITHIN(0.2f, 25.0f, R.db.t[ai].v.f); /* cold */
    char st[600];
    snprintf(st, sizeof st,
             "{\"i\":0,\"src\":\"s\",\"op\":\"START\",\"next\":1},{\"i\":1,\"src\":\"seal\",\"op\":\"CALL\",\"func\":\"SealCycle\","
             "\"args\":[\"T:%d\",\"T:%d\",\"T:%d\",\"K:180\"],\"next\":2},{\"i\":2,\"src\":\"e\",\"op\":\"END\"}",
             ai, rp, dout);
    machine_start_program(&R.m, prog_ok(st), R.now);
    to_execute();
    tick(2); /* START, then the CALL's first call: heater on (written to the card at the end of the cycle) */
    TEST_ASSERT_EQUAL_UINT16(1, R.m.inst[0].pc);
    TEST_ASSERT_EQUAL_UINT8(1, R.db.t[dout].v.b);
    TEST_ASSERT_EQUAL_UINT8(1, R.card.dout[R.db.t[dout].io]);
    /* heating: 25 → 180 °C with τ = 1.5 s takes 1.5 · ln(205 / 50) ≈ 2.12 s; then RP_SealTime (1200 ms) held */
    int t = 0;
    while (R.db.t[ai].v.f < 180.0f && t < 5000) tick(1), t++;
    TEST_ASSERT_INT_WITHIN(150, 2117, t);
    TEST_ASSERT_EQUAL_UINT16(1, R.m.inst[0].pc); /* still in the CALL */
    tick(1100);
    TEST_ASSERT_EQUAL_UINT16(1, R.m.inst[0].pc);
    TEST_ASSERT_EQUAL_UINT8(1, R.db.t[dout].v.b); /* holding the seal */
    uint32_t cyc = R.m.inst[0].cycles;
    int u = 0;
    while (R.m.inst[0].cycles == cyc && u < 400) tick(1), u++;
    TEST_ASSERT_INT_WITHIN(10, 100, u); /* 1200 ms after reaching 180 °C: heater off, END, the next part */
    TEST_ASSERT_EQUAL_UINT8(0, R.db.t[dout].v.b);
    TEST_ASSERT_EQUAL_STRING("EXECUTE", pack_state_name(R.m.state));
    tick(300); /* the next part: the jaw is still hot — no waiting, only the seal time */
    TEST_ASSERT_EQUAL_UINT8(1, R.db.t[dout].v.b);
    TEST_ASSERT_EQUAL_UINT16(1, R.m.inst[0].pc);
    rig_cmd(OP_STOP); /* Stop: the outputs go safe — the heater with them */
    tick(5);
    TEST_ASSERT_EQUAL_UINT8(0, R.card.dout[R.db.t[dout].io]);
}

/* ---------------------------------------------------------------- U-45.4 */
static SpmRes WritesInput(SpmCall *c, const SpmArg *a, int n)
{
    (void)c, (void)n;
    host_set_b(a[0].tag, 1); /* an input: refused by the host */
    return SPM_DONE;
}
static SpmRes Fails(SpmCall *c, const SpmArg *a, int n)
{
    (void)a, (void)n;
    snprintf(c->why, c->why_cap, "the glue cartridge is empty");
    return SPM_ERR;
}
static void add_test_func(const char *name, SpmFunc fn, const char *sig)
{
    Err e = {""};
    FuncDef *d = &g_funcs.f[g_funcs.n++];
    memset(d, 0, sizeof *d);
    TEST_ASSERT_EQUAL_INT(0, func_sig_parse(sig, d, &e));
    snprintf(d->name, sizeof d->name, "%s", name);
    snprintf(d->file, sizeof d->file, "test");
    d->fn = fn;
}
static int log_has(const char *want)
{
    Ev e;
    int hit = 0;
    while (!evr_pop(&R.ev, &e))
        if (e.type == EV_LOG && strstr(e.msg, want)) hit = 1;
    return hit;
}
static void test_U45_4_what_a_function_may_not_do(void)
{
    funcs_reset();
    add_test_func("WritesInput", WritesInput, "DI:x");
    add_test_func("Fails", Fails, "");
    rig_init();
    char st[600];
    snprintf(st, sizeof st,
             "{\"i\":0,\"src\":\"s\",\"op\":\"START\",\"next\":1},{\"i\":1,\"src\":\"w\",\"op\":\"CALL\",\"func\":\"WritesInput\",\"args\":[\"T:%d\"],"
             "\"next\":2},{\"i\":2,\"src\":\"e\",\"op\":\"END\"}",
             id_of("DI_S1_PartPresent"));
    machine_start_program(&R.m, prog_ok(st), R.now);
    to_execute();
    drain();
    tick(5);
    TEST_ASSERT_EQUAL_UINT8(0, R.db.t[id_of("DI_S1_PartPresent")].v.b);
    TEST_ASSERT_TRUE(alarm_has(&R.m.alarms, "E9001"));
    TEST_ASSERT_NOT_NULL(strstr(pack_state_name(R.m.state), "ABORT"));
    TEST_ASSERT_TRUE(log_has("flow T step 1 (CALL w): WritesInput (test): may not write DI_S1_PartPresent (a DI) — a function writes outputs (DO, AO) and registers"));

    rig_init();
    machine_start_program(&R.m, prog_ok("{\"i\":0,\"src\":\"s\",\"op\":\"START\",\"next\":1},{\"i\":1,\"src\":\"f\",\"op\":\"CALL\",\"func\":\"Fails\",\"args\":[],\"next\":2},{\"i\":2,\"src\":\"e\",\"op\":\"END\"}"), R.now);
    to_execute();
    drain();
    tick(5);
    TEST_ASSERT_TRUE(alarm_has(&R.m.alarms, "E9001"));
    TEST_ASSERT_TRUE(log_has("flow T step 1 (CALL f): Fails: the glue cartridge is empty"));
    funcs_reset();
}
