// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import fs from 'fs';

// 1. Read the new version from the root package.json that was just bumped
const pkg = JSON.parse(fs.readFileSync('./package.json', 'utf8'));
const newVersion = pkg.version;

// 2. Sync it into the workspaces (web and server)
['./web/package.json', './server/package.json', './marketing/package.json', './packages/shared/package.json'].forEach(path => {
    let subPkg = JSON.parse(fs.readFileSync(path, 'utf8'));
    subPkg.version = newVersion;
    // Rewrite with clean formatting (2-space indent)
    fs.writeFileSync(path, JSON.stringify(subPkg, null, 2) + '\n');
});
console.log(`✅ Workspaces synced to version ${newVersion}!`);

// 3. Shields.io format for the README
const badgeVersion = newVersion.replace(/-/g, '--');
const readmePath = './README.md';
let readme = fs.readFileSync(readmePath, 'utf8');

// 4. Update the README badge
const badgeRegex = /https:\/\/img\.shields\.io\/badge\/version-(.*?)-blue\?style=for-the-badge/g;
readme = readme.replace(badgeRegex, `https://img.shields.io/badge/version-${badgeVersion}-blue?style=for-the-badge`);

fs.writeFileSync(readmePath, readme);
console.log(`✅ README.md badges updated to version ${newVersion}!`);

// 5. STATUS.md carries the version checked by scripts/check-status.mjs
const statusPath = './STATUS.md';
const status = fs.readFileSync(statusPath, 'utf8');
if (!/^- app: .*$/m.test(status)) {
    throw new Error('STATUS.md: line "- app: <version>" not found');
}
fs.writeFileSync(statusPath, status.replace(/^- app: .*$/m, `- app: ${newVersion}`));
console.log(`✅ STATUS.md updated to version ${newVersion}!`);
