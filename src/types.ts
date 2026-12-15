export type BuildTool = 'auto' | 'mvnw' | 'mvn' | 'gradlew' | 'gradle' | 'java';

export type RunnerKind = 'spring' | 'launch' | 'command' | 'task';

export type RunStatus = 'stopped' | 'starting' | 'running' | 'debugging';

export interface SpringRunnerConfig {
  id: string;
  kind: 'spring';
  name: string;
  mainClass: string;
  filePath?: string;
  moduleDir: string;
  projectName?: string;
  buildTool: BuildTool;
  profiles: string[];
  port?: number;
  vmArgs: string[];
  programArgs: string[];
  env: Record<string, string>;
  jdwpPort?: number;
  autoOpenBrowser?: boolean;
  clearBeforeRun?: boolean;
  source?: 'discovered' | 'user';
}

export interface CommandRunnerConfig {
  id: string;
  kind: 'command' | 'task';
  name: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  clearBeforeRun?: boolean;
  category?: string;
  source?: 'discovered' | 'user';
}

export interface LaunchRunnerConfig {
  id: string;
  kind: 'launch';
  name: string;
  launchName: string;
  launchType: string;
  request: string;
  workspaceFolderPath: string;
  supportsDebug: boolean;
  source: 'launch.json';
}

export type AnyRunnerConfig =
  | SpringRunnerConfig
  | CommandRunnerConfig
  | LaunchRunnerConfig;

export interface WorkspaceConfigFile {
  version: 1;
  activeId?: string;
  hiddenIds?: string[];
  springApps: SpringRunnerConfig[];
  commands: CommandRunnerConfig[];
}

export interface DiscoveredSpringApp {
  name: string;
  mainClass: string;
  filePath: string;
  moduleDir: string;
  projectName?: string;
  buildTool: Exclude<BuildTool, 'auto'>;
  availableProfiles: string[];
  configuredPort?: number;
}

export interface RuntimeEntry {
  id: string;
  status: RunStatus;
  pid?: number;
  detectedPort?: number;
  startedAt?: number;
  debugSessionId?: string;
  lastExitCode?: number | null;
}
