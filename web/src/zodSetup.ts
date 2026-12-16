// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
type ZodGlobalConfig = { jitless?: boolean };
const zodGlobal = globalThis as unknown as { __zod_globalConfig?: ZodGlobalConfig };
if (!zodGlobal.__zod_globalConfig) zodGlobal.__zod_globalConfig = {};
// Prod CSP has no unsafe-eval, and zod.config() would be tree-shaken away, so mutate the global.
zodGlobal.__zod_globalConfig.jitless = true;
