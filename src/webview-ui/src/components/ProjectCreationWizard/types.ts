import { architectureOption } from '../../../../shared/architectureStyles';
import type { IconName } from '../ui/iconNames';
import { TEST_AUTOMATION_OPTIONS } from '../../../../shared/testAutomationSuite';
import { monorepoStackOption } from '../../../../shared/monorepoStacks';

export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  icon: IconName;
  category: 'frontend' | 'backend' | 'fullstack' | 'cli' | 'library' | 'documentation' | 'mobile' | 'monorepo' | 'testing';
  options: TemplateOption[];
}

export interface TemplateOption {
  id: string;
  label: string;
  type: 'boolean' | 'select' | 'input';
  default: any;
  options?: string[];  // For select type
  /** Friendly labels for a `select`'s ids — a raw id like `modular-monolith` is not a UI string. */
  optionLabels?: Record<string, string>;
  description?: string;
  /** Conditional visibility: the options step hides a control when this returns false. */
  showWhen?: (options: Record<string, any>) => boolean;
}

/**
 * A command the user still has to run after scaffolding — surfaced as the
 * wizard's final "Next Steps" step instead of a throwaway warning toast.
 * Flutter is the canonical case: the SDK, not the scaffold, owns the native
 * `android/`/`ios/` runners.
 */
export interface PostCreateStep {
  /** Short imperative title, e.g. "Generate the native runners". */
  label: string;
  /** Command to run in the project root (copyable in the wizard). */
  command?: string;
  /** Why the step is needed / what it produces. */
  detail?: string;
}

export interface WizardState {
  step: number;
  templateId: string | null;
  projectName: string;
  projectDescription: string;
  projectVersion: string;
  templateOptions: Record<string, any>;
  adoIntegration: boolean;
  adoWorkItemType: string;
  adoAreaPath: string;
  gitInit: boolean;
  gitInitialCommit: boolean;
  gitBranchName: string;
}

