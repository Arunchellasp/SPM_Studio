/* test plugin (step 45): a signature spm_rt cannot read — refused, with the reason */
#include "spm_api.h"
static SpmRes Nop(SpmCall *c, const SpmArg *a, int n)
{
    (void)c, (void)a, (void)n;
    return SPM_DONE;
}
SPM_EXPORT int spm_register(const SpmHost *host);
SPM_EXPORT int spm_register(const SpmHost *host)
{
    host->add("BadSig", Nop, "AI:temp, FLOAT:x", "");
    return SPM_API_VERSION;
}
