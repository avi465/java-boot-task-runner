import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  buildJavaDebugConfiguration,
  buildSpringRunExecution,
  detectListeningPortFromLine,
  isJdwpListeningLine,
  isSpringStartedLine,
} from '../commandBuilder';
import {
  loadWorkspaceConfigFile,
  mergeDiscoveredAndSavedSpringApps,
  saveWorkspaceConfigFile,
  syncSpringConfigToLaunchJson,
  updateLaunchConfigInLaunchJson,
} from '../configStore';
import {
  discoverLaunchConfigs,
  discoverWorkspace,
  parsePropertiesConfig,
  parseSpringMainClass,
  parseYamlConfig,
  stripJsonComments,
} from '../discovery';
import {
  applyPropertyFileUpdate,
  discoverModulePropertyFiles,
  parsePropertiesEntries,
  parseYamlEntries,
  updatePropertiesContent,
  updateYamlContent,
} from '../propertiesStore';
import { SpringRunnerConfig } from '../types';

test('parseSpringMainClass detects Java and Kotlin Spring Boot entrypoints', () => {
  const javaSrc = `
    package com.acme.orders;
    import org.springframework.boot.SpringApplication;
    import org.springframework.boot.autoconfigure.SpringBootApplication;

    @SpringBootApplication
    public class OrdersApplication {
      public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
      }
    }
  `;
  const parsedJava = parseSpringMainClass(javaSrc, 'OrdersApplication.java');
  assert.equal(parsedJava?.mainClass, 'com.acme.orders.OrdersApplication');
  assert.equal(parsedJava?.simpleName, 'OrdersApplication');

  const ktSrc = `
    package com.acme.billing
    import org.springframework.boot.autoconfigure.SpringBootApplication

    @SpringBootApplication
    class BillingApp

    fun main(args: Array<String>) {}
  `;
  const parsedKt = parseSpringMainClass(ktSrc, 'BillingApp.kt');
  assert.equal(parsedKt?.mainClass, 'com.acme.billing.BillingApp');

  const helperSrc = `
    package com.acme.orders;
    public class OrderHelper { public void help() {} }
  `;
  assert.equal(parseSpringMainClass(helperSrc, 'OrderHelper.java'), undefined);
});

test('parsePropertiesConfig and parseYamlConfig extract port and profiles', () => {
  const props = `
    # App config
    server.port=8085
    spring.profiles.active=dev,local
  `;
  const pResult = parsePropertiesConfig(props);
  assert.equal(pResult.port, 8085);
  assert.deepEqual(pResult.activeProfiles, ['dev', 'local']);

  const yml = `
    server:
      port: 9091 # inline comment
    spring:
      profiles:
        active: stage
  `;
  const yResult = parseYamlConfig(yml);
  assert.equal(yResult.port, 9091);
  assert.deepEqual(yResult.activeProfiles, ['stage']);
});

test('stripJsonComments preserves URL strings while removing comments and trailing commas', () => {
  const jsonc = `{
    // comment line
    "configurations": [
      {
        "name": "API",
        "url": "http://localhost:8080/health", /* block */
      },
    ]
  }`;
  const parsed = JSON.parse(stripJsonComments(jsonc)) as {
    configurations: Array<{ name: string; url: string }>;
  };
  assert.equal(parsed.configurations.length, 1);
  assert.equal(parsed.configurations[0].url, 'http://localhost:8080/health');
});

