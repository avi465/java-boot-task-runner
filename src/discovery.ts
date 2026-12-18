import * as fs from 'fs';
import * as path from 'path';
import {
  parsePropertiesEntries,
  parseYamlEntries,
} from './propertiesStore';
import {
  BuildTool,
  CommandRunnerConfig,
  DiscoveredSpringApp,
  LaunchRunnerConfig,
} from './types';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'target',
  'build',
  'out',
  'dist',
  '.gradle',
  '.idea',
  '.vscode-test',
  '.mvn',
]);

export interface DiscoveryResult {
  springApps: DiscoveredSpringApp[];
  launchConfigs: LaunchRunnerConfig[];
  discoveredTasks: CommandRunnerConfig[];
  availableProfiles: string[];
}

/**
 * Strips single-line/multi-line comments and trailing commas from JSONC content
 * without corrupting string literals.
 */
export function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      } else if (ch === '\n') {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  // Remove trailing commas before } or ] outside strings
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function parseSpringMainClass(
  content: string,
  filePath: string
): { mainClass: string; simpleName: string } | undefined {
  if (!/@SpringBootApplication\b/.test(content)) {
    return undefined;
  }

  // Verify it has a main method (Java or Kotlin)
  const hasMain =
    /\bpublic\s+static\s+void\s+main\s*\(/.test(content) ||
    /\bfun\s+main\s*\(/.test(content);
  if (!hasMain) {
    return undefined;
  }

  const pkgMatch = content.match(/^\s*package\s+([\w.]+)\s*;?/m);
  const pkg = pkgMatch?.[1];

  const isKotlin = filePath.endsWith('.kt');
  const classMatch = content.match(
    /\b(?:public\s+|open\s+|final\s+|abstract\s+)*(?:class|object)\s+([A-Za-z_]\w*)/
  );
  const simpleName =
    classMatch?.[1] ??
    (isKotlin ? `${path.basename(filePath, '.kt')}Kt` : path.basename(filePath, '.java'));

  const mainClass = pkg ? `${pkg}.${simpleName}` : simpleName;
  return { mainClass, simpleName };
}

export function parsePropertiesConfig(content: string): {
  port?: number;
  activeProfiles: string[];
} {
  let port: number | undefined;
  const activeProfiles: string[] = [];

  for (const entry of parsePropertiesEntries(content)) {
    if (entry.key === 'server.port') {
      const parsed = Number.parseInt(entry.value, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        port = parsed;
      }
    } else if (entry.key === 'spring.profiles.active') {
      for (const p of entry.value.split(',')) {
        const clean = p.trim();
        if (clean && !clean.startsWith('${')) {
          activeProfiles.push(clean);
        }
      }
    }
  }

  return { port, activeProfiles };
}

export function parseYamlConfig(content: string): {
  port?: number;
  activeProfiles: string[];
} {
  let port: number | undefined;
  const activeProfiles: string[] = [];

  for (const entry of parseYamlEntries(content)) {
    if (entry.key === 'server.port' && entry.value) {
      const parsed = Number.parseInt(entry.value, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        port = parsed;
      }
    } else if (
      (entry.key === 'spring.profiles.active' ||
        entry.key === 'spring.config.activate.on-profile') &&
      entry.value
    ) {
      const cleaned = entry.value.replace(/^\[|\]$/g, '');
      for (const p of cleaned.split(',')) {
        const clean = p.trim().replace(/^['"]|['"]$/g, '');
        if (clean && !clean.startsWith('${')) {
          activeProfiles.push(clean);
        }
      }
    }
  }

  return { port, activeProfiles };
}

function findNearestModuleDir(
  startFile: string,
  workspaceRoot: string
): { moduleDir: string; buildTool: Exclude<BuildTool, 'auto'>; projectName?: string } {
  let current = path.dirname(startFile);
  const rootResolved = path.resolve(workspaceRoot);

  while (true) {
    const hasPom = fs.existsSync(path.join(current, 'pom.xml'));
    const hasGradle =
      fs.existsSync(path.join(current, 'build.gradle')) ||
      fs.existsSync(path.join(current, 'build.gradle.kts'));

    if (hasPom) {
      const hasMvnw =
        fs.existsSync(path.join(current, 'mvnw')) ||
        fs.existsSync(path.join(current, 'mvnw.cmd')) ||
        fs.existsSync(path.join(rootResolved, 'mvnw')) ||
        fs.existsSync(path.join(rootResolved, 'mvnw.cmd'));
      const projectName = extractMavenArtifactId(path.join(current, 'pom.xml'));
      return {
        moduleDir: current,
        buildTool: hasMvnw ? 'mvnw' : 'mvn',
        projectName,
      };
    }

    if (hasGradle) {
      const hasGradlew =
        fs.existsSync(path.join(current, 'gradlew')) ||
        fs.existsSync(path.join(current, 'gradlew.bat')) ||
        fs.existsSync(path.join(rootResolved, 'gradlew')) ||
        fs.existsSync(path.join(rootResolved, 'gradlew.bat'));
      const projectName = extractGradleProjectName(current);
      return {
        moduleDir: current,
        buildTool: hasGradlew ? 'gradlew' : 'gradle',
        projectName,
      };
    }

    if (path.resolve(current) === rootResolved) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return {
    moduleDir: workspaceRoot,
    buildTool: 'java',
  };
}

function extractMavenArtifactId(pomPath: string): string | undefined {
  try {
    const content = fs.readFileSync(pomPath, 'utf8');
    // Remove <parent>...</parent> and <dependencies>...</dependencies> blocks so we grab the module's own artifactId
    const stripped = content
      .replace(/<parent>[\s\S]*?<\/parent>/g, '')
      .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
      .replace(/<build>[\s\S]*?<\/build>/g, '');
    const match = stripped.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function extractGradleProjectName(moduleDir: string): string | undefined {
  for (const file of ['settings.gradle', 'settings.gradle.kts']) {
    const p = path.join(moduleDir, file);
    if (fs.existsSync(p)) {
      try {
        const content = fs.readFileSync(p, 'utf8');
        const match = content.match(/rootProject\.name\s*=\s*['"]([^'"]+)['"]/);
        if (match?.[1]) return match[1];
      } catch {
        // ignore
      }
    }
  }
  return path.basename(moduleDir);
}

function scanModuleResources(moduleDir: string): {
  profiles: Set<string>;
  port?: number;
} {
  const profiles = new Set<string>();
  let port: number | undefined;

  const candidateDirs = [
    path.join(moduleDir, 'src', 'main', 'resources'),
    path.join(moduleDir, 'src', 'main', 'resources', 'config'),
    path.join(moduleDir, 'config'),
    moduleDir,
  ];

  for (const resourceDir of candidateDirs) {
    if (!fs.existsSync(resourceDir)) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resourceDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      const fullPath = path.join(resourceDir, name);

      const propProfileMatch = name.match(/^(?:application|bootstrap)-([A-Za-z0-9_.-]+)\.properties$/i);
      if (propProfileMatch) {
        profiles.add(propProfileMatch[1]);
      }
      const ymlProfileMatch = name.match(/^(?:application|bootstrap)-([A-Za-z0-9_.-]+)\.ya?ml$/i);
      if (ymlProfileMatch) {
        profiles.add(ymlProfileMatch[1]);
      }

      try {
        if (/^(?:application|bootstrap)(?:-[A-Za-z0-9_.-]+)?\.properties$/i.test(name)) {
          const parsed = parsePropertiesConfig(fs.readFileSync(fullPath, 'utf8'));
          if (port === undefined || name.toLowerCase() === 'application.properties') {
            if (parsed.port !== undefined) port = parsed.port;
          }
          for (const p of parsed.activeProfiles) profiles.add(p);
        } else if (/^(?:application|bootstrap)(?:-[A-Za-z0-9_.-]+)?\.ya?ml$/i.test(name)) {
          const parsed = parseYamlConfig(fs.readFileSync(fullPath, 'utf8'));
          if (port === undefined || /^application\.ya?ml$/i.test(name)) {
            if (parsed.port !== undefined) port = parsed.port;
          }
          for (const p of parsed.activeProfiles) profiles.add(p);
        }
      } catch {
        // ignore unreadable config files
      }
    }
  }

  return { profiles, port };
}

function walkFiles(dir: string, collector: string[], maxFiles = 3000): void {
  if (collector.length >= maxFiles) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (collector.length >= maxFiles) return;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkFiles(path.join(dir, entry.name), collector, maxFiles);
    } else if (entry.isFile()) {
      collector.push(path.join(dir, entry.name));
    }
  }
}

export function discoverLaunchConfigs(workspaceRoot: string): LaunchRunnerConfig[] {
  const launchPath = path.join(workspaceRoot, '.vscode', 'launch.json');
  if (!fs.existsSync(launchPath)) {
    return [];
  }

  try {
    const raw = fs.readFileSync(launchPath, 'utf8');
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      configurations?: Array<{
        name?: string;
        type?: string;
        request?: string;
        mainClass?: string;
        projectName?: string;
        vmArgs?: string | string[];
        args?: string | string[];
        cwd?: string;
        hostName?: string;
        port?: number | string;
        env?: Record<string, string>;
      }>;
    };

    const configs = Array.isArray(parsed.configurations) ? parsed.configurations : [];
    const results: LaunchRunnerConfig[] = [];

    for (const cfg of configs) {
      if (!cfg?.name || !cfg?.type) continue;
      const vmArgsStr = Array.isArray(cfg.vmArgs)
        ? cfg.vmArgs.join(' ')
        : typeof cfg.vmArgs === 'string'
          ? cfg.vmArgs
          : undefined;
      const argsStr = Array.isArray(cfg.args)
        ? cfg.args.join(' ')
        : typeof cfg.args === 'string'
          ? cfg.args
          : undefined;
      const parsedPort =
        typeof cfg.port === 'number'
          ? cfg.port
          : typeof cfg.port === 'string'
            ? Number.parseInt(cfg.port, 10)
            : undefined;
      const envObj: Record<string, string> = {};
      if (cfg.env && typeof cfg.env === 'object') {
        for (const [k, v] of Object.entries(cfg.env)) {
          envObj[k] = String(v ?? '');
        }
      }

      results.push({
        id: `launch:${workspaceRoot}:${cfg.name}`,
        kind: 'launch',
        name: cfg.name,
        launchName: cfg.name,
        originalName: cfg.name,
        launchType: cfg.type,
        request: cfg.request ?? 'launch',
        workspaceFolderPath: workspaceRoot,
        supportsDebug: true,
        source: 'launch.json',
        ...(cfg.mainClass ? { mainClass: cfg.mainClass } : {}),
        ...(cfg.projectName ? { projectName: cfg.projectName } : {}),
        ...(vmArgsStr ? { vmArgs: vmArgsStr } : {}),
        ...(argsStr ? { args: argsStr } : {}),
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        ...(cfg.hostName ? { hostName: cfg.hostName } : {}),
        ...(parsedPort && Number.isFinite(parsedPort) ? { port: parsedPort } : {}),
        ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function discoverWorkspaceTasks(workspaceRoot: string): CommandRunnerConfig[] {
  const tasks: CommandRunnerConfig[] = [];
  const isWin = process.platform === 'win32';

  const hasMvnw =
    fs.existsSync(path.join(workspaceRoot, 'mvnw.cmd')) ||
    fs.existsSync(path.join(workspaceRoot, 'mvnw'));
  const hasPom = fs.existsSync(path.join(workspaceRoot, 'pom.xml'));
  if (hasMvnw || hasPom) {
    const mvnCmd = hasMvnw ? (isWin ? '.\\mvnw.cmd' : './mvnw') : 'mvn';
    tasks.push(
      {
        id: `task:${workspaceRoot}:mvn-clean-compile`,
        kind: 'task',
        name: 'Maven: clean compile',
        command: `${mvnCmd} clean compile`,
        cwd: workspaceRoot,
        env: {},
        category: 'Maven',
        source: 'discovered',
      },
      {
        id: `task:${workspaceRoot}:mvn-test`,
        kind: 'task',
        name: 'Maven: test',
        command: `${mvnCmd} test`,
        cwd: workspaceRoot,
        env: {},
        category: 'Maven',
        source: 'discovered',
      },
      {
        id: `task:${workspaceRoot}:mvn-package-skip-tests`,
        kind: 'task',
        name: 'Maven: clean package -DskipTests',
        command: `${mvnCmd} clean package -DskipTests`,
        cwd: workspaceRoot,
        env: {},
        category: 'Maven',
        source: 'discovered',
      }
    );
  }

  const hasGradlew =
    fs.existsSync(path.join(workspaceRoot, 'gradlew.bat')) ||
    fs.existsSync(path.join(workspaceRoot, 'gradlew'));
  const hasGradle =
    fs.existsSync(path.join(workspaceRoot, 'build.gradle')) ||
    fs.existsSync(path.join(workspaceRoot, 'build.gradle.kts'));
  if (hasGradlew || hasGradle) {
    const gradleCmd = hasGradlew ? (isWin ? '.\\gradlew.bat' : './gradlew') : 'gradle';
    tasks.push(
      {
        id: `task:${workspaceRoot}:gradle-build`,
        kind: 'task',
        name: 'Gradle: build',
        command: `${gradleCmd} build`,
        cwd: workspaceRoot,
        env: {},
        category: 'Gradle',
        source: 'discovered',
      },
      {
        id: `task:${workspaceRoot}:gradle-test`,
        kind: 'task',
        name: 'Gradle: test',
        command: `${gradleCmd} test`,
        cwd: workspaceRoot,
        env: {},
        category: 'Gradle',
        source: 'discovered',
      }
    );
  }

  const pkgPath = path.join(workspaceRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        for (const scriptName of Object.keys(pkg.scripts)) {
          tasks.push({
            id: `task:${workspaceRoot}:npm:${scriptName}`,
            kind: 'task',
            name: `npm: ${scriptName}`,
            command: `npm run ${scriptName}`,
            cwd: workspaceRoot,
            env: {},
            category: 'npm',
            source: 'discovered',
          });
        }
      }
    } catch {
      // ignore invalid package.json
    }
  }

  return tasks;
}

export function discoverWorkspace(
  workspaceRoot: string,
  includeAutoTasks = true
): DiscoveryResult {
  const allFiles: string[] = [];
  walkFiles(workspaceRoot, allFiles);

  const springApps: DiscoveredSpringApp[] = [];
  const profileSet = new Set<string>();

  for (const filePath of allFiles) {
    if (!filePath.endsWith('.java') && !filePath.endsWith('.kt')) {
      continue;
    }
    // Skip test sources
    const normalized = filePath.replace(/\\/g, '/');
    if (normalized.includes('/src/test/')) {
      continue;
    }

    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }

    const parsed = parseSpringMainClass(content, filePath);
    if (!parsed) continue;

    const moduleInfo = findNearestModuleDir(filePath, workspaceRoot);
    const resourceScan = scanModuleResources(moduleInfo.moduleDir);
    for (const p of resourceScan.profiles) {
      profileSet.add(p);
    }

    springApps.push({
      name: parsed.simpleName,
      mainClass: parsed.mainClass,
      filePath,
      moduleDir: moduleInfo.moduleDir,
      projectName: moduleInfo.projectName,
      buildTool: moduleInfo.buildTool,
      availableProfiles: Array.from(resourceScan.profiles).sort(),
      configuredPort: resourceScan.port,
    });
  }

  const launchConfigs = discoverLaunchConfigs(workspaceRoot);
  const discoveredTasks = includeAutoTasks ? discoverWorkspaceTasks(workspaceRoot) : [];

  return {
    springApps,
    launchConfigs,
    discoveredTasks,
    availableProfiles: Array.from(profileSet).sort(),
  };
}
