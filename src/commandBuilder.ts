import * as fs from 'fs';
import * as path from 'path';
import { BuildTool, SpringRunnerConfig } from './types';

export interface BuiltExecution {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  displayCommand: string;
}

export function resolveEffectiveBuildTool(
  configured: BuildTool,
  moduleDir: string
): Exclude<BuildTool, 'auto'> {
  if (configured !== 'auto') {
    return configured;
  }

  if (
    fs.existsSync(path.join(moduleDir, 'mvnw.cmd')) ||
    fs.existsSync(path.join(moduleDir, 'mvnw'))
  ) {
    return 'mvnw';
  }
  if (fs.existsSync(path.join(moduleDir, 'pom.xml'))) {
    return 'mvn';
  }
  if (
    fs.existsSync(path.join(moduleDir, 'gradlew.bat')) ||
    fs.existsSync(path.join(moduleDir, 'gradlew'))
  ) {
    return 'gradlew';
  }
  if (
    fs.existsSync(path.join(moduleDir, 'build.gradle')) ||
    fs.existsSync(path.join(moduleDir, 'build.gradle.kts'))
  ) {
    return 'gradle';
  }
  return 'java';
}

function findWrapperExecutable(
  moduleDir: string,
  unixName: string,
  winName: string,
  fallback: string,
  platform: NodeJS.Platform
): string {
  const targetName = platform === 'win32' ? winName : unixName;
  let current = path.resolve(moduleDir);
  while (true) {
    const candidate = path.join(current, targetName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fallback;
}

export function buildSpringRunExecution(
  config: SpringRunnerConfig,
  options?: {
    jdwpPort?: number;
    platform?: NodeJS.Platform;
  }
): BuiltExecution {
  const platform = options?.platform ?? process.platform;
  const tool = resolveEffectiveBuildTool(config.buildTool, config.moduleDir);

  const vmArgs = [...config.vmArgs];
  if (options?.jdwpPort) {
    vmArgs.push(
      `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:${options.jdwpPort}`
    );
  }

  const programArgs = [...config.programArgs];
  if (config.port && !programArgs.some((a) => a.startsWith('--server.port'))) {
    programArgs.push(`--server.port=${config.port}`);
  }

  const env: Record<string, string> = { ...config.env };

  if (tool === 'mvnw' || tool === 'mvn') {
    const executable =
      tool === 'mvnw'
        ? findWrapperExecutable(config.moduleDir, 'mvnw', 'mvnw.cmd', 'mvn', platform)
        : 'mvn';
    const args: string[] = ['spring-boot:run'];

    if (config.mainClass) {
      args.push(`-Dspring-boot.run.mainClass=${config.mainClass}`);
    }
    if (config.profiles.length > 0) {
      args.push(`-Dspring-boot.run.profiles=${config.profiles.join(',')}`);
    }
    if (vmArgs.length > 0) {
      args.push(`-Dspring-boot.run.jvmArguments=${vmArgs.join(' ')}`);
    }
    if (programArgs.length > 0) {
      args.push(`-Dspring-boot.run.arguments=${programArgs.join(' ')}`);
    }

    return {
      executable,
      args,
      cwd: config.moduleDir,
      env,
      displayCommand: `${path.basename(executable)} ${args.join(' ')}`,
    };
  }

  if (tool === 'gradlew' || tool === 'gradle') {
    const executable =
      tool === 'gradlew'
        ? findWrapperExecutable(
            config.moduleDir,
            'gradlew',
            'gradlew.bat',
            'gradle',
            platform
          )
        : 'gradle';

    const bootArgs = [...programArgs];
    if (config.profiles.length > 0) {
      bootArgs.push(`--spring.profiles.active=${config.profiles.join(',')}`);
    }

    const args: string[] = ['bootRun'];
    if (bootArgs.length > 0) {
      args.push(`--args=${bootArgs.join(' ')}`);
    }
    if (vmArgs.length > 0) {
      const existing = env.JAVA_TOOL_OPTIONS ? `${env.JAVA_TOOL_OPTIONS} ` : '';
      env.JAVA_TOOL_OPTIONS = `${existing}${vmArgs.join(' ')}`.trim();
    }

    return {
      executable,
      args,
      cwd: config.moduleDir,
      env,
      displayCommand: `${path.basename(executable)} ${args.join(' ')}`,
    };
  }

  // Fallback direct java execution
  const args: string[] = [...vmArgs];
  if (config.profiles.length > 0) {
    args.push(`-Dspring.profiles.active=${config.profiles.join(',')}`);
  }
  if (config.mainClass) {
    args.push(config.mainClass);
  }
  args.push(...programArgs);

  return {
    executable: 'java',
    args,
    cwd: config.moduleDir,
    env,
    displayCommand: `java ${args.join(' ')}`,
  };
}

export function buildJavaDebugConfiguration(config: SpringRunnerConfig): {
  type: string;
  name: string;
  request: string;
  mainClass: string;
  projectName?: string;
  vmArgs?: string;
  args?: string;
  env?: Record<string, string>;
  cwd?: string;
} {
  const vmArgs = [...config.vmArgs];
  if (config.profiles.length > 0) {
    vmArgs.push(`-Dspring.profiles.active=${config.profiles.join(',')}`);
  }

  const programArgs = [...config.programArgs];
  if (config.port && !programArgs.some((a) => a.startsWith('--server.port'))) {
    programArgs.push(`--server.port=${config.port}`);
  }

  const result: {
    type: string;
    name: string;
    request: string;
    mainClass: string;
    projectName?: string;
    vmArgs?: string;
    args?: string;
    env?: Record<string, string>;
    cwd?: string;
  } = {
    type: 'java',
    name: config.name,
    request: 'launch',
    mainClass: config.mainClass,
    cwd: config.moduleDir,
  };

  if (config.projectName) {
    result.projectName = config.projectName;
  }
  if (vmArgs.length > 0) {
    result.vmArgs = vmArgs.join(' ');
  }
  if (programArgs.length > 0) {
    result.args = programArgs.join(' ');
  }
  if (Object.keys(config.env).length > 0) {
    result.env = { ...config.env };
  }

  return result;
}

export function buildJdwpAttachDebugConfiguration(
  name: string,
  port: number,
  projectName?: string
): {
  type: string;
  name: string;
  request: string;
  hostName: string;
  port: number;
  projectName?: string;
} {
  return {
    type: 'java',
    name: `${name} (JDWP Attach :${port})`,
    request: 'attach',
    hostName: 'localhost',
    port,
    ...(projectName ? { projectName } : {}),
  };
}

export function detectListeningPortFromLine(line: string): number | undefined {
  // Matches Spring Boot Tomcat/Netty/Jetty/Undertow startup log lines
  const match =
    line.match(/(?:Tomcat|Netty|Jetty|Undertow)\s+(?:initialized|started)\s+on\s+port(?:\(s\))?:?\s*(\d{2,5})/i) ??
    line.match(/LiveReload server is running on port\s+(\d{2,5})/i);
  if (!match) return undefined;
  const port = Number.parseInt(match[1], 10);
  return Number.isFinite(port) && port > 0 && port <= 65535 ? port : undefined;
}

export function isJdwpListeningLine(line: string): boolean {
  return /Listening for transport dt_socket at address:\s*\d+/i.test(line);
}

export function isSpringStartedLine(line: string): boolean {
  return /\bStarted\s+\S+\s+in\s+[\d.]+\s+seconds/i.test(line);
}
