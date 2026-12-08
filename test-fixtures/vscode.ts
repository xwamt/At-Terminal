export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2
}

export class TreeItem {
  label?: string;
  collapsibleState?: TreeItemCollapsibleState;
  contextValue?: string;
  command?: unknown;
  description?: string;
  tooltip?: string;

  constructor(label?: string, collapsibleState?: TreeItemCollapsibleState) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];

  event = (listener: (value: T) => void): { dispose(): void } => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((entry) => entry !== listener);
      }
    };
  };

  fire(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }

  dispose(): void {
    this.listeners = [];
  }
}

export class Uri {
  constructor(
    public readonly fsPath: string,
    public readonly scheme = 'file',
    public readonly path = fsPath,
    public readonly query = ''
  ) {}

  static file(path: string): Uri {
    return new Uri(path);
  }

  static parse(value: string): Uri {
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/.exec(value);
    if (schemeMatch && schemeMatch[1] !== 'file') {
      return new Uri(schemeMatch[2], schemeMatch[1], schemeMatch[2]);
    }
    const withoutScheme = value.replace(/^file:\/\//, '');
    return new Uri(decodeURIComponent(withoutScheme));
  }

  static joinPath(base: Uri, ...paths: string[]): Uri {
    return new Uri([base.fsPath, ...paths].join('/'));
  }

  static from(parts: { scheme: string; path: string; query?: string }): Uri {
    return new Uri(parts.path, parts.scheme, parts.path, parts.query ?? '');
  }

  toString(): string {
    return `${this.scheme}:${this.path}${this.query ? `?${this.query}` : ''}`;
  }
}

export const ThemeIcon = class {
  constructor(public readonly id: string) {}
};

export interface TextDocument {
  uri: Uri;
  fileName: string;
  languageId?: string;
  isDirty?: boolean;
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15
}

export interface Command {
  command: string;
  title: string;
  arguments?: unknown[];
}

export class StatusBarItem {
  text = '';
  tooltip: string | undefined;
  command: string | Command | undefined;
  visible = false;

  show(): void {
    this.visible = true;
  }

  hide(): void {
    this.visible = false;
  }

  dispose(): void {
    this.visible = false;
  }
}

const didSaveTextDocument = new EventEmitter<TextDocument>();
const didCloseTextDocument = new EventEmitter<TextDocument>();
const didChangeTabs = new EventEmitter<{ closed: unknown[] }>();
const dialogState = {
  openDialogResults: [] as Uri[][],
  saveDialogResults: [] as Uri[],
  inputBoxResults: [] as Array<string | undefined>,
  quickPickResults: [] as unknown[]
};

export const window = {
  __resetDialogs: () => {
    dialogState.openDialogResults = [];
    dialogState.saveDialogResults = [];
    dialogState.inputBoxResults = [];
    dialogState.quickPickResults = [];
  },
  __setOpenDialogResult: (path: string) => {
    dialogState.openDialogResults.push([Uri.file(path)]);
  },
  __setSaveDialogResult: (path: string) => {
    dialogState.saveDialogResults.push(Uri.file(path));
  },
  __setInputBoxResults: (values: Array<string | undefined>) => {
    dialogState.inputBoxResults.push(...values);
  },
  __setQuickPickResults: (values: unknown[]) => {
    dialogState.quickPickResults.push(...values);
  },
  showOpenDialog: async () => dialogState.openDialogResults.shift(),
  showSaveDialog: async () => dialogState.saveDialogResults.shift(),
  showInputBox: async () => dialogState.inputBoxResults.shift(),
  showQuickPick: async () => dialogState.quickPickResults.shift(),
  showErrorMessage: async () => undefined,
  showInformationMessage: async () => undefined,
  showWarningMessage: async () => undefined,
  withProgress: async <T>(
    _options: unknown,
    task: (progress: { report(value: unknown): void }, token: unknown) => PromiseLike<T> | T
  ): Promise<T> =>
    task({
      report: () => undefined
    }, {}),
  createTreeView: () => ({ dispose: () => undefined, reveal: async () => undefined }),
  createWebviewPanel: () => ({ dispose: () => undefined }),
  showTextDocument: async (document: TextDocument) => document,
  createStatusBarItem: (_alignment?: StatusBarAlignment, _priority?: number) => new StatusBarItem(),
  createOutputChannel: (_name: string) => ({
    appendLine: () => undefined,
    dispose: () => undefined
  }),
  tabGroups: {
    onDidChangeTabs: didChangeTabs.event,
    __fireDidChangeTabs: (event: { closed: unknown[] }) => didChangeTabs.fire(event)
  }
};

export const languages = {
  setTextDocumentLanguage: async (document: TextDocument, languageId: string): Promise<TextDocument> => ({
    ...document,
    languageId
  })
};

export const commands = {
  registerCommand: () => ({ dispose: () => undefined }),
  executeCommand: async () => undefined
};

export class LanguageModelTextPart {
  constructor(public readonly value: string) {}
}

export class LanguageModelToolResult {
  constructor(public readonly content: LanguageModelTextPart[]) {}
}

const registeredTools = new Map<string, { invoke(options: unknown): Promise<unknown> }>();

export const lm = {
  registerTool: (name: string, tool: { invoke(options: unknown): Promise<unknown> }) => {
    registeredTools.set(name, tool);
    return {
      dispose: () => {
        registeredTools.delete(name);
      }
    };
  },
  __getRegisteredTool: (name: string) => registeredTools.get(name),
  __clearRegisteredTools: () => registeredTools.clear()
};

export const workspace = {
  registerTextDocumentContentProvider: () => ({ dispose: () => undefined }),
  openTextDocument: async (uri: Uri): Promise<TextDocument> => ({
    uri,
    fileName: uri.fsPath,
    isDirty: false
  }),
  onDidSaveTextDocument: didSaveTextDocument.event,
  onDidCloseTextDocument: didCloseTextDocument.event,
  __fireDidSaveTextDocument: (document: TextDocument) => didSaveTextDocument.fire(document),
  __fireDidCloseTextDocument: (document: TextDocument) => didCloseTextDocument.fire(document),
  getConfiguration: () => ({
    get: <T>(_key: string, defaultValue: T): T => defaultValue
  })
};

export enum UIKind {
  Desktop = 1,
  Web = 2
}

export const env = {
  uiKind: UIKind.Desktop,
  remoteName: undefined as string | undefined,
  clipboard: {
    writeText: async (_value: string) => undefined
  }
};

export enum ViewColumn {
  Active = -1,
  Beside = -2
}

export const l10n = {
  t(
    message: string,
    ...args: Array<string | number | boolean | Record<string, string | number | boolean>>
  ): string {
    const values: Record<string, unknown> =
      args.length === 1 && typeof args[0] === 'object' && args[0] !== null ? args[0] : { ...args };

    if (Object.keys(values).length === 0) {
      return message;
    }

    return message.replace(/{([^}]+)}/g, (match, key: string) => String(values[key] ?? match));
  }
};

