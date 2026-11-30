/*
 * Unity tests of step 40 (included by test_runtime.c after test_motion.c, whose rig and helpers they use): N06 Recipes.
 *   U-40.1 a RECIPE tag starts at its tags.json default; min / max are read
 *   U-40.2 the values are checked against tags.json: unknown tag, not a RECIPE tag, BOOL / whole number, below min, above max
 *   U-40.3 load: only when the program is not running (STOPPED, IDLE, COMPLETE, ABORTED); all values in one cycle; EV_RECIPE carries the values before
 *   U-40.4 the link: recipe_load decode, evt recipe, the audit line
 *   U-40.5 recipe_active.json: written after a load, read at start-up (the values come back); a value tags.json no longer allows stops the start
 */

static cJSON *vals_of(const char *json) { return cJSON_Parse(json); }
static RecipeSet *rs_of(const char *json, const char *id, int version)
{
    RecipeSet *rs = (RecipeSet *)calloc(1, sizeof *rs);
    char err[12] = "", msg[200] = "";
    cJSON *v = vals_of(json);
    int rc = recipe_parse(v, &R.db, rs, err, msg);
    cJSON_Delete(v);
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, rc, msg);
    snprintf(rs->id, sizeof rs->id, "%s", id);
    rs->version = version;
    snprintf(rs->by, sizeof rs->by, "A. Engineer");
    return rs;
}
static void parse_refused(const char *json, const char *err, const char *msg)
{
    static RecipeSet rs;
    char e[12] = "", m[200] = "";
    cJSON *v = vals_of(json);
    TEST_ASSERT_EQUAL_INT(1, recipe_parse(v, &R.db, &rs, e, m));
    cJSON_Delete(v);
    TEST_ASSERT_EQUAL_STRING(err, e);
    TEST_ASSERT_EQUAL_STRING(msg, m);
}
/* one recipe_load through machine_cmd: the answer; *rec = the EV_RECIPE (its RecipeSet is the caller's to free) */
static Ev load(RecipeSet *rs, Ev *rec)
{
    drain();
    Cmd c = io_cmd(OP_RECIPE_LOAD, NULL, 0, 0, "A. Engineer");
    c.rs = rs;
    machine_cmd(&R.m, &c, R.now, &R.db, &R.card);
    Ev e, res;
    memset(&res, 0, sizeof res);
    memset(rec, 0, sizeof *rec);
    while (!evr_pop(&R.ev, &e)) {
        if (e.type == EV_RES) res = e;
        if (e.type == EV_RECIPE) *rec = e;
    }
    return res;
}

/* ---------------------------------------------------------------- U-40.1 */
static void test_U40_1_a_recipe_tag_starts_at_its_default_min_and_max_are_read(void)
{
    rig_init();
    const Tag *t = &R.db.t[id_of("RP_SealTime")];
    TEST_ASSERT_EQUAL_INT(K_RECIPE, t->kind);
    TEST_ASSERT_EQUAL_INT(1200, t->v.i);
    TEST_ASSERT_EQUAL_UINT8(LIM_LO | LIM_HI, t->lim);
    TEST_ASSERT_EQUAL_DOUBLE(500.0, t->lo);
    TEST_ASSERT_EQUAL_DOUBLE(3000.0, t->hi);
    TEST_ASSERT_EQUAL_UINT8(LIM_LO | LIM_HI, R.db.t[id_of("R_S1_Step")].lim); /* every kind with min / max */
    TEST_ASSERT_EQUAL_UINT8(0, R.db.t[id_of("R_PartCount")].lim);
}

/* ---------------------------------------------------------------- U-40.2 */
static void test_U40_2_values_are_checked_against_tags_json(void)
{
    rig_init();
    parse_refused("{\"RP_Nope\":1}", "UNKNOWN_TAG", "no tag RP_Nope in tags.json");
    parse_refused("{\"R_PartCount\":1}", "NOT_RECIPE", "R_PartCount is a REG — a recipe holds RECIPE tags only");
    parse_refused("{\"RP_SealTime\":true}", "VALUE", "RP_SealTime is a number");
    parse_refused("{\"RP_SealTime\":1200.5}", "VALUE", "RP_SealTime is INT: a whole number");
    parse_refused("{\"RP_SealTime\":499}", "LIMIT", "RP_SealTime = 499 is below its min 500");
    parse_refused("{\"RP_SealTime\":3000.0001}", "VALUE", "RP_SealTime is INT: a whole number");
    parse_refused("{\"RP_SealTime\":3001}", "LIMIT", "RP_SealTime = 3001 is above its max 3000");
    RecipeSet *rs = rs_of("{\"RP_SealTime\":3000}", "A-12", 2);
    TEST_ASSERT_EQUAL_UINT16(1, rs->n);
    TEST_ASSERT_EQUAL_INT(id_of("RP_SealTime"), rs->p[0].tag);
    TEST_ASSERT_EQUAL_INT(3000, rs->p[0].v.i);
    free(rs);
}

