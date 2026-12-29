#!/usr/bin/env node
/**
 * Stages a completely self-contained `navisd` runtime directory for Navis.app/Contents/Resources/navisd.
 *
 * - Copies compiled `@navis/daemon` dist files directly into `<targetDir>/` so `<targetDir>/index.js`
 *   is the daemon entrypoint (`isExecutedDirectly()` resolves true).
 * - Dereferences `@navis/core`, `@navis/shared`, and all transitive production npm dependencies into
 *   `<targetDir>/node_modules/` with ZERO symlinks and ZERO workspace path references.
 * - Handles multi-version transitive dependencies by hoisting root-level versions and nesting
 *   conflicting versions (and their private subtrees) under the requiring package's own `node_modules/`
 *   so cyclic nested dependencies never misbind to an incompatible hoisted version.
 * - Safely skips dangling symlinks and breaks symlink directory cycles during dereferenced copying.
 */
import fs from "node:fs";
import path from "node:path";

const [, , repoRootArg, targetDirArg] = process.argv;

if (!repoRootArg || !targetDirArg) {
  console.error("Usage: node stage-navisd.mjs <repo-root> <target-dir>");
  process.exit(1);
}

const repoRoot = path.resolve(repoRootArg);
const targetDir = path.resolve(targetDirArg);
const daemonPkgDir = path.join(repoRoot, "packages", "daemon");
const daemonDistDir = path.join(daemonPkgDir, "dist");
const daemonEntrySrc = path.join(daemonDistDir, "index.js");

if (!fs.existsSync(daemonEntrySrc)) {
  console.error(`Error: Built daemon entry not found at ${daemonEntrySrc}. Run pnpm build first.`);
  process.exit(1);
}

const WORKSPACE_PACKAGE_DIRS = new Set([
  fs.realpathSync(path.join(repoRoot, "packages", "daemon")),
  fs.realpathSync(path.join(repoRoot, "packages", "core")),
  fs.realpathSync(path.join(repoRoot, "packages", "shared")),
]);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/**
 * Resolves a package dependency starting from a real package directory.
 * Walks upward through `node_modules` directories (which naturally handles both
 * workspace `<pkg>/node_modules` and pnpm `.pnpm/<entry>/node_modules/<dep>`).
 */
