/*
 * Step 45 · function plugins (Software implementation › 6a / 6b; 5a: plugins_load(&g_funcs, cfg.plugin_dir)).
 * At start-up, before the program is loaded: every *.dll (Windows) / *.so (Linux) in the functions folder is opened
 * (LoadLibrary / dlopen), its spm_register() adds its functions to g_funcs, and the API version it was built with
 * must be ours. Anything wrong refuses the start with the reason — a machine never runs with half its functions.
 * The calls themselves (h_call, the host's get / set) are in machine.c: they run in the RT cycle.
 */
#ifdef _WIN32
#include <windows.h>
#else
#include <dirent.h>
#include <dlfcn.h>
#endif
#include <stdlib.h>
#include <string.h>

FuncTab g_funcs;
static const char *g_reg_file = ""; /* the plugin registering now */
static char g_reg_err[256];         /* the first problem while it registers */

static int host_add(const char *name, SpmFunc fn, const char *sig, const char *doc)
{
    Err e = {""};
    if (g_reg_err[0]) return 1;
    size_t len = name ? strlen(name) : 0;
    int ok_name = len > 0 && len < sizeof g_funcs.f[0].name && ((name[0] >= 'A' && name[0] <= 'Z') || (name[0] >= 'a' && name[0] <= 'z'));
    for (size_t i = 0; ok_name && i < len; i++)
        ok_name = (name[i] >= 'A' && name[i] <= 'Z') || (name[i] >= 'a' && name[i] <= 'z') || (name[i] >= '0' && name[i] <= '9') || name[i] == '_';
    if (!ok_name)
        snprintf(g_reg_err, sizeof g_reg_err, "%s: function name \"%s\" — a letter, then letters, digits or _ (at most %u)", g_reg_file, name ? name : "",
                 (unsigned)sizeof g_funcs.f[0].name - 1);
    else if (!fn) snprintf(g_reg_err, sizeof g_reg_err, "%s: %s has no function pointer", g_reg_file, name);
    else if (func_find(&g_funcs, name) >= 0)
        snprintf(g_reg_err, sizeof g_reg_err, "%s: %s is registered twice (also by %s)", g_reg_file, name, g_funcs.f[func_find(&g_funcs, name)].file);
    else if (g_funcs.n >= FUNC_MAX) snprintf(g_reg_err, sizeof g_reg_err, "%s: more than %d functions", g_reg_file, FUNC_MAX);
    if (g_reg_err[0]) return 1;
    FuncDef *d = &g_funcs.f[g_funcs.n];
    memset(d, 0, sizeof *d);
    if (func_sig_parse(sig, d, &e)) {
        snprintf(g_reg_err, sizeof g_reg_err, "%.60s: %s signature \"%.60s\": %.100s", g_reg_file, name, sig ? sig : "", e.msg);
        return 1;
    }
    snprintf(d->name, sizeof d->name, "%s", name);
    snprintf(d->sig, sizeof d->sig, "%s", sig ? sig : "");
    snprintf(d->doc, sizeof d->doc, "%s", doc ? doc : "");
    snprintf(d->file, sizeof d->file, "%s", g_reg_file);
    d->fn = fn;
    g_funcs.n++;
    return 0;
}

static const SpmHost HOST = {SPM_API_VERSION, host_add, host_get_f, host_get_b, host_arg, host_set_f, host_set_b, host_now_ms, host_alarm, host_tag_name};

static int ends_with(const char *s, const char *tail)
{
    size_t a = strlen(s), b = strlen(tail);
    return a >= b && str_eq(s + a - b, tail);
}
static int cmp_name(const void *a, const void *b)
{
    return strcmp((const char *)a, (const char *)b);
}

#ifdef _WIN32
#define PLUGIN_EXT ".dll"
#else
#define PLUGIN_EXT ".so"
#endif
#define PLUGIN_MAX 16

/* the plugin files in dir, sorted (the load order is the same on every start); -1 = no such folder */
static int plugin_files(const char *dir, char names[PLUGIN_MAX][96], Err *e)
{
    int n = 0;
#ifdef _WIN32
    char pat[SPM_PATH_MAX + 8];
    snprintf(pat, sizeof pat, "%.511s\\*" PLUGIN_EXT, dir);
    WIN32_FIND_DATAA fd;
    HANDLE h = FindFirstFileA(pat, &fd);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD a = GetFileAttributesA(dir);
        return a == INVALID_FILE_ATTRIBUTES ? -1 : 0;
    }
    do {
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY || !ends_with(fd.cFileName, PLUGIN_EXT) || strlen(fd.cFileName) >= 96) continue;
        if (n == PLUGIN_MAX) {
            FindClose(h);
            err_set(e, 8, "%s: more than %d plugins", dir, PLUGIN_MAX);
            return -2;
        }
        snprintf(names[n++], 96, "%.95s", fd.cFileName);
    } while (FindNextFileA(h, &fd));
    FindClose(h);