/* ---------------------------------------------------------------- U-40.3 */
static void test_U40_3_load_only_when_not_running_all_values_in_one_cycle(void)
{
    rig_init();
    const int sp = id_of("RP_SealTime");
    Ev rec;
    RecipeSet *rs = rs_of("{\"RP_SealTime\":1500}", "A-12", 2);
    Ev r = load(rs, &rec); /* STOPPED */
    TEST_ASSERT_TRUE_MESSAGE(r.ok, r.msg);
    TEST_ASSERT_EQUAL_INT(1500, R.db.t[sp].v.i);
    TEST_ASSERT_EQUAL_INT(EV_RECIPE, rec.type);
    TEST_ASSERT_EQUAL_STRING("A-12", rec.code);
    TEST_ASSERT_EQUAL_INT(2, rec.tag);
    TEST_ASSERT_EQUAL_STRING("A. Engineer", rec.by);
    TEST_ASSERT_EQUAL_PTR(rs, rec.free_me);
    TEST_ASSERT_EQUAL_INT(1200, rs->p[0].was.i); /* the default it replaced */
    free(rs);
    to_execute();
    rs = rs_of("{\"RP_SealTime\":900}", "B-04", 1);
    r = load(rs, &rec);
    TEST_ASSERT_FALSE(r.ok);
    TEST_ASSERT_EQUAL_STRING("STATE", r.err);
    TEST_ASSERT_EQUAL_STRING("a recipe loads only when the program is not running: STOPPED, IDLE, COMPLETE or ABORTED (now EXECUTE)", r.msg);
    TEST_ASSERT_EQUAL_PTR(rs, r.free_me); /* not taken: back to the comm side */
    TEST_ASSERT_EQUAL_INT(0, rec.type);
    TEST_ASSERT_EQUAL_INT(1500, R.db.t[sp].v.i);
    free(rs);
    rig_cmd(OP_HOLD);
    tick(800);
    TEST_ASSERT_EQUAL_STRING("HELD", pack_state_name(R.m.state));
    rs = rs_of("{\"RP_SealTime\":900}", "B-04", 1);
    TEST_ASSERT_FALSE(load(rs, &rec).ok); /* paused in the middle of a cycle: no */
    free(rs);
    rig_cmd(OP_STOP);
    tick(800);
    rs = rs_of("{\"RP_SealTime\":900}", "B-04", 1);
    TEST_ASSERT_TRUE(load(rs, &rec).ok);
    TEST_ASSERT_EQUAL_INT(900, R.db.t[sp].v.i);
    free(rs);
}

