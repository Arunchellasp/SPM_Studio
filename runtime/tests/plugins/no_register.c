/* test plugin (step 45): a library without spm_register — not an SPM plugin */
#include "spm_api.h"
SPM_EXPORT int something_else(void);
SPM_EXPORT int something_else(void)
{
    return 1;
}