function resolveDepRealDir(fromRealPkgDir, depName) {
  let current = fromRealPkgDir;
  while (true) {
    const candidate = path.join(current, "node_modules", depName);
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      try {
        return fs.realpathSync(candidate);
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
        if (code === "ENOENT" || code === "ELOOP") {
          return null;
        }
        throw err;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Copies a directory tree while dereferencing symlinks, skipping dangling symlinks,
 * breaking symlink directory cycles, and omitting unwanted metadata.
 */
function copyDirDereferenced(srcDir, destDir, options = {}, visitedRealDirs = null) {
  const { skipTopLevelNames = new Set() } = options;
  let rootRealDir;
  try {
    rootRealDir = fs.realpathSync(srcDir);
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : undefined;
    if (code === "ENOENT" || code === "ELOOP") {
      return;
    }
    throw err;
  }
  const activeVisited = visitedRealDirs ?? new Set([rootRealDir]);
  fs.mkdirSync(destDir, { recursive: true });

  for (const entry of fs.readdirSync(srcDir)) {
    if (entry === ".DS_Store" || entry === ".vite") continue;
    if (skipTopLevelNames.has(entry)) continue;

    const srcPath = path.join(srcDir, entry);
    const destPath = path.join(destDir, entry);
    const lstat = fs.lstatSync(srcPath);

    let stat;
    if (lstat.isSymbolicLink()) {
      try {
        stat = fs.statSync(srcPath);
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
        if (code === "ENOENT" || code === "ELOOP") {
          // Skip dangling or self-looping symlinks instead of crashing or emitting symlinks.
          continue;
        }
        throw err;
      }
    } else {
      stat = lstat;
    }

    if (stat.isDirectory()) {
      let realSubDir;
      try {
        realSubDir = fs.realpathSync(srcPath);
      } catch (err) {
        const code = err && typeof err === "object" ? err.code : undefined;
        if (code === "ENOENT" || code === "ELOOP") {
          continue;
        }
        throw err;
      }
      if (activeVisited.has(realSubDir)) {
        // Symlink points back to an ancestor directory — break cycle cleanly.
        continue;
      }
      const nextVisited = new Set(activeVisited);
      nextVisited.add(realSubDir);
      copyDirDereferenced(srcPath, destPath, {}, nextVisited);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      fs.chmodSync(destPath, stat.mode & 0o777);
    }
  }
}

/**
 * Copies a package's runtime files into `destDir`.
 * Workspace packages only copy `package.json` and `dist/`.
 * External npm packages copy everything except `node_modules` and build/test clutter.
 */
function copyPackageFiles(realPkgDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });

  if (WORKSPACE_PACKAGE_DIRS.has(realPkgDir)) {
    const pkgJson = readJson(path.join(realPkgDir, "package.json"));
    const minimalPkg = {
      name: pkgJson.name,
      version: pkgJson.version,
      type: pkgJson.type ?? "module",
      main: pkgJson.main,
      exports: pkgJson.exports,
    };
    fs.writeFileSync(
      path.join(destDir, "package.json"),
      JSON.stringify(minimalPkg, null, 2) + "\n",
      "utf8",
    );
    const distSrc = path.join(realPkgDir, "dist");
    if (!fs.existsSync(distSrc)) {
      throw new Error(`Workspace package ${pkgJson.name} is missing dist/ at ${distSrc}`);
    }
    copyDirDereferenced(distSrc, path.join(destDir, "dist"));
    return;
  }

  copyDirDereferenced(realPkgDir, destDir, {
    skipTopLevelNames: new Set(["node_modules", ".bin"]),
  });
}

// Track placed packages: Map<destNodeModulesDir, Map<pkgName, realPkgDir>>
const placedByNodeModules = new Map();

function getPlacedMap(nodeModulesDir) {
  let map = placedByNodeModules.get(nodeModulesDir);
  if (!map) {
    map = new Map();
    placedByNodeModules.set(nodeModulesDir, map);
  }
  return map;
}

/**
 * Finds what realPkgDir Node's module resolution will resolve for `depName`
 * starting from `fromDestDir` up to `targetDir`.
 */
function findVisiblePlacedRealDir(fromDestDir, depName) {
  let current = fromDestDir;
  while (true) {
    const nmDir = path.join(current, "node_modules");
    const map = placedByNodeModules.get(nmDir);
    if (map && map.has(depName)) {
      return map.get(depName);
    }
    if (current === targetDir) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

const rootNodeModulesDir = path.join(targetDir, "node_modules");
const rootPlaced = getPlacedMap(rootNodeModulesDir);

// Clean target directory and stage daemon entrypoint at `<targetDir>/index.js`
fs.rmSync(targetDir, { recursive: true, force: true });
fs.mkdirSync(targetDir, { recursive: true });

const daemonPkg = readJson(path.join(daemonPkgDir, "package.json"));
fs.writeFileSync(
  path.join(targetDir, "package.json"),
  JSON.stringify(
    {
      name: daemonPkg.name,
      version: daemonPkg.version,
      private: true,
      type: daemonPkg.type ?? "module",
      main: "./index.js",
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

copyDirDereferenced(daemonDistDir, targetDir);
fs.chmodSync(path.join(targetDir, "index.js"), 0o755);

let copiedPackageCount = 0;

function stageDependencies(fromRealPkgDir, fromDestDir, ancestorRealDirs, canHoistToRoot = true) {
  const pkg = readJson(path.join(fromRealPkgDir, "package.json"));
  const requiredDeps = Object.keys(pkg.dependencies ?? {});
  const optionalDeps = Object.keys(pkg.optionalDependencies ?? {});
  const peerDeps = Object.keys(pkg.peerDependencies ?? {});

  const depEntries = [
    ...requiredDeps.map((name) => ({ name, required: true })),
    ...optionalDeps.map((name) => ({ name, required: false })),
    ...peerDeps.map((name) => ({ name, required: false })),
  ];

  const seenNames = new Set();
  for (const { name: depName, required } of depEntries) {
    if (seenNames.has(depName)) continue;
    seenNames.add(depName);

    const depRealDir = resolveDepRealDir(fromRealPkgDir, depName);
    if (!depRealDir) {
      if (required) {
        throw new Error(
          `Failed to resolve required dependency "${depName}" from ${fromRealPkgDir}`,
        );
      }
      continue;
    }

    // Self-dependency requires no placement.
    if (depRealDir === fromRealPkgDir) {
      continue;
    }

    // If Node's upward resolution from `fromDestDir` already resolves this exact version, done.
    const visibleRealDir = findVisiblePlacedRealDir(fromDestDir, depName);
    if (visibleRealDir === depRealDir) {
      continue;
    }

    // On a circular dependency where an ancestor in this chain is shadowed by a different visible
    // version, place the exact target version locally without recursing so runtime resolution binds
    // to the right version without infinite recursion.
    if (ancestorRealDirs.has(depRealDir)) {
      const localNodeModulesDir = path.join(fromDestDir, "node_modules");
      const localPlaced = getPlacedMap(localNodeModulesDir);
      if (localPlaced.get(depName) !== depRealDir) {
        localPlaced.set(depName, depRealDir);
        copyPackageFiles(depRealDir, path.join(localNodeModulesDir, depName));
        copiedPackageCount += 1;
      }
      continue;
    }

    // Only hoist to root `<targetDir>/node_modules/<depName>` when we are in root scope
    // (`canHoistToRoot === true`), unclaimed at root, and not shadowed by an ancestor.
    // Dependencies of nested packages stay nested under their parent's `node_modules` so cyclic
    // edges back to the nested package always resolve to the nested version, not a root version.
    const hoist = canHoistToRoot && !rootPlaced.has(depName) && visibleRealDir === null;
    const destNodeModulesDir = hoist
      ? rootNodeModulesDir
      : path.join(fromDestDir, "node_modules");

    const destPkgDir = path.join(destNodeModulesDir, depName);
    const placedMap = getPlacedMap(destNodeModulesDir);
    if (placedMap.get(depName) === depRealDir) {
      continue;
    }

    placedMap.set(depName, depRealDir);
    copyPackageFiles(depRealDir, destPkgDir);
    copiedPackageCount += 1;

    const nextAncestors = new Set(ancestorRealDirs);
    nextAncestors.add(depRealDir);
    stageDependencies(depRealDir, destPkgDir, nextAncestors, hoist);
  }
}

const daemonRealDir = fs.realpathSync(daemonPkgDir);
stageDependencies(daemonRealDir, targetDir, new Set([daemonRealDir]), true);

// Strict verification: ensure zero symlinks remain anywhere inside targetDir
const symlinks = [];
function auditNoSymlinks(dir) {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      symlinks.push(full);
    } else if (lstat.isDirectory()) {
      auditNoSymlinks(full);
    }
  }
}
auditNoSymlinks(targetDir);

if (symlinks.length > 0) {
  console.error(`Error: Staged navisd contains unexpected symlinks:\n${symlinks.join("\n")}`);
  process.exit(1);
}

console.log(
  `Staged self-contained navisd at ${targetDir} (${copiedPackageCount} runtime packages, 0 symlinks).`,
);