/* ---------------------------------------------------------------- U-40.4 */
static void test_U40_4_link_recipe_load_decode_evt_recipe_audit_line(void)
{
    Msg m;
    const char *j = "{\"t\":\"cmd\",\"id\":9,\"op\":\"recipe_load\",\"recipe\":\"A-12\",\"version\":2,\"values\":{\"RP_SealTime\":1500},\"user\":\"A. Engineer\"}";
    TEST_ASSERT_EQUAL_INT(MSG_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_INT(OP_RECIPE_LOAD, m.cmd.op);
    TEST_ASSERT_EQUAL_STRING("A-12", m.cmd.code);
    TEST_ASSERT_EQUAL_DOUBLE(2.0, m.cmd.value);
    TEST_ASSERT_TRUE(cJSON_IsObject(m.values));
    msg_free(&m);
    j = "{\"t\":\"cmd\",\"id\":9,\"op\":\"recipe_load\",\"recipe\":\"A 12/x\",\"version\":2,\"values\":{\"RP_SealTime\":1}}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("recipe must be a name of 1 … 15 letters, digits, - _ or .", m.why);
    msg_free(&m);
    j = "{\"t\":\"cmd\",\"id\":9,\"op\":\"recipe_load\",\"recipe\":\"A-12\",\"version\":0,\"values\":{\"RP_SealTime\":1}}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("version must be a whole number from 1", m.why);
    msg_free(&m);
    j = "{\"t\":\"cmd\",\"id\":9,\"op\":\"recipe_load\",\"recipe\":\"A-12\",\"version\":1,\"values\":{}}";
    TEST_ASSERT_EQUAL_INT(MSG_BAD_CMD, msg_decode(j, strlen(j), &m));
    TEST_ASSERT_EQUAL_STRING("values must be an object {tag: value} with at least one value", m.why);
    msg_free(&m);

    rig_init();
    Ev rec;
    RecipeSet *rs = rs_of("{\"RP_SealTime\":1500}", "A-12", 2);
    TEST_ASSERT_TRUE(load(rs, &rec).ok);
    char *s = audit_line("2026-11-30 12:30:00.000", &R.db, &rec);
    TEST_ASSERT_EQUAL_STRING("{\"time\":\"2026-11-30 12:30:00.000\",\"user\":\"A. Engineer\",\"action\":\"recipe_load\",\"tag\":\"A-12 v2\",\"kind\":\"RECIPE\","
                             "\"value\":{\"RP_SealTime\":1500},\"was\":{\"RP_SealTime\":1200}}\n",
                             s);
    free(s);
    RecipeActive ra;
    memset(&ra, 0, sizeof ra);
    s = msg_recipe(5, &ra);
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"evt\",\"ev\":\"recipe\",\"ts\":5,\"active\":null}", s);
    free(s);
    ra.set = 1;
    snprintf(ra.id, sizeof ra.id, "A-12");
    ra.version = 2;
    snprintf(ra.by, sizeof ra.by, "A. Engineer");
    snprintf(ra.at, sizeof ra.at, "2026-11-30 12:30:00.000");
    s = msg_recipe(6, &ra);
    TEST_ASSERT_EQUAL_STRING("{\"t\":\"evt\",\"ev\":\"recipe\",\"ts\":6,\"active\":{\"recipe\":\"A-12\",\"version\":2,\"by\":\"A. Engineer\",\"at\":\"2026-11-30 12:30:00.000\"}}", s);
    free(s);
    free(rs);
}

/* ---------------------------------------------------------------- U-40.5 */
static void test_U40_5_recipe_active_json_written_after_a_load_read_at_start_up(void)
{
    rig_init();
    Ev rec;
    RecipeSet *rs = rs_of("{\"RP_SealTime\":2222}", "A-12", 3);
    TEST_ASSERT_TRUE(load(rs, &rec).ok);
    RecipeActive ra;
    memset(&ra, 0, sizeof ra);
    ra.set = 1;
    snprintf(ra.id, sizeof ra.id, "A-12");
    ra.version = 3;
    snprintf(ra.by, sizeof ra.by, "A. Engineer");
    snprintf(ra.at, sizeof ra.at, "2026-11-30 12:31:00.000");
    ra.path = "recipe_test.json";
    Err err = {""};
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, recipe_active_save(&ra, rs, &R.db, &err), err.msg);
    free(rs);
    /* start-up with fresh tags: the default 1200, then recipe_active.json → 2222 */
    static TagDB db2;
    TEST_ASSERT_EQUAL_INT(0, tagdb_load(demo("tags.json"), &A, &db2, &err));
    const int sp = tagdb_find(&db2, "RP_SealTime");
    TEST_ASSERT_EQUAL_INT(1200, db2.t[sp].v.i);
    RecipeActive back;
    TEST_ASSERT_EQUAL_INT_MESSAGE(0, recipe_active_load("recipe_test.json", &db2, &back, &err), err.msg);
    TEST_ASSERT_EQUAL_INT(2222, db2.t[sp].v.i);
    TEST_ASSERT_TRUE(back.set);
    TEST_ASSERT_EQUAL_STRING("A-12", back.id);
    TEST_ASSERT_EQUAL_INT(3, back.version);
    TEST_ASSERT_EQUAL_STRING("A. Engineer", back.by);
    TEST_ASSERT_EQUAL_STRING("2026-11-30 12:31:00.000", back.at);
    /* no file: nothing set, the defaults stay */
    remove("recipe_test.json");
    TEST_ASSERT_EQUAL_INT(0, recipe_active_load("recipe_test.json", &db2, &back, &err));
    TEST_ASSERT_FALSE(back.set);
    /* a value tags.json no longer allows: the start stops (never run with a value outside the limits) */
    FILE *fp = fopen("recipe_test.json", "wb");
    fputs("{\"schema\":\"spm.recipe-active/1\",\"recipe\":\"A-12\",\"version\":3,\"values\":{\"RP_SealTime\":4000}}", fp);
    fclose(fp);
    TEST_ASSERT_EQUAL_INT(2, recipe_active_load("recipe_test.json", &db2, &back, &err));
    TEST_ASSERT_EQUAL_STRING("recipe_test.json: RP_SealTime = 4000 is above its max 3000", err.msg);
    remove("recipe_test.json");
}
