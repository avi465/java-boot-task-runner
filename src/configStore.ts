import * as fs from 'fs';
import * as path from 'path';
import {
  buildJavaDebugConfiguration,
} from './commandBuilder';
import { stripJsonComments } from './discovery';
import {
  CommandRunnerConfig,
  DiscoveredSpringApp,
  LaunchRunnerConfig,
  SpringRunnerConfig,
  WorkspaceConfigFile,
} from './types';

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export const RUNNER_CONFIG_REL_PATH = path.join('.vscode', 'eclipse-runner.json');

function toPortablePath(targetPath: string, workspaceRoot: string): string {
  const rel = path.relative(workspaceRoot, targetPath);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel ? rel.replace(/\\/g, '/') : '.';
  }
  return targetPath;
}

function fromPortablePath(storedPath: string, workspaceRoot: string): string {
  if (!storedPath || storedPath === '.') {
    return workspaceRoot;
  }
  if (path.isAbsolute(storedPath)) {
    return storedPath;
  }
  return path.resolve(workspaceRoot, storedPath);
}

export function loadWorkspaceConfigFile(workspaceRoot: string): WorkspaceConfigFile {
  const filePath = path.join(workspaceRoot, RUNNER_CONFIG_REL_PATH);
  if (!fs.existsSync(filePath)) {
    return {
      version: 1,
      springApps: [],
      commands: [],
    };
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(stripJsonComments(raw)) as Partial<WorkspaceConfigFile>;
    const springApps: SpringRunnerConfig[] = (Array.isArray(parsed.springApps)
      ? parsed.springApps
      : []
    ).map((app) => ({
      ...app,
      kind: 'spring',
      buildTool: app.buildTool ?? 'auto',
      moduleDir: fromPortablePath(app.moduleDir, workspaceRoot),
      ...(app.filePath
        ? { filePath: fromPortablePath(app.filePath, workspaceRoot) }
        : {}),
      profiles: Array.isArray(app.profiles) ? app.profiles : [],
      vmArgs: Array.isArray(app.vmArgs) ? app.vmArgs : [],
      programArgs: Array.isArray(app.programArgs) ? app.programArgs : [],
      env: app.env && typeof app.env === 'object' ? app.env : {},
    }));

    const commands: CommandRunnerConfig[] = (Array.isArray(parsed.commands)
      ? parsed.commands
      : []
    ).map((cmd) => ({
      ...cmd,
      kind: 'command',
      cwd: fromPortablePath(cmd.cwd, workspaceRoot),
      env: cmd.env && typeof cmd.env === 'object' ? cmd.env : {},
      source: 'user',
    }));

    return {
      version: 1,
      activeId: parsed.activeId,
      hiddenIds: Array.isArray(parsed.hiddenIds) ? parsed.hiddenIds : [],
      springApps,
      commands,
    };
  } catch {
    return {
      version: 1,
      springApps: [],
      commands: [],
    };
  }
}

export function saveWorkspaceConfigFile(
  workspaceRoot: string,
  data: WorkspaceConfigFile
): void {
  const filePath = path.join(workspaceRoot, RUNNER_CONFIG_REL_PATH);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const serializable: WorkspaceConfigFile = {
    version: 1,
    ...(data.activeId ? { activeId: data.activeId } : {}),
    ...(data.hiddenIds && data.hiddenIds.length > 0
      ? { hiddenIds: data.hiddenIds }
      : {}),
    springApps: data.springApps.map((app) => ({
      ...app,
      moduleDir: toPortablePath(app.moduleDir, workspaceRoot),
      ...(app.filePath
        ? { filePath: toPortablePath(app.filePath, workspaceRoot) }
        : {}),
    })),
    commands: data.commands.map((cmd) => ({
      ...cmd,
      cwd: toPortablePath(cmd.cwd, workspaceRoot),
    })),
  };

  fs.writeFileSync(filePath, JSON.stringify(serializable, null, 2) + '\n', 'utf8');
}

