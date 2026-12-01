/* test plugin (step 45): built for another spm_api — must be refused */
#include "spm_api.h"
static SpmRes Nop(SpmCall *c, const SpmArg *a, int n)
{
    (void)c, (void)a, (void)n;
    return SPM_DONE;
}
SPM_EXPORT int spm_register(const SpmHost *host);
SPM_EXPORT int spm_register(const SpmHost *host)
{
    host->add("OldNop", Nop, "", "");
    return SPM_API_VERSION + 98;
}