#else
    DIR *d = opendir(dir);
    if (!d) return -1;
    for (struct dirent *it; (it = readdir(d));) {
        if (it->d_name[0] == '.' || !ends_with(it->d_name, PLUGIN_EXT) || strlen(it->d_name) >= 96) continue;
        if (n == PLUGIN_MAX) {
            closedir(d);
            err_set(e, 8, "%s: more than %d plugins", dir, PLUGIN_MAX);
            return -2;
        }
        snprintf(names[n++], 96, "%.95s", it->d_name);
    }
    closedir(d);
#endif
    qsort(names, (size_t)n, sizeof names[0], cmp_name);
    return n;
}

/* one plugin: open, find spm_register, register, check the version. 0 = ok */
static int plugin_open(const char *path, const char *file, Err *e)
{
    SpmRegisterFn reg = NULL;
#ifdef _WIN32
    HMODULE lib = LoadLibraryA(path);
    if (!lib) return err_set(e, 8, "%s: cannot be loaded (Windows error %lu — a 64-bit DLL built with spm_api.h?)", file, (unsigned long)GetLastError());
    FARPROC p = GetProcAddress(lib, SPM_REGISTER_NAME);
    if (p) memcpy(&reg, &p, sizeof reg);
#else
    void *lib = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!lib) return err_set(e, 8, "%s: cannot be loaded (%s)", file, dlerror());
    void *p = dlsym(lib, SPM_REGISTER_NAME);
    if (p) memcpy(&reg, &p, sizeof reg);
#endif
    if (!reg) return err_set(e, 8, "%s is not an SPM plugin: it has no %s()", file, SPM_REGISTER_NAME);
    uint16_t before = g_funcs.n;
    g_reg_file = file;
    g_reg_err[0] = 0;
    int v = reg(&HOST);
    g_reg_file = "";
    if (v != SPM_API_VERSION) {
        g_funcs.n = before; /* nothing of a refused plugin stays */
        return err_set(e, 8, "%s was built for spm_api %d, this spm_rt has %d — rebuild it with this spm_api.h", file, v, SPM_API_VERSION);
    }
    if (g_reg_err[0]) {
        g_funcs.n = before;
        return err_set(e, 8, "%s", g_reg_err);
    }
    if (g_funcs.n == before) return err_set(e, 8, "%s registers no function", file);
    return 0; /* the library stays loaded for the life of the process */
}

int plugins_load(const char *dir, void (*log)(const char *fmt, ...), Err *e)
{
    char names[PLUGIN_MAX][96];
    int n = plugin_files(dir, names, e);
    if (n == -2) return 8;
    if (n < 0) {
        if (log) log("functions: no folder %s — no plugins", dir);
        return 0;
    }
    for (int i = 0; i < n; i++) {
        char path[SPM_PATH_MAX + 100];
        snprintf(path, sizeof path, "%.511s/%.95s", dir, names[i]);
        uint16_t before = g_funcs.n;
        if (plugin_open(path, names[i], e)) return 8;
        if (log) {
            char list[512];
            int k = 0;
            for (uint16_t f = before; f < g_funcs.n && k >= 0 && (size_t)k < sizeof list; f++)
                k += snprintf(list + k, sizeof list - (size_t)k, "%s%s(%s)", f == before ? "" : ", ", g_funcs.f[f].name, g_funcs.f[f].sig);
            log("functions: %s · spm_api %d · %s", names[i], SPM_API_VERSION, list);
        }
    }
    if (!n && log) log("functions: %s has no %s plugins", dir, PLUGIN_EXT);
    return 0;
}

/* functions.json for the studio (the palette, the compiler): spm_rt --functions <folder> writes it */
char *plugins_json(void)
{
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "schema", "spm.functions/1");
    cJSON_AddNumberToObject(root, "api", SPM_API_VERSION);
    cJSON *arr = cJSON_AddArrayToObject(root, "functions");
    for (uint16_t i = 0; i < g_funcs.n; i++) {
        const FuncDef *d = &g_funcs.f[i];
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", d->name);
        cJSON_AddStringToObject(o, "sig", d->sig);
        cJSON_AddStringToObject(o, "doc", d->doc);
        char base[96]; /* the plugin without .dll / .so: the same functions.json on Windows and Linux */
        snprintf(base, sizeof base, "%s", d->file);
        if (ends_with(base, PLUGIN_EXT)) base[strlen(base) - strlen(PLUGIN_EXT)] = 0;
        cJSON_AddStringToObject(o, "file", base);
        cJSON_AddItemToArray(arr, o);
    }
    char *s = cJSON_Print(root);
    cJSON_Delete(root);
    return s;
}
