// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
type ZodGlobalConfig = { jitless?: boolean };
const zodGlobal = globalThis as unknown as { __zod_globalConfig?: ZodGlobalConfig };
if (!zodGlobal.__zod_globalConfig) zodGlobal.__zod_globalConfig = {};
// Prod CSP has no unsafe-eval, and zod.config() would be tree-shaken away, so mutate the global.
zodGlobal.__zod_globalConfig.jitless = true;