export function mergeDiscoveredAndSavedSpringApps(
  discovered: DiscoveredSpringApp[],
  saved: SpringRunnerConfig[],
  hiddenIds: string[] = []
): SpringRunnerConfig[] {
  const hiddenSet = new Set(hiddenIds);
  const result: SpringRunnerConfig[] = [];
  const usedSavedIds = new Set<string>();

  for (const d of discovered) {
    const defaultId = `spring:${d.mainClass}:${d.moduleDir}`;
    if (hiddenSet.has(defaultId)) {
      continue;
    }
    const existing = saved.find(
      (s) =>
        s.id === defaultId ||
        (process.platform === 'win32' && s.id.toLowerCase() === defaultId.toLowerCase()) ||
        (s.mainClass === d.mainClass &&
          normalizePathForCompare(s.moduleDir) === normalizePathForCompare(d.moduleDir) &&
          !usedSavedIds.has(s.id))
    );

    if (existing) {
      usedSavedIds.add(existing.id);
      result.push({
        ...existing,
        filePath: existing.filePath ?? d.filePath,
        projectName: existing.projectName ?? d.projectName,
        port: existing.port ?? d.configuredPort,
        source: existing.source ?? 'discovered',
      });
    } else {
      result.push({
        id: defaultId,
        kind: 'spring',
        name: d.name,
        mainClass: d.mainClass,
        filePath: d.filePath,
        moduleDir: d.moduleDir,
        projectName: d.projectName,
        buildTool: 'auto',
        profiles: [],
        port: d.configuredPort,
        vmArgs: [],
        programArgs: [],
        env: {},
        autoOpenBrowser: false,
        clearBeforeRun: true,
        source: 'discovered',
      });
    }
  }

  // Keep any user-defined or duplicated Spring configurations
  for (const s of saved) {
    if (!usedSavedIds.has(s.id)) {
      result.push({
        ...s,
        source: 'user',
      });
    }
  }

  return result;
}

export function syncSpringConfigToLaunchJson(
  workspaceRoot: string,
  config: SpringRunnerConfig
): string {
  const launchPath = path.join(workspaceRoot, '.vscode', 'launch.json');
  fs.mkdirSync(path.dirname(launchPath), { recursive: true });

  let launchDoc: {
    version: string;
    configurations: Array<Record<string, unknown>>;
  } = {
    version: '0.2.0',
    configurations: [],
  };

  if (fs.existsSync(launchPath)) {
    try {
      const raw = fs.readFileSync(launchPath, 'utf8');
      const parsed = JSON.parse(stripJsonComments(raw)) as {
        version?: string;
        configurations?: Array<Record<string, unknown>>;
      };
      launchDoc = {
        version: parsed.version ?? '0.2.0',
        configurations: Array.isArray(parsed.configurations)
          ? parsed.configurations
          : [],
      };
    } catch {
      // Preserve backup before overwriting malformed launch.json
      const backupPath = `${launchPath}.bak`;
      fs.copyFileSync(launchPath, backupPath);
    }
  }

  const entry = buildJavaDebugConfiguration(config) as Record<string, unknown>;
  const existingIdx = launchDoc.configurations.findIndex(
    (c) => c.name === entry.name && c.type === 'java'
  );

  if (existingIdx >= 0) {
    launchDoc.configurations[existingIdx] = entry;
  } else {
    launchDoc.configurations.push(entry);
  }

  fs.writeFileSync(launchPath, JSON.stringify(launchDoc, null, 2) + '\n', 'utf8');
  return launchPath;
}

export function updateLaunchConfigInLaunchJson(
  workspaceRoot: string,
  config: LaunchRunnerConfig
): string {
  const launchPath = path.join(workspaceRoot, '.vscode', 'launch.json');
  fs.mkdirSync(path.dirname(launchPath), { recursive: true });

  let launchDoc: {
    version: string;
    configurations: Array<Record<string, unknown>>;
  } = {
    version: '0.2.0',
    configurations: [],
  };

  if (fs.existsSync(launchPath)) {
    try {
      const raw = fs.readFileSync(launchPath, 'utf8');
      const parsed = JSON.parse(stripJsonComments(raw)) as {
        version?: string;
        configurations?: Array<Record<string, unknown>>;
      };
      launchDoc = {
        version: parsed.version ?? '0.2.0',
        configurations: Array.isArray(parsed.configurations)
          ? parsed.configurations
          : [],
      };
    } catch {
      const backupPath = `${launchPath}.bak`;
      fs.copyFileSync(launchPath, backupPath);
    }
  }

  const lookupName = config.originalName ?? config.launchName;
  const idx = launchDoc.configurations.findIndex((c) => c.name === lookupName);
  const existing = idx >= 0 ? { ...launchDoc.configurations[idx] } : {};

  existing.name = config.name;
  existing.type = config.launchType || existing.type || 'java';
  existing.request = config.request || existing.request || 'launch';

  const setOrDelete = (key: string, val: unknown) => {
    if (
      val === undefined ||
      val === '' ||
      (typeof val === 'object' && val !== null && Object.keys(val).length === 0)
    ) {
      delete existing[key];
    } else {
      existing[key] = val;
    }
  };

  setOrDelete('mainClass', config.mainClass);
  setOrDelete('projectName', config.projectName);
  setOrDelete('vmArgs', config.vmArgs);
  setOrDelete('args', config.args);
  setOrDelete('cwd', config.cwd);
  setOrDelete('hostName', config.hostName);
  setOrDelete('port', config.port);
  setOrDelete('env', config.env);

  if (idx >= 0) {
    launchDoc.configurations[idx] = existing;
  } else {
    launchDoc.configurations.push(existing);
  }

  fs.writeFileSync(launchPath, JSON.stringify(launchDoc, null, 2) + '\n', 'utf8');
  return launchPath;
}