test('discoverWorkspace finds Spring apps, profiles, launch.json, and tasks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-boot-runner-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'pom.xml'),
      '<project><artifactId>demo-service</artifactId></project>'
    );
    fs.writeFileSync(path.join(tmp, 'mvnw.cmd'), '@echo off\r\n');
    const srcDir = path.join(tmp, 'src', 'main', 'java', 'com', 'demo');
    const resDir = path.join(tmp, 'src', 'main', 'resources');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(resDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcDir, 'DemoApplication.java'),
      `package com.demo;
      @SpringBootApplication
      public class DemoApplication {
        public static void main(String[] args) {}
      }`
    );
    fs.writeFileSync(path.join(resDir, 'application.yml'), 'server:\n  port: 8181\n');
    fs.writeFileSync(path.join(resDir, 'application-dev.yml'), 'server:\n  port: 8182\n');
    fs.writeFileSync(path.join(resDir, 'application-prod.properties'), 'server.port=8080\n');

    fs.mkdirSync(path.join(tmp, '.vscode'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.vscode', 'launch.json'),
      `{
        // Existing launch config
        "version": "0.2.0",
        "configurations": [
          { "name": "Attach Remote", "type": "java", "request": "attach" }
        ]
      }`
    );

    const res = discoverWorkspace(tmp, true);
    assert.equal(res.springApps.length, 1);
    assert.equal(res.springApps[0].mainClass, 'com.demo.DemoApplication');
    assert.equal(res.springApps[0].buildTool, 'mvnw');
    assert.equal(res.springApps[0].projectName, 'demo-service');
    assert.equal(res.springApps[0].configuredPort, 8181);
    assert.deepEqual(res.availableProfiles, ['dev', 'prod']);
    assert.equal(res.launchConfigs.length, 1);
    assert.equal(res.launchConfigs[0].name, 'Attach Remote');
    assert.ok(res.discoveredTasks.some((t) => t.name.includes('Maven:')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildSpringRunExecution and debug config builders produce expected flags', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-boot-cmd-'));
  try {
    fs.writeFileSync(path.join(tmp, 'pom.xml'), '<project></project>');
    fs.writeFileSync(path.join(tmp, 'mvnw.cmd'), '');

    const cfg: SpringRunnerConfig = {
      id: 'spring:com.demo.App',
      kind: 'spring',
      name: 'DemoApp',
      mainClass: 'com.demo.App',
      moduleDir: tmp,
      projectName: 'demo',
      buildTool: 'auto',
      profiles: ['dev', 'local'],
      port: 9000,
      vmArgs: ['-Xmx512m'],
      programArgs: ['--debug'],
      env: { MY_TOKEN: '123' },
    };

    const execWin = buildSpringRunExecution(cfg, {
      jdwpPort: 5005,
      platform: 'win32',
    });
    assert.ok(execWin.executable.endsWith('mvnw.cmd'));
    assert.ok(execWin.args.includes('spring-boot:run'));
    assert.ok(execWin.args.includes('-Dspring-boot.run.profiles=dev,local'));
    assert.ok(
      execWin.args.some(
        (a) =>
          a.startsWith('-Dspring-boot.run.jvmArguments=') &&
          a.includes('-Xmx512m') &&
          a.includes('address=*:5005')
      )
    );
    assert.ok(
      execWin.args.some(
        (a) =>
          a.startsWith('-Dspring-boot.run.arguments=') &&
          a.includes('--server.port=9000')
      )
    );

    const dbg = buildJavaDebugConfiguration(cfg);
    assert.equal(dbg.type, 'java');
    assert.equal(dbg.mainClass, 'com.demo.App');
    assert.ok(dbg.vmArgs?.includes('-Dspring.profiles.active=dev,local'));
    assert.ok(dbg.args?.includes('--server.port=9000'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('log line detectors recognize Spring ports, startup, and JDWP', () => {
  assert.equal(
    detectListeningPortFromLine(
      '2026-12-11 INFO o.s.b.w.embedded.tomcat.TomcatWebServer : Tomcat started on port 8080 (http)'
    ),
    8080
  );
  assert.equal(
    detectListeningPortFromLine('Netty started on port 9095'),
    9095
  );
  assert.equal(
    isSpringStartedLine('Started DemoApplication in 2.345 seconds (process running for 2.8)'),
    true
  );
  assert.equal(
    isJdwpListeningLine('Listening for transport dt_socket at address: 5005'),
    true
  );
});

test('configStore persists portable paths, respects hiddenIds, and syncs launch.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-boot-store-'));
  try {
    const subModule = path.join(tmp, 'services', 'api');
    fs.mkdirSync(subModule, { recursive: true });

    const app: SpringRunnerConfig = {
      id: `spring:com.api.App:${subModule}`,
      kind: 'spring',
      name: 'API Service',
      mainClass: 'com.api.App',
      moduleDir: subModule,
      buildTool: 'mvnw',
      profiles: ['dev'],
      port: 8081,
      vmArgs: ['-Xms128m'],
      programArgs: [],
      env: { API_ENV: 'dev' },
      source: 'discovered',
    };

    saveWorkspaceConfigFile(tmp, {
      version: 1,
      activeId: app.id,
      hiddenIds: ['spring:com.hidden.App:' + tmp],
      springApps: [app],
      commands: [
        {
          id: 'cmd:1',
          kind: 'command',
          name: 'Build',
          command: 'mvn test',
          cwd: tmp,
          env: {},
          source: 'user',
        },
      ],
    });

    const loaded = loadWorkspaceConfigFile(tmp);
    assert.equal(loaded.activeId, app.id);
    assert.equal(loaded.springApps[0].moduleDir, subModule);
    assert.equal(loaded.commands[0].cwd, tmp);

    const merged = mergeDiscoveredAndSavedSpringApps(
      [
        {
          name: 'HiddenApp',
          mainClass: 'com.hidden.App',
          filePath: path.join(tmp, 'HiddenApp.java'),
          moduleDir: tmp,
          buildTool: 'mvnw',
          availableProfiles: [],
        },
        {
          name: 'App',
          mainClass: 'com.api.App',
          filePath: path.join(subModule, 'App.java'),
          moduleDir: subModule,
          buildTool: 'mvnw',
          availableProfiles: ['dev'],
        },
      ],
      loaded.springApps,
      loaded.hiddenIds
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0].name, 'API Service');

    const launchPath = syncSpringConfigToLaunchJson(tmp, app);
    const launchParsed = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as {
      configurations: Array<{ name: string; mainClass: string }>;
    };
    assert.equal(launchParsed.configurations.length, 1);
    assert.equal(launchParsed.configurations[0].name, 'API Service');
    assert.equal(launchParsed.configurations[0].mainClass, 'com.api.App');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('propertiesStore parses and updates .properties preserving comments and separators', () => {
  const original = [
    '# Server settings',
    'server.port=8080',
    'spring.application.name: orders-api',
    'logging.level.root=INFO',
    '',
  ].join('\r\n');

  const entries = parsePropertiesEntries(original);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].key, 'server.port');
  assert.equal(entries[0].value, '8080');
  assert.equal(entries[0].comment, 'Server settings');
  assert.equal(entries[1].key, 'spring.application.name');
  assert.equal(entries[1].value, 'orders-api');

  const updated = updatePropertiesContent(original, [
    { key: 'server.port', value: '9090' },
    { key: 'spring.application.name', value: 'orders-v2' },
    { key: 'management.endpoints.web.exposure.include', value: 'health,info' },
  ]);

  assert.ok(updated.includes('# Server settings\r\n'));
  assert.ok(updated.includes('server.port=9090\r\n'));
  assert.ok(updated.includes('spring.application.name: orders-v2\r\n'));
  assert.ok(!updated.includes('logging.level.root'));
  assert.ok(updated.includes('management.endpoints.web.exposure.include=health,info'));
});

test('propertiesStore parses and updates YAML preserving comments, nesting, and lists', () => {
  const original = [
    'server:',
    '  port: 8080 # HTTP port',
    'spring:',
    '  application:',
    '    name: "billing-service"',
    '  profiles:',
    '    active:',
    '      - dev',
    '      - local',
    'logging:',
    '  level:',
    '    root: INFO',
    '',
  ].join('\n');

  const entries = parseYamlEntries(original);
  assert.equal(entries.find((e) => e.key === 'server.port')?.value, '8080');
  assert.equal(entries.find((e) => e.key === 'server.port')?.comment, 'HTTP port');
  assert.equal(entries.find((e) => e.key === 'spring.application.name')?.value, 'billing-service');
  assert.equal(entries.find((e) => e.key === 'spring.profiles.active')?.value, 'dev, local');
  assert.equal(entries.find((e) => e.key === 'logging.level.root')?.value, 'INFO');

  const yCfg = parseYamlConfig(original);
  assert.equal(yCfg.port, 8080);
  assert.deepEqual(yCfg.activeProfiles, ['dev', 'local']);

  const updated = updateYamlContent(original, [
    { key: 'server.port', value: '9191', docIndex: 0 },
    { key: 'spring.application.name', value: 'billing-v2', docIndex: 0 },
    { key: 'spring.profiles.active', value: 'prod', docIndex: 0 },
    { key: 'server.servlet.context-path', value: '/api', docIndex: 0 },
  ]);

  assert.ok(updated.includes('  port: 9191 # HTTP port'));
  assert.ok(updated.includes('    name: "billing-v2"'));
  assert.ok(updated.includes('      - prod'));
  assert.ok(!updated.includes('      - local'));
  assert.ok(!updated.includes('root: INFO'));
  assert.ok(updated.includes('    context-path: /api'));
});

test('discoverModulePropertyFiles and applyPropertyFileUpdate work end-to-end', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-boot-props-'));
  try {
    const resDir = path.join(tmp, 'src', 'main', 'resources');
    const cfgDir = path.join(resDir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });

    const baseProps = path.join(resDir, 'application.properties');
    const devYml = path.join(resDir, 'application-dev.yml');
    const bootYml = path.join(cfgDir, 'bootstrap.yml');
    fs.writeFileSync(baseProps, 'server.port=8080\nspring.profiles.active=dev\n', 'utf8');
    fs.writeFileSync(devYml, 'server:\n  port: 8082\n', 'utf8');
    fs.writeFileSync(bootYml, 'spring:\n  cloud:\n    config:\n      enabled: true\n', 'utf8');

    const files = discoverModulePropertyFiles(tmp, tmp);
    assert.equal(files.length, 3);
    assert.equal(files[0].fileName, 'application.properties');
    assert.equal(files[1].fileName, 'application-dev.yml');
    assert.equal(files[1].profile, 'dev');
    assert.equal(files[2].fileName, 'bootstrap.yml');

    applyPropertyFileUpdate({
      filePath: baseProps,
      format: 'properties',
      entries: [
        { key: 'server.port', value: '8888' },
        { key: 'spring.profiles.active', value: 'dev,local' },
      ],
    });
    const after = fs.readFileSync(baseProps, 'utf8');
    assert.ok(after.includes('server.port=8888'));
    assert.ok(after.includes('spring.profiles.active=dev,local'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('discoverLaunchConfigs loads full properties and updateLaunchConfigInLaunchJson preserves extra keys', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-boot-launch-'));
  try {
    const vscodeDir = path.join(tmp, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    const launchPath = path.join(vscodeDir, 'launch.json');
    fs.writeFileSync(
      launchPath,
      JSON.stringify(
        {
          version: '0.2.0',
          configurations: [
            {
              type: 'java',
              name: 'Orders API',
              request: 'launch',
              mainClass: 'com.acme.OrdersApp',
              projectName: 'orders',
              vmArgs: '-Xmx512m',
              args: '--spring.profiles.active=dev',
              env: { DB_HOST: 'localhost' },
              console: 'internalConsole',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const discovered = discoverLaunchConfigs(tmp);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].mainClass, 'com.acme.OrdersApp');
    assert.equal(discovered[0].projectName, 'orders');
    assert.equal(discovered[0].vmArgs, '-Xmx512m');
    assert.equal(discovered[0].args, '--spring.profiles.active=dev');
    assert.deepEqual(discovered[0].env, { DB_HOST: 'localhost' });

    updateLaunchConfigInLaunchJson(tmp, {
      ...discovered[0],
      vmArgs: '-Xmx1024m',
      env: { DB_HOST: '127.0.0.1', DEBUG: 'true' },
    });

    const parsed = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as {
      configurations: Array<Record<string, unknown>>;
    };
    assert.equal(parsed.configurations[0].vmArgs, '-Xmx1024m');
    assert.deepEqual(parsed.configurations[0].env, {
      DB_HOST: '127.0.0.1',
      DEBUG: 'true',
    });
    assert.equal(parsed.configurations[0].console, 'internalConsole');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