export interface ProjectCreationRequest {
  templateId: string;
  projectName: string;
  projectDescription: string;
  projectVersion: string;
  templateOptions: Record<string, any>;
  adoIntegration: boolean;
  adoWorkItemType: string;
  adoAreaPath: string;
  gitInit: boolean;
  gitInitialCommit: boolean;
  gitBranchName: string;
  targetPath: string;
  /** Host runs the template's package install (npm/pip/composer/…) itself. */
  installDependencies?: boolean;
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: 'node-ts',
    name: 'Node.js (TypeScript)',
    description: 'TypeScript project with optional ESLint, Prettier, and testing setup',
    icon: 'cube',
    category: 'backend',
    options: [
      architectureOption(),
      ...TEST_AUTOMATION_OPTIONS,
      { id: 'eslint', label: 'Add ESLint', type: 'boolean', default: true },
      { id: 'prettier', label: 'Add Prettier', type: 'boolean', default: true },
      { id: 'jest', label: 'Add Jest testing', type: 'boolean', default: true },
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
    ],
  },
  {
    id: 'node-js',
    name: 'Node.js (JavaScript)',
    description: 'JavaScript project with optional ESLint and testing',
    icon: 'cube',
    category: 'backend',
    options: [
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
      architectureOption(),
      ...TEST_AUTOMATION_OPTIONS,
      { id: 'eslint', label: 'Add ESLint', type: 'boolean', default: true },
      { id: 'jest', label: 'Add Jest testing', type: 'boolean', default: true },
    ],
  },
  {
    id: 'python',
    name: 'Python',
    description: 'Python project with pyproject.toml and optional virtual env setup',
    icon: 'code',
    category: 'backend',
    options: [
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
      architectureOption(),
      ...TEST_AUTOMATION_OPTIONS,
      { id: 'pytest', label: 'Add pytest', type: 'boolean', default: true },
      { id: 'black', label: 'Add Black formatter', type: 'boolean', default: true },
      { id: 'mypy', label: 'Add mypy type checking', type: 'boolean', default: false },
    ],
  },
  {
    id: 'react-ts',
    name: 'React (TypeScript)',
    description: 'React app with TypeScript, Vite, and optional Tailwind CSS',
    icon: 'atom',
    category: 'frontend',
    options: [
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
      { id: 'tailwind', label: 'Add Tailwind CSS', type: 'boolean', default: false },
      { id: 'eslint', label: 'Add ESLint', type: 'boolean', default: true },
      { id: 'prettier', label: 'Add Prettier', type: 'boolean', default: true },
    ],
  },
  {
    id: 'nextjs',
    name: 'Next.js',
    description: 'Full-stack React framework with SSR/SSG',
    icon: 'triangle',
    category: 'fullstack',
    options: [
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
      { id: 'tailwind', label: 'Add Tailwind CSS', type: 'boolean', default: true },
      { id: 'prisma', label: 'Add Prisma ORM', type: 'boolean', default: false },
      { id: 'auth', label: 'Add NextAuth.js', type: 'boolean', default: false },
    ],
  },
  {
    id: 'php-laravel',
    name: 'PHP (Laravel)',
    description: 'Laravel 11 project with basic structure',
    icon: 'code',
    category: 'backend',
    options: [
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
      architectureOption(),
      ...TEST_AUTOMATION_OPTIONS,
      { id: 'sail', label: 'Add Laravel Sail (Docker)', type: 'boolean', default: true },
      { id: 'pest', label: 'Use Pest for testing', type: 'boolean', default: true },
    ],
  },
  {
    id: 'dotnet-webapi',
    name: '.NET (C# Web API)',
    description: 'ASP.NET Core Web API project',
    icon: 'diamond',
    category: 'backend',
    options: [
      architectureOption(),
      ...TEST_AUTOMATION_OPTIONS,
      { id: 'swagger', label: 'Add Swagger/OpenAPI', type: 'boolean', default: true },
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },
    ],
  },
  {
    id: 'dotnet-console',
    name: '.NET (C# Console)',
    description: '.NET console application',
    icon: 'diamond',
    category: 'cli',
    options: [
      { id: 'docker', label: 'Containerize with Docker', type: 'boolean', default: true, description: 'Dockerfile, .dockerignore and docker-compose.yml so the project runs with `docker compose up`' },],
  },
  {
    id: 'react-native',
    name: 'React Native (Expo)',
    description: 'Cross-platform iOS/Android app with Expo',
    icon: 'device',
    category: 'mobile',
    options: [
      { id: 'expo', label: 'Expo managed workflow', type: 'boolean', default: true, description: 'Expo Router + EAS layout; disable for a bare React Native CLI app' },
      { id: 'typescript', label: 'Use TypeScript', type: 'boolean', default: true },
      { id: 'navigation', label: 'Navigation', type: 'select', default: 'expo-router', options: ['expo-router', 'react-navigation', 'none'], description: 'Only used by the Expo workflow' },
      { id: 'stateManagement', label: 'State management', type: 'select', default: 'zustand', options: ['none', 'zustand', 'redux-toolkit'] },
      { id: 'testing', label: 'Add Jest + Testing Library', type: 'boolean', default: true },
      { id: 'eslint', label: 'Add ESLint + Prettier', type: 'boolean', default: true },
    ],
  },
  {
    id: 'flutter',
    name: 'Flutter (Dart)',
    description: 'Cross-platform iOS/Android app with Flutter',
    icon: 'device',
    category: 'mobile',
    options: [
      { id: 'android', label: 'Android target', type: 'boolean', default: true },
      { id: 'ios', label: 'iOS target', type: 'boolean', default: true },
      { id: 'web', label: 'Web target', type: 'boolean', default: false },
      { id: 'stateManagement', label: 'State management', type: 'select', default: 'riverpod', options: ['none', 'provider', 'riverpod', 'bloc'] },
      { id: 'httpClient', label: 'HTTP client', type: 'select', default: 'dio', options: ['dio', 'http'] },
      { id: 'testing', label: 'Add widget tests', type: 'boolean', default: true },
    ],
  },
  {
    id: 'dotnet-maui',
    name: '.NET MAUI (C# Mobile)',
    description: '.NET MAUI app for Android, iOS and desktop',
    icon: 'device',
    category: 'mobile',
    options: [
      { id: 'android', label: 'Android target', type: 'boolean', default: true },
      { id: 'ios', label: 'iOS target', type: 'boolean', default: true },
      { id: 'windows', label: 'Windows target', type: 'boolean', default: false },
      { id: 'mvvm', label: 'Add CommunityToolkit.Mvvm', type: 'boolean', default: true },
      { id: 'testing', label: 'Add xUnit test project', type: 'boolean', default: true },
    ],
  },
  {
    id: 'monorepo-microservices',
    name: 'Monorepo (Microservices)',
    description: 'Microservices monorepo for Node.js, .NET, Laravel or Python — shared packages, one folder per service, Docker Compose',
    icon: 'grid',
    category: 'monorepo',
    options: [
      monorepoStackOption(),
      { id: 'workspaceTool', label: 'Workspace tooling', type: 'select', default: 'npm', options: ['npm', 'pnpm', 'yarn', 'turborepo', 'nx'], description: 'npm/pnpm/yarn workspaces, optionally orchestrated by Turborepo or Nx', showWhen: (options) => (options.stack ?? 'node-ts') === 'node-ts' },
      { id: 'services', label: 'Services (comma-separated)', type: 'input', default: 'gateway,users,orders,notifications', description: 'One folder per service under services/; a service named gateway gets API-gateway proxying' },
      { id: 'sharedPackage', label: 'Shared contracts package', type: 'boolean', default: true, description: 'shared/: DTOs, event schemas, health and error types, linked by every service in the stack\'s own way' },
      { id: 'messageBroker', label: 'Message broker', type: 'select', default: 'nats', options: ['none', 'nats', 'kafka', 'rabbitmq'] },
      { id: 'docker', label: 'Add Docker Compose + per-service Dockerfile', type: 'boolean', default: true },
      { id: 'k8s', label: 'Add Kubernetes manifests', type: 'boolean', default: false },
      { id: 'ci', label: 'Add GitHub Actions CI', type: 'boolean', default: true },
      { id: 'tooling', label: 'Add ESLint + Prettier + shared tsconfig', type: 'boolean', default: true, showWhen: (options) => (options.stack ?? 'node-ts') === 'node-ts' },
    ],
  },
  {
    id: 'empty',
    name: 'Empty Project',
    description: 'Start with just a README and .gitignore',
    icon: 'file',
    category: 'library',
    options: [
      { id: 'readme', label: 'Add README.md', type: 'boolean', default: true },
      { id: 'gitignore', label: 'Add .gitignore', type: 'boolean', default: true },
      { id: 'license', label: 'Add LICENSE', type: 'select', default: 'MIT', options: ['MIT', 'Apache-2.0', 'GPL-3.0', 'None'] },
    ],
  },
  {
    id: 'doc-ba',
    name: 'Business Analysis',
    description: 'Requirements, process, stakeholder and traceability documentation for business analysts',
    icon: 'chart',
    category: 'documentation',
    options: [
      { id: 'governance', label: 'Governance framework', type: 'select', default: 'Standard', options: ['Standard', 'KRiSA (Government)'], description: 'KRiSA adds the compliance matrix, document control and security evidence' },
      { id: 'docLanguage', label: 'Document language', type: 'select', default: 'English', options: ['English', 'Bahasa Malaysia', 'English + Bahasa Malaysia'] },
      { id: 'includeStakeholders', label: 'Stakeholder register', type: 'boolean', default: true },
      { id: 'includeProcess', label: 'Business process docs (as-is / to-be)', type: 'boolean', default: true },
      { id: 'includeNfr', label: 'Non-functional requirements catalogue', type: 'boolean', default: true },
      { id: 'traceability', label: 'Requirement traceability matrix', type: 'boolean', default: true },
      { id: 'screenshots', label: 'Screenshots & figures', type: 'boolean', default: true },
      { id: 'diagramTool', label: 'Diagram tool', type: 'select', default: 'mermaid', options: ['mermaid', 'plantuml', 'drawio', 'none'] },
      { id: 'docControl', label: 'Document control rigour', type: 'select', default: 'Full', options: ['Full', 'Minimal'] },
      { id: 'wordExport', label: 'Word export', type: 'select', default: 'Pandoc scripts', options: ['None', 'Pandoc scripts', 'In-product (.docx)', 'Both (recommended)'] },
      { id: 'xlsxExport', label: 'Excel registers', type: 'select', default: 'Registers only', options: ['None', 'Registers only', 'Registers + summary'] },
      { id: 'captureInputs', label: 'Source inputs folder (meeting notes, transcripts, sketches)', type: 'boolean', default: true },
      { id: 'krisaCompliance', label: 'KRiSA compliance matrix', type: 'boolean', default: false },
    ],
  },
  {
    id: 'doc-writer',
    name: 'IT Documentation',
    description: 'Design, user, operations and API documentation for technical writers',
    icon: 'book',
    category: 'documentation',
    options: [
      { id: 'governance', label: 'Governance framework', type: 'select', default: 'Standard', options: ['Standard', 'KRiSA (Government)'], description: 'KRiSA adds configuration management and the compliance matrix' },
      { id: 'docLanguage', label: 'Document language', type: 'select', default: 'English', options: ['English', 'Bahasa Malaysia', 'English + Bahasa Malaysia'] },
      { id: 'includeDesign', label: 'System design & SRS set', type: 'boolean', default: true },
      { id: 'includeUserDocs', label: 'End-user & admin documentation', type: 'boolean', default: true },
      { id: 'includeRunbooks', label: 'Deployment / operations runbooks', type: 'boolean', default: false },
      { id: 'includeApiDocs', label: 'API & integration reference', type: 'boolean', default: false },
      { id: 'traceability', label: 'Requirement to document mapping', type: 'boolean', default: true },
      { id: 'screenshots', label: 'Screenshots & figures', type: 'boolean', default: true },
      { id: 'diagramTool', label: 'Diagram tool', type: 'select', default: 'mermaid', options: ['mermaid', 'plantuml', 'drawio', 'none'] },
      { id: 'docControl', label: 'Document control rigour', type: 'select', default: 'Full', options: ['Full', 'Minimal'] },
      { id: 'wordExport', label: 'Word export', type: 'select', default: 'Pandoc scripts', options: ['None', 'Pandoc scripts', 'In-product (.docx)', 'Both (recommended)'] },
      { id: 'xlsxExport', label: 'Excel registers', type: 'select', default: 'Registers only', options: ['None', 'Registers only', 'Registers + summary'] },
      { id: 'captureInputs', label: 'Source inputs folder (meeting notes, transcripts, sketches)', type: 'boolean', default: true },
      { id: 'krisaCompliance', label: 'KRiSA compliance matrix', type: 'boolean', default: false },
    ],
  },
  {
    id: 'doc-tester',
    name: 'Test & UAT',
    description: 'Test plan, cases, evidence register, defects and UAT sign-off for testers',
    icon: 'flask',
    category: 'documentation',
    options: [
      { id: 'governance', label: 'Governance framework', type: 'select', default: 'Standard', options: ['Standard', 'KRiSA (Government)'], description: 'KRiSA adds the security test report and forces the evidence register' },
      { id: 'docLanguage', label: 'Document language', type: 'select', default: 'English', options: ['English', 'Bahasa Malaysia', 'English + Bahasa Malaysia'] },
      { id: 'includeTestCases', label: 'Detailed test cases', type: 'boolean', default: true },
      { id: 'includeUat', label: 'UAT plan, scripts, sign-off', type: 'boolean', default: true },
      { id: 'includeSecurity', label: 'Security testing', type: 'boolean', default: false },
      { id: 'includePerformance', label: 'Performance testing', type: 'boolean', default: false },
      { id: 'defectManagement', label: 'Defect log & triage process', type: 'boolean', default: true },
      { id: 'evidenceCapture', label: 'Test evidence capture', type: 'boolean', default: true },
      { id: 'traceability', label: 'Requirement to test case RTM', type: 'boolean', default: true },
      { id: 'screenshots', label: 'Screenshots & figures', type: 'boolean', default: true },
      { id: 'diagramTool', label: 'Diagram tool', type: 'select', default: 'mermaid', options: ['mermaid', 'plantuml', 'drawio', 'none'] },
      { id: 'docControl', label: 'Document control rigour', type: 'select', default: 'Full', options: ['Full', 'Minimal'] },
      { id: 'wordExport', label: 'Word export', type: 'select', default: 'Pandoc scripts', options: ['None', 'Pandoc scripts', 'In-product (.docx)', 'Both (recommended)'] },
      { id: 'xlsxExport', label: 'Excel registers', type: 'select', default: 'Registers + summary', options: ['None', 'Registers only', 'Registers + summary'] },
      { id: 'captureInputs', label: 'Source inputs folder (meeting notes, transcripts, sketches)', type: 'boolean', default: true },
      { id: 'krisaCompliance', label: 'KRiSA compliance matrix', type: 'boolean', default: false },
    ],
  },
  {
    id: 'test-automation',
    name: 'Test Automation Suite',
    description: 'Runnable Playwright + Vitest + k6 suite with reporting and optional CI',
    icon: 'robot',
    category: 'testing',
    options: [...TEST_AUTOMATION_OPTIONS],
  },
];
